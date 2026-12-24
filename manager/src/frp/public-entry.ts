// 公网入口（p3b-vm-access design.md 决策 7）：配置、token、托管 frpc、状态和立即生效，供 admin/api-public-entry.ts 和 app.ts 用。
//
// - 保存（update）：校验并合进已有配置，token 写进文件，记管理审计 public_entry.update（token 只记 tokenChanged），
//   地址变了就先重签使用端入口的证书并换上（在写任何东西之前，失败时整个不生效），再按新配置 apply；
// - apply：停掉旧的 frpc；没启用 → 使用端入口切回 direct，状态 disabled；启用 → 切到 proxy（只听 127.0.0.1），
//   校验 frpc.exe，不对就状态 invalid_binary、告警 frpc_invalid、不启动；对了就写配置文件、起 frpc，状态 starting；
// - 状态：每 statusIntervalMs 读一次状态接口（启动后和 frpc 打出登录、代理成功的日志时也读一次），running → connected
//   （退避清零），否则 disconnected + 原因；
// - 启动时按存起来的配置 apply；close 时结束 frpc。
import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { AuditSink } from '../audit/index.ts';
import { FRP_VENDOR_DIR, FRPC_SHA256 } from './binary.ts';
import { frpcConfigPath, mergePublicEntry, publicUrl, readPublicEntry, readToken, renderFrpcConfig, writePublicEntry, writeToken } from './config.ts';
import { createFrpcSupervisor } from './process.ts';
import type { FrpcSupervisor } from './process.ts';
import { proxyRunning, reasonFromLines, STATUS_POLL_MS } from './status.ts';
import type { Clock } from '../clock.ts';
import type { ListenAddress } from '../gateway.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import type { PublicEntryStatus } from './status.ts';
import type { FrontMode } from './proxy-protocol.ts';

/** GET /admin/api/public-entry 的响应。 */
export interface PublicEntryView {
  enabled: boolean;
  serverAddr: string | null;
  serverPort: number | null;
  remotePort: number | null;
  tokenSet: boolean;
  status: PublicEntryStatus;
  /** status 为 disconnected 时的原因（frpc 的日志，纯文本）。 */
  reason?: string;
  publicUrl: string | null;
}

export interface PublicEntryOptions {
  dataDir: string;
  store: Store;
  clock: Clock;
  logger: Logger;
  audit?: AuditSink;
  /** 切换使用端入口的模式（app.setClientEntryMode），返回新的监听地址。 */
  setClientEntryMode: (mode: FrontMode) => Promise<ListenAddress>;
  /** 使用端入口现在的监听地址。 */
  clientEntry: () => ListenAddress;
  /** 地址变了时调：按新的额外主机名重签使用端入口的证书并换上。 */
  reissueClientCert: (serverAddr: string | null) => Promise<void>;
  /** frpc.exe 所在的目录，默认 FRP_VENDOR_DIR。测试注入（"不在或被换过"）。 */
  binaryDir?: string;
  /** 读状态的间隔，默认 STATUS_POLL_MS。 */
  statusIntervalMs?: number;
  /** 使用端入口启动时的模式（启动时按存起来的配置定），默认 direct。 */
  initialMode?: FrontMode;
}

export type UpdateResult = { ok: true; view: PublicEntryView } | { ok: false; field: string };

export interface PublicEntry {
  view(): PublicEntryView;
  update(body: unknown, actor: { id: number; username: string }): Promise<UpdateResult>;
  /** 启动时按存起来的配置运行。 */
  start(): Promise<void>;
  /** 测试的进程内句柄：当前 frpc 的 PID。 */
  frpcPid(): number | undefined;
  close(): Promise<void>;
}

/** 状态没连上、也还没有警告日志时的原因。 */
const NOT_CONNECTED_YET = '还没连上 frps';
/** frpc 退出、等着重启时的原因。 */
const FRPC_EXITED = 'frpc 已退出，正在重启';
/** 读到这些日志行时马上读一次状态（不等下一个间隔）。 */
const POLL_SOON_RE = /login to server success|start proxy success|\[W\]|\[E\]/;
const POLL_SOON_MS = 300;

/** 向系统要一个本机的空闲端口（frpc 状态接口用）。 */
async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function writeFileAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

export function createPublicEntry(options: PublicEntryOptions): PublicEntry {
  const { dataDir, store, logger } = options;
  const binaryPath = path.join(options.binaryDir ?? FRP_VENDOR_DIR, 'frpc.exe');
  const intervalMs = options.statusIntervalMs ?? STATUS_POLL_MS;
  let config = readPublicEntry(store);
  let status: PublicEntryStatus = 'disabled';
  let reason: string | undefined;
  /** 使用端入口现在的模式；undefined 是上次切换失败、不知道前置层的状态。 */
  let mode: FrontMode | undefined = options.initialMode ?? 'direct';
  let sup: FrpcSupervisor | undefined;
  let admin: { port: number; password: string } | undefined;
  let startedAt = 0;
  /** 每次 apply 加一；旧一代的回调（退出、日志、读状态的结果）不再改状态。 */
  let generation = 0;
  let pollTimer: NodeJS.Timeout | undefined;
  let soonTimer: NodeJS.Timeout | undefined;
  let closed = false;
  // 保存、启动、关闭排成一队，不并发地起停 frpc
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = chain.then(fn);
    chain = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  };

  const setStatus = (next: PublicEntryStatus, why?: string): void => {
    if (next !== status || why !== reason) logger.info('public_entry_status', { status: next, ...(why !== undefined ? { reason: why } : {}) });
    status = next;
    reason = why;
  };

  const clearTimers = (): void => {
    if (pollTimer !== undefined) clearInterval(pollTimer);
    if (soonTimer !== undefined) clearTimeout(soonTimer);
    pollTimer = undefined;
    soonTimer = undefined;
  };

  const poll = async (g: number): Promise<void> => {
    const a = admin;
    const s = sup;
    if (g !== generation || a === undefined || s === undefined || closed) return;
    const running = await proxyRunning(a.port, a.password);
    if (g !== generation || closed) return;
    if (running) {
      s.resetBackoff();
      setStatus('connected');
      return;
    }
    const why = reasonFromLines(s.recentLines());
    // 刚启动、还没有警告且不满一个间隔：仍算 starting
    if (status === 'starting' && why === undefined && Date.now() - startedAt < intervalMs) return;
    if (s.pid === undefined) {
      setStatus('disconnected', why ?? FRPC_EXITED);
      return;
    }
    setStatus('disconnected', why ?? NOT_CONNECTED_YET);
  };

  const pollSoon = (g: number): void => {
    if (soonTimer !== undefined) return;
    soonTimer = setTimeout(() => {
      soonTimer = undefined;
      void poll(g);
    }, POLL_SOON_MS);
  };

  const markInvalid = (why: string): void => {
    setStatus('invalid_binary');
    store.alerts.insert({ at: options.clock.now(), kind: 'frpc_invalid', vmId: null, subAccountId: null, source: null, detail: { reason: why } });
  };

  const stopFrpc = async (): Promise<void> => {
    generation++;
    clearTimers();
    const s = sup;
    sup = undefined;
    admin = undefined;
    if (s !== undefined) await s.stop();
  };

  const switchMode = async (next: FrontMode): Promise<void> => {
    if (mode === next) return;
    // 前置层换模式是先关旧监听再开新的：失败时两种模式都没在听，记成未知，下一次不论切到哪种都重试（统一审查 F8）
    mode = undefined;
    await options.setClientEntryMode(next);
    mode = next;
  };

  const apply = async (): Promise<void> => {
    await stopFrpc();
    if (closed) return;
    if (!config.enabled || config.serverAddr === null || config.serverPort === null || config.remotePort === null) {
      await switchMode('direct');
      setStatus('disabled');
      return;
    }
    // 启用：使用端入口只听 127.0.0.1、只收带 PROXY 头的连接
    await switchMode('proxy');
    const token = readToken(dataDir);
    if (token === undefined) {
      // 保存时已经要求有 token；token 文件被删了才会走到这里
      setStatus('disconnected', '没有 frp 的 token，请在后台重新填写');
      return;
    }
    const adminPort = await freeLoopbackPort();
    const password = randomBytes(24).toString('base64url');
    const configPath = frpcConfigPath(dataDir);
    writeFileAtomic(
      configPath,
      renderFrpcConfig({
        serverAddr: config.serverAddr,
        serverPort: config.serverPort,
        remotePort: config.remotePort,
        localPort: options.clientEntry().port,
        adminPort,
      }),
    );
    const g = generation;
    const s = createFrpcSupervisor({
      binaryPath,
      sha256: FRPC_SHA256,
      configPath,
      token,
      adminPassword: password,
      logger,
      onLine: (line) => {
        if (g === generation && POLL_SOON_RE.test(line)) pollSoon(g);
      },
      onExit: () => {
        if (g !== generation) return;
        setStatus('disconnected', FRPC_EXITED);
      },
      onInvalid: () => {
        if (g !== generation) return;
        clearTimers();
        markInvalid('hash_mismatch');
      },
    });
    sup = s;
    admin = { port: adminPort, password };
    startedAt = Date.now();
    setStatus('starting');
    const r = await s.start();
    if (g !== generation) return;
    if (r === 'invalid_binary') {
      sup = undefined;
      admin = undefined;
      markInvalid('missing_or_mismatch');
      return;
    }
    pollTimer = setInterval(() => void poll(g), intervalMs);
  };

  const view = (): PublicEntryView => ({
    enabled: config.enabled,
    serverAddr: config.serverAddr,
    serverPort: config.serverPort,
    remotePort: config.remotePort,
    tokenSet: readToken(dataDir) !== undefined,
    status,
    ...(status === 'disconnected' && reason !== undefined ? { reason } : {}),
    publicUrl: publicUrl(config),
  });

  return {
    view,
    update: (body, actor) =>
      serial(async (): Promise<UpdateResult> => {
        const m = mergePublicEntry(config, body, readToken(dataDir) !== undefined);
        if (!m.ok) return m;
        const before = config;
        // 重签证书放在写任何东西之前（统一审查 F17）：重签会失败（写证书文件、签发），失败时这次保存整个不生效，
        // 配置、token、审计都不动，管理员看到错误再保存一次即可；写库和 apply 之间不再有会抛错的步骤，
        // 不会留下"配置已写、frpc 和模式没切"的状态。重签成功而后面失败时，证书里多一个主机名，不影响连接。
        if (before.serverAddr !== m.config.serverAddr) await options.reissueClientCert(m.config.serverAddr);
        if (m.token !== undefined) writeToken(dataDir, m.token);
        writePublicEntry(store, m.config);
        config = m.config;
        // 审计：改了的字段和新值；token 只记改过
        const detail: Record<string, unknown> = {};
        for (const k of ['enabled', 'serverAddr', 'serverPort', 'remotePort'] as const) {
          if (before[k] !== config[k]) detail[k] = config[k];
        }
        if (m.token !== undefined) detail['tokenChanged'] = true;
        options.audit?.admin({ actor, action: 'public_entry.update', target: { type: 'infra', id: 'public-entry', name: null }, detail, outcome: 'ok' });
        await apply();
        return { ok: true, view: view() };
      }),
    start: () => serial(apply),
    frpcPid: () => sup?.pid,
    close: async () => {
      closed = true;
      await serial(stopFrpc);
    },
  };
}
