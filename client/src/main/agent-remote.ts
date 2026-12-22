// 经 Moor 网关访问 VM（p1c design.md 决策 3、4）：登录连接，以及取代 ssh.js 的 AgentRemote。
//
// 登录（openGateway）：
// - 地址必须以 wss:// 开头，不合格的不发起连接；
// - 用 client-core 的 createClient，CA 作为 ca 传入；没选 CA 文件时用 Node 自带的根证书（tls.rootCertificates），
//   TLS 证书校验不关闭；
// - 握手被拒绝 → auth_failed（"token 不对"）；TLS 校验失败 → tls（"证书校验失败"）。
//
// AgentRemote：和 ssh.js 的 Remote 同名同参的方法，底层走 RPC：
// - ensure → 等连接；exec → exec；execStream → exec.stream；
// - list → fs.list；stat → fs.stat；upload、uploadFile → fs.upload；download → fs.download；
// - mkdirp → fs.mkdir 带 recursive；rename → fs.rename；remove → fs.remove；
// - walk → 递归 fs.list；resolve、homeDir → fs.realpath（homeDir 第一次取得后缓存）；
// - toShell、toSftp：照原样，VM 是 Linux；isWindows 恒为 false；
// - exec 的结果适配成 {out, err, code}：exitCode 为 null（被信号结束）时 code 为 -1；truncated 时 err 末尾加一行说明；
// - 下载到本地之前用 isUsableLocalName 检查文件名，不能用就抛 UnusableLocalNameError，不写文件。
// 连接状态：'state' 事件，参数 {state, message}，message 是给界面看的文字（CONNECTION_STATE_TEXT）。
import { EventEmitter } from 'node:events';
import tls from 'node:tls';
import { createClient } from '../../../packages/client-core/src/index.ts';
import type { ClientOptions, ClientStatus, MoorClient } from '../../../packages/client-core/src/index.ts';

// ---------- 登录 ----------

export type LoginFailure = 'bad_url' | 'auth_failed' | 'tls' | 'unreachable';

/** 登录页的提示文字（规格 desktop-client「必须先登录」）。 */
export const LOGIN_FAILURE_TEXT: Record<LoginFailure, string> = {
  bad_url: '地址必须以 wss:// 开头',
  auth_failed: 'token 不对',
  tls: '证书校验失败',
  unreachable: '连不上网关，请检查地址和网络',
};

export interface GatewayLogin {
  url: string;
  token: string;
  /** CA 证书 PEM；null 表示用 Node 自带的根证书。 */
  caPem: string | null;
}

/** 地址是否以 wss:// 开头且能解析。 */
export function isGatewayUrl(url: string): boolean {
  if (!url.startsWith('wss://')) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'wss:' && u.hostname !== '' && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

/** 交给 createClient 的 ca：给了 CA 就用它，否则是 Node 自带的根证书。 */
export function trustedCa(caPem: string | null): string {
  return caPem ?? tls.rootCertificates.join('\n');
}

export interface OpenGatewayOptions {
  /** 等握手的期限，默认 15000。 */
  timeoutMs?: number;
  /** 传给 createClient 的其余选项（测试里调快重连）。 */
  client?: Partial<Omit<ClientOptions, 'url' | 'token' | 'ca'>>;
}

export type OpenGatewayResult = { ok: true; client: MoorClient } | { ok: false; failure: LoginFailure };

/** 连一次网关：握手成功返回已连上的客户端；失败时关掉客户端，返回原因。 */
export async function openGateway(login: GatewayLogin, options: OpenGatewayOptions = {}): Promise<OpenGatewayResult> {
  if (!isGatewayUrl(login.url)) return { ok: false, failure: 'bad_url' };
  let client: MoorClient;
  try {
    client = createClient({ ...options.client, url: login.url, token: login.token, ca: trustedCa(login.caPem) });
  } catch {
    // CA 不是 PEM 证书等：当作证书问题
    return { ok: false, failure: 'tls' };
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  const failure = await new Promise<LoginFailure | null>((resolve) => {
    let lastError: LoginFailure = 'unreachable';
    const done = (r: LoginFailure | null): void => {
      clearTimeout(timer);
      off();
      resolve(r);
    };
    const timer = setTimeout(() => done(lastError), timeoutMs);
    const off = client.onStatus((st) => {
      if (st.type === 'connected') done(null);
      else if (st.type === 'auth_failed') done('auth_failed');
      // 证书校验失败重试也不会好：第一次就结束
      else if (st.type === 'connect_error' && st.reason === 'tls') done('tls');
      else if (st.type === 'connect_error') lastError = 'unreachable';
    });
    // onStatus 注册之前已经连上（极快的本机连接）
    if (client.connected) done(null);
  });
  if (failure === null) return { ok: true, client };
  await client.close();
  return { ok: false, failure };
}

// ---------- 连接状态 ----------

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'agent_offline' | 'auth_failed' | 'closed';

/** 主界面的连接状态文字（规格 desktop-client「断线重连和补发」）。 */
export const CONNECTION_STATE_TEXT: Record<ConnectionState, string> = {
  connecting: '正在连接',
  connected: '已连接',
  reconnecting: '连接断开，正在重连',
  agent_offline: 'VM 离线',
  auth_failed: 'token 不对',
  closed: '未连接',
};

/** 按 client-core 的状态事件推出连接状态（纯函数，单元测试测它）。 */
export function nextConnectionState(current: ConnectionState, status: ClientStatus): ConnectionState {
  if (current === 'closed' || current === 'auth_failed') return current;
  switch (status.type) {
    case 'connected':
      return 'connected';
    case 'disconnected':
    case 'reconnect_scheduled':
    case 'connect_error':
      return 'reconnecting';
    case 'auth_failed':
      return 'auth_failed';
    case 'agent_status':
      // 断线期间不会收到；连着时按网关报告的中转端上下线切换
      if (current === 'reconnecting' || current === 'connecting') return current;
      return status.online ? 'connected' : 'agent_offline';
  }
}

// ---------- AgentRemote ----------

export interface RemoteExecResult {
  out: string;
  err: string;
  code: number;
}

export interface RemoteListEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  /** 毫秒。 */
  mtime: number;
  atime: number;
}

/** 和 ssh2 的 Stats 用到的部分一致：mtime、atime 是秒。 */
export interface RemoteStat {
  isDirectory(): boolean;
  isFile(): boolean;
  size: number;
  mtime: number;
  atime: number;
}

export interface RemoteWalkEntry {
  rel: string;
  isDir: boolean;
  size: number;
}

/**
 * execStream 的返回值，和 ssh2 的 exec 通道用到的部分一致：
 * 'data'（Buffer）、stderr 的 'data'、'exit' 和 'close'（code, signal），close() 结束命令。
 * stdin 在启动时一次给出，之后不能再写。
 */
export interface RemoteExecStream extends EventEmitter {
  readonly stderr: EventEmitter;
  close(): void;
}

/** VM 上的文件名在本机不能用（规格 desktop-client「下载文件」）。 */
export class UnusableLocalNameError extends Error {
  override readonly name = 'UnusableLocalNameError';
  readonly fileName: string;
  constructor(fileName: string) {
    super(`文件名「${fileName}」在这台电脑上不能用，请先在 VM 上改名再下载`);
    this.fileName = fileName;
  }
}

/** exec 结果 truncated 时加在 err 末尾的说明。 */
export const TRUNCATED_NOTE = '（输出太长，后面的部分没有显示）';

export interface AgentRemoteOptions {
  client: MoorClient;
}

export class AgentRemote extends EventEmitter {
  constructor(_options: AgentRemoteOptions) {
    super();
    throw new Error('not implemented');
  }

  get state(): ConnectionState {
    throw new Error('not implemented');
  }

  /** 等到连上。 */
  ensure(): Promise<void> {
    throw new Error('not implemented');
  }

  /** 关掉连接（退出登录时）。 */
  disconnect(): Promise<void> {
    throw new Error('not implemented');
  }

  exec(_command: string, _stdin?: string): Promise<RemoteExecResult> {
    throw new Error('not implemented');
  }

  execStream(_command: string, _stdin?: string): Promise<RemoteExecStream> {
    throw new Error('not implemented');
  }

  isWindows(): false {
    return false;
  }

  toSftp(p: string): string {
    return p;
  }

  toShell(p: string): string {
    return p;
  }

  homeDir(): Promise<string> {
    throw new Error('not implemented');
  }

  /** ~ 和 ~/xxx 转成绝对路径，其余原样。 */
  resolve(_p: string): Promise<string> {
    throw new Error('not implemented');
  }

  mkdirp(_dir: string): Promise<void> {
    throw new Error('not implemented');
  }

  mkdir(_p: string): Promise<void> {
    throw new Error('not implemented');
  }

  /** 上传到 remoteDir 下，同名时换一个不重复的名字，返回 VM 上的路径。 */
  upload(_localPath: string, _remoteDir: string, _onProgress?: (done: number, total: number) => void): Promise<string> {
    throw new Error('not implemented');
  }

  /** 上传到给定的 VM 路径，已有时覆盖（原来直接用 sftp.fastPut 的几处）。 */
  uploadFile(_localPath: string, _remotePath: string): Promise<void> {
    throw new Error('not implemented');
  }

  uniqueName(_dir: string, _name: string): Promise<string> {
    throw new Error('not implemented');
  }

  /** 不含以 . 开头的条目；文件夹在前，同类按修改时间从新到旧。 */
  list(_dir: string): Promise<RemoteListEntry[]> {
    throw new Error('not implemented');
  }

  stat(_p: string): Promise<RemoteStat> {
    throw new Error('not implemented');
  }

  rename(_from: string, _to: string): Promise<void> {
    throw new Error('not implemented');
  }

  /** 递归删除。 */
  remove(_p: string): Promise<void> {
    throw new Error('not implemented');
  }

  /** 递归列出目录下所有条目（含隐藏文件），返回相对路径；跳过符号链接。 */
  walk(_dir: string): Promise<RemoteWalkEntry[]> {
    throw new Error('not implemented');
  }

  downloadDir(
    _remoteDir: string,
    _localDir: string,
    _onProgress?: (done: number, total: number, i: number, count: number) => void,
  ): Promise<{ files: number; bytes: number }> {
    throw new Error('not implemented');
  }

  download(_remotePath: string, _localPath: string, _onProgress?: (done: number, total: number) => void): Promise<void> {
    throw new Error('not implemented');
  }
}
