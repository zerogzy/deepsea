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
import { createReadStream, createWriteStream, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import tls from 'node:tls';
import { createClient, isUsableLocalName, RpcCallError } from '../../../packages/client-core/src/index.ts';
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
    case 'token_unavailable':
    case 'closed_by_manager':
      // 只有用取票据的函数连接时才会出现（p2-manager 决策 16）；桌面应用的处理在第 18 组（决策 17），这里先不改状态
      return current;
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

/**
 * 在 VM 上跑 claude 的命令前缀（决策 4）：沿用 claude-remote 的 ~/.local/bin，再加上 ~/.npm-global/bin
 * （开发 VM 上 claude 的位置）。不再读 ~/.claude-env：VM 上的 claude 由管理员装好、登录好。
 */
export const CLAUDE_PATH_PREFIX = 'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"';

/** exec 结果 truncated 时加在 err 末尾的说明。 */
export const TRUNCATED_NOTE = '（输出太长，后面的部分没有显示）';

/** exec 超时被结束时加在 err 末尾的说明。 */
export const TIMED_OUT_NOTE = '（命令超时，已被结束）';

/** exec 请求的 RPC 期限：中转端 exec 默认 60 秒超时，多留一点。 */
const EXEC_RPC_TIMEOUT_MS = 70_000;

/** 等连接的期限。 */
const ENSURE_TIMEOUT_MS = 30_000;

/** uniqueName 最多试多少个编号。 */
const MAX_UNIQUE_TRIES = 1000;

export interface AgentRemoteOptions {
  /** 当前的客户端；没登录时为 null，之后用 setClient 换。 */
  client?: MoorClient | null;
}

/** RPC 返回的 FS_FAILED 的原因（不是 FS_FAILED 时为 undefined）。 */
function fsFailReason(err: unknown): string | undefined {
  if (!(err instanceof RpcCallError) || err.code !== 'FS_FAILED') return undefined;
  const data = err.data as { reason?: unknown } | undefined;
  return typeof data?.reason === 'string' ? data.reason : undefined;
}

/** 等一个可读流结束（end、close 或 error 都算）。 */
function streamDone(s: Readable): Promise<void> {
  return new Promise((resolve) => {
    if (s.readableEnded || s.destroyed) return resolve();
    s.once('end', resolve);
    s.once('close', resolve);
    s.once('error', () => resolve());
  });
}

export class AgentRemote extends EventEmitter {
  private client: MoorClient | null;
  private offStatus: (() => void) | null = null;
  private current: ConnectionState = 'closed';
  /** homeDir 的缓存：换了客户端就作废。 */
  private home: Promise<string> | null = null;
  /** 界面的设置（工作文件夹、附加说明等），主进程原样读写，和 ssh.js 的 Remote 一样。 */
  settings: Record<string, unknown> | null = null;

  constructor(options: AgentRemoteOptions = {}) {
    super();
    this.client = null;
    this.setClient(options.client ?? null);
  }

  /** 记下界面的设置；只有一台 VM，设置不影响连接。 */
  configure(settings: Record<string, unknown>): void {
    this.settings = settings;
  }

  /** 换成新的客户端（登录、退出登录时）。 */
  setClient(client: MoorClient | null): void {
    this.offStatus?.();
    this.offStatus = null;
    this.client = client;
    this.home = null;
    if (client === null) {
      this.setState('closed');
      return;
    }
    this.setState(client.connected ? 'connected' : 'connecting');
    this.offStatus = client.onStatus((st) => {
      if (this.client === client) this.setState(nextConnectionState(this.current, st));
    });
  }

  get state(): ConnectionState {
    return this.current;
  }

  private setState(state: ConnectionState): void {
    if (state === this.current) return;
    this.current = state;
    this.emit('state', { state, message: CONNECTION_STATE_TEXT[state] });
  }

  private need(): MoorClient {
    if (this.client === null) throw new Error('还没有登录');
    return this.client;
  }

  /** 等到连上。 */
  async ensure(): Promise<void> {
    await this.need().waitConnected(ENSURE_TIMEOUT_MS);
  }

  /** 关掉连接（退出登录时）。 */
  async disconnect(): Promise<void> {
    const client = this.client;
    this.setClient(null);
    await client?.close();
  }

  async exec(command: string, stdin?: string): Promise<RemoteExecResult> {
    const client = this.need();
    await this.ensure();
    const r = await client.call('exec', { command, ...(stdin === undefined ? {} : { stdin }) }, { timeoutMs: EXEC_RPC_TIMEOUT_MS });
    let err = r.stderr;
    if (r.truncated) err += `${err === '' || err.endsWith('\n') ? '' : '\n'}${TRUNCATED_NOTE}`;
    if (r.timedOut) err += `${err === '' || err.endsWith('\n') ? '' : '\n'}${TIMED_OUT_NOTE}`;
    return { out: r.stdout, err, code: r.exitCode ?? -1 };
  }

  async execStream(command: string, stdin?: string): Promise<RemoteExecStream> {
    const client = this.need();
    await this.ensure();
    const handle = await client.execStream({ command, ...(stdin === undefined ? {} : { stdin }) });
    const stream = new EventEmitter() as RemoteExecStream & { stderr: EventEmitter };
    const stderr = new EventEmitter();
    Object.defineProperty(stream, 'stderr', { value: stderr, enumerable: true });
    stream.close = () => handle.cancel();
    handle.stdout.on('data', (b: Buffer) => stream.emit('data', b));
    handle.stderr.on('data', (b: Buffer) => stderr.emit('data', b));
    // 和 ssh2 的通道一样：先 exit，等输出都交出去之后再 close；出错（断线、取消）时以 -1 结束
    void handle.result
      .then(
        (r) => ({ code: r.exitCode ?? -1, signal: r.signal }),
        () => ({ code: -1, signal: null as string | null }),
      )
      .then(async ({ code, signal }) => {
        stream.emit('exit', code, signal);
        await Promise.all([streamDone(handle.stdout), streamDone(handle.stderr)]);
        stream.emit('close', code, signal);
      });
    return stream;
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
    const client = this.need();
    if (this.home === null) {
      const p = this.ensure().then(() => client.call('fs.realpath', { path: '.' })).then((r) => r.path);
      this.home = p;
      // 失败的不缓存，下次重试
      p.catch(() => {
        if (this.home === p) this.home = null;
      });
    }
    return this.home;
  }

  /** ~ 和 ~/xxx 转成绝对路径，其余原样。 */
  async resolve(p: string): Promise<string> {
    if (p === '~') return this.homeDir();
    if (p.startsWith('~/')) return path.posix.join(await this.homeDir(), p.slice(2));
    return p;
  }

  async mkdirp(dir: string): Promise<void> {
    await this.need().call('fs.mkdir', { path: dir, recursive: true });
  }

  async mkdir(p: string): Promise<void> {
    await this.need().call('fs.mkdir', { path: p });
  }

  /** 上传到 remoteDir 下，同名时换一个不重复的名字，返回 VM 上的路径。 */
  async upload(localPath: string, remoteDir: string, onProgress?: (done: number, total: number) => void): Promise<string> {
    await this.mkdirp(remoteDir);
    const base = path.basename(localPath);
    // 选名字和上传之间别人可能建了同名文件：不覆盖（overwrite 为 false 时中转端回 exists），换个名字再试
    for (let attempt = 0; ; attempt++) {
      const name = await this.uniqueName(remoteDir, base);
      const remotePath = path.posix.join(remoteDir, name);
      try {
        await this.put(localPath, remotePath, false, onProgress);
        return remotePath;
      } catch (err) {
        if (fsFailReason(err) !== 'exists' || attempt >= 3) throw err;
      }
    }
  }

  /** 上传到给定的 VM 路径，已有时覆盖（原来直接用 sftp.fastPut 的几处）。 */
  async uploadFile(localPath: string, remotePath: string): Promise<void> {
    await this.put(localPath, remotePath, true);
  }

  private async put(localPath: string, remotePath: string, overwrite: boolean, onProgress?: (done: number, total: number) => void): Promise<void> {
    const client = this.need();
    const total = statSync(localPath).size;
    const stream = createReadStream(localPath);
    // 流马上开始异步打开本地文件，client-core 要等 VM 那边打开成功才读它：这期间本地打开失败（被别的程序独占、刚被删）
    // 没有监听会变成未捕获的异常。错误仍会由 client-core 读流时拿到（流记着错误），上传照常报失败
    stream.on('error', () => {});
    const handle = client.upload(remotePath, stream, {
      overwrite,
      ...(onProgress === undefined ? {} : { onProgress: (bytes: number) => onProgress(bytes, total) }),
    });
    try {
      await handle.result;
    } finally {
      // 打开失败（已存在、FS_FAILED、断线）时 client-core 不读这个流：不关掉的话本地文件句柄一直开着。
      // 等它真正关掉再返回（文件可能还在异步打开）
      if (!stream.closed) {
        const closed = new Promise<void>((resolve) => stream.once('close', () => resolve()));
        stream.destroy();
        await closed;
      }
    }
  }

  async uniqueName(dir: string, name: string): Promise<string> {
    const exists = async (n: string): Promise<boolean> => {
      try {
        await this.need().call('fs.stat', { path: path.posix.join(dir, n) });
        return true;
      } catch (err) {
        if (fsFailReason(err) === 'not_found') return false;
        throw err;
      }
    };
    if (!(await exists(name))) return name;
    const ext = path.posix.extname(name);
    const base = name.slice(0, name.length - ext.length);
    for (let i = 1; i < MAX_UNIQUE_TRIES; i++) {
      const n = `${base}(${i})${ext}`;
      if (!(await exists(n))) return n;
    }
    return `${base}-${Date.now()}${ext}`;
  }

  /** 不含以 . 开头的条目；文件夹在前，同类按修改时间从新到旧。 */
  async list(dir: string): Promise<RemoteListEntry[]> {
    const r = await this.need().call('fs.list', { path: dir });
    return r.entries
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: path.posix.join(dir, e.name), isDir: e.type === 'dir', size: e.size, mtime: e.mtimeMs, atime: e.atimeMs }))
      .sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : b.mtime - a.mtime));
  }

  async stat(p: string): Promise<RemoteStat> {
    const st = await this.need().call('fs.stat', { path: p });
    return {
      isDirectory: () => st.type === 'dir',
      isFile: () => st.type === 'file',
      size: st.size,
      mtime: Math.floor(st.mtimeMs / 1000),
      atime: Math.floor(st.atimeMs / 1000),
    };
  }

  async rename(from: string, to: string): Promise<void> {
    await this.need().call('fs.rename', { from, to });
  }

  /** 递归删除。 */
  async remove(p: string): Promise<void> {
    await this.need().call('fs.remove', { path: p, recursive: true });
  }

  /** 递归列出目录下所有条目（含隐藏文件），返回相对路径；跳过符号链接。 */
  async walk(dir: string): Promise<RemoteWalkEntry[]> {
    const out: RemoteWalkEntry[] = [];
    const visit = async (rel: string): Promise<void> => {
      const r = await this.need().call('fs.list', { path: rel === '' ? dir : path.posix.join(dir, rel) });
      for (const e of r.entries) {
        const child = rel === '' ? e.name : `${rel}/${e.name}`;
        if (e.type === 'dir') {
          out.push({ rel: child, isDir: true, size: 0 });
          await visit(child);
        } else if (e.type === 'file') {
          out.push({ rel: child, isDir: false, size: e.size });
        }
      }
    };
    await visit('');
    return out;
  }

  async downloadDir(
    remoteDir: string,
    localDir: string,
    onProgress?: (done: number, total: number, i: number, count: number) => void,
  ): Promise<{ files: number; bytes: number }> {
    const entries = await this.walk(remoteDir);
    // 先检查所有名字，有不能用的就一个文件也不写
    for (const e of entries) for (const seg of e.rel.split('/')) if (!isUsableLocalName(seg)) throw new UnusableLocalNameError(seg);
    const files = entries.filter((e) => !e.isDir);
    const total = files.reduce((n, f) => n + f.size, 0);
    let done = 0;
    mkdirSync(localDir, { recursive: true });
    for (const e of entries.filter((x) => x.isDir)) mkdirSync(path.join(localDir, ...e.rel.split('/')), { recursive: true });
    for (const [i, f] of files.entries()) {
      await this.download(path.posix.join(remoteDir, f.rel), path.join(localDir, ...f.rel.split('/')));
      done += f.size;
      onProgress?.(done, total, i + 1, files.length);
    }
    return { files: files.length, bytes: total };
  }

  /** 下载前先查文件名在本机能不能用，不能用时抛 UnusableLocalNameError（在弹保存框之前调，p1c 审查意见 M11）。 */
  assertUsableLocalName(remotePath: string): void {
    const name = path.posix.basename(remotePath);
    if (!isUsableLocalName(name)) throw new UnusableLocalNameError(name);
  }

  async download(remotePath: string, localPath: string, onProgress?: (done: number, total: number) => void): Promise<void> {
    this.assertUsableLocalName(remotePath);
    const handle = await this.need().download(remotePath);
    let done = 0;
    if (onProgress !== undefined) {
      handle.data.on('data', (b: Buffer) => {
        done += b.length;
        onProgress(done, handle.size);
      });
    }
    try {
      await Promise.all([pipeline(handle.data, createWriteStream(localPath)), handle.result]);
    } catch (err) {
      handle.cancel();
      rmSync(localPath, { force: true });
      throw err;
    }
  }
}
