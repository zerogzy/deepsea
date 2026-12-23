// 管理端的组装（p2-manager design.md 决策 1、2）：打开数据库、检查证书、起三个入口和调度。serve 和测试都调它。
//
// 三个入口：
//   中转端入口  HTTPS，设置 agentEntry.host/port，证书 agent-entry.crt；只有 /agent
//   使用端入口  HTTPS，设置 clientEntry.host/port，证书 client-entry.crt；/client、/client/api/*
//   管理后台    HTTP，固定 127.0.0.1，设置 admin.port；/、/admin/api/*、静态文件
// 不在表里的路径一律 404。后台的登录、管理员和设置 API 在第 5 组接上（admin/server.ts）；网关、子账号 API 在后面的组接上，
// 现在两个 HTTPS 入口除 TLS 外都回 404。
//
// 启动后写一条 listening 日志：agentEntry、clientEntry、admin 三个入口实际的 {host, port}。
// close()：不再接新连接，关闭现有连接，关数据库。
import type { Server, ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { CLIENT_API_PREFIX, createClientApi } from './accounts/client-api.ts';
import { SubAccountService } from './accounts/sub-accounts.ts';
import { LoginThrottle, ScryptGate } from './accounts/throttle.ts';
import { TicketTable } from './accounts/tickets.ts';
import { adminAccountRoutes } from './admin/api-admins.ts';
import { subAccountRoutes } from './admin/api-sub-accounts.ts';
import { vmRoutes } from './admin/api-vms.ts';
import { settingsRoutes } from './admin/api-settings.ts';
import { createAdminServer } from './admin/server.ts';
import { AdminSessions } from './admin/session.ts';
import { systemClock } from './clock.ts';
import type { Clock, TimerHandle } from './clock.ts';
import { DB_FILE, ensureEntryCerts, isInitialized } from './data-dir.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { resolveSettings } from './settings.ts';
import { openStore, StoreVersionError } from './store/index.ts';
import type { Store } from './store/index.ts';
import { VmLifecycle } from './vm/lifecycle.ts';
import { UnavailableProvider } from './vm/provider.ts';
import type { VmProvider } from './vm/provider.ts';

export interface StartManagerOptions {
  dataDir: string;
  logger?: Logger;
  /** 建 VM 的接口，默认 UnavailableProvider（新建 VM 回 503 no_provider）。 */
  provider?: VmProvider;
  /** 默认 systemClock。 */
  clock?: Clock;
}

export interface ListenAddress {
  host: string;
  port: number;
}

export interface ManagerApp {
  readonly agentEntry: ListenAddress;
  readonly clientEntry: ListenAddress;
  readonly admin: ListenAddress;
  /** 数据目录里 CA 证书的 PEM。 */
  readonly ca: string;
  /** 数据库（测试的进程内句柄用）。 */
  readonly store: Store;
  close(): Promise<void>;
}

/** 数据库版本比代码新、数据目录没初始化等，serve 要以退出码 2 结束的情况。 */
export class StartError extends Error {
  override name = 'StartError';
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** 后台固定只监听这个地址（规格 admin-console「后台只监听本机」），不看设置里的值。 */
export const ADMIN_HOST = '127.0.0.1';

/** 清理过期的记住登录凭据的间隔。 */
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'content-length': '0', connection: 'close' });
  res.end();
}

/** 第 4 组：升级请求一律 404（网关在第 8 组接上）。 */
function rejectUpgrade(socket: Duplex): void {
  socket.on('error', () => socket.destroy());
  socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  socket.destroy();
}

function listen(server: Server, host: string, port: number): Promise<ListenAddress> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      const a = server.address() as AddressInfo;
      resolve({ host: a.address, port: a.port });
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export async function startManager(options: StartManagerOptions): Promise<ManagerApp> {
  const dataDir = path.resolve(options.dataDir);
  const log = options.logger ?? createLogger();
  const clock = options.clock ?? systemClock;
  if (!isInitialized(dataDir)) throw new StartError('数据目录还没有初始化，先运行 init', 2);
  let store: Store;
  try {
    store = openStore(path.join(dataDir, DB_FILE));
  } catch (err) {
    if (err instanceof StoreVersionError) throw new StartError('数据库的版本比这个管理端新，请升级管理端', 2);
    throw err;
  }
  const servers: Server[] = [];
  try {
    const settings = resolveSettings(store.settings.all());
    const certs = await ensureEntryCerts(dataDir, settings, () => clock.now());
    if (certs.reissued.length > 0) log.info('entry_certs_reissued', { files: certs.reissued });

    // scrypt 的并发上限是整个管理端的（决策 4），后台和子账号共用一个队列；锁定各一份
    const gate = new ScryptGate();
    const tickets = new TicketTable(clock);
    const accounts = new SubAccountService({ store, clock, logger: log, throttle: new LoginThrottle(clock), gate, tickets });
    const clientApi = createClientApi({ accounts, logger: log });
    const sessions = new AdminSessions(store, clock);
    const adminApi = createAdminServer({ logger: log, authenticate: (cookie) => sessions.authenticate(cookie) });
    adminApi.register(adminAccountRoutes({ store, clock, logger: log, sessions, throttle: new LoginThrottle(clock), gate }));
    adminApi.register(subAccountRoutes({ accounts, logger: log }));
    adminApi.register(settingsRoutes({ store, running: settings, caPem: certs.ca }));
    const vms = new VmLifecycle({ store, clock, logger: log, provider: options.provider ?? new UnavailableProvider() });
    adminApi.register(vmRoutes({ vms, get: (id) => store.vms.get(id), list: () => store.vms.list(), logger: log }));

    const tls = { minVersion: 'TLSv1.2' as const };
    const agentServer = https.createServer({ ...tls, cert: certs.agentEntry.cert, key: certs.agentEntry.key }, (_req, res) => notFound(res));
    const clientServer = https.createServer({ ...tls, cert: certs.clientEntry.cert, key: certs.clientEntry.key }, (req, res) => {
      if ((req.url ?? '').startsWith(CLIENT_API_PREFIX)) clientApi(req, res);
      else notFound(res);
    });
    const adminServer = adminApi.server;
    for (const s of [agentServer, clientServer]) {
      // 握手阶段的 TLS 错误只断开那条 socket
      s.on('tlsClientError', (_err, socket) => socket.destroy());
      s.on('upgrade', (_req, socket: Duplex) => rejectUpgrade(socket));
    }
    adminServer.on('upgrade', (_req, socket: Duplex) => rejectUpgrade(socket));
    servers.push(agentServer, clientServer, adminServer);

    const agentEntry = await listen(agentServer, settings['agentEntry.host'], settings['agentEntry.port']);
    const clientEntry = await listen(clientServer, settings['clientEntry.host'], settings['clientEntry.port']);
    const admin = await listen(adminServer, ADMIN_HOST, settings['admin.port']);
    adminApi.setPort(admin.port);
    log.info('listening', { agentEntry, clientEntry, admin });

    // 过期超过 7 天的记住登录凭据，启动时和之后每天清理一次（决策 6）
    let pruneTimer: TimerHandle | undefined;
    const prune = (): void => {
      try {
        const n = accounts.pruneRefreshTokens();
        if (n > 0) log.info('refresh_tokens_pruned', { count: n });
      } catch (err) {
        log.error('refresh_tokens_prune_failed', { errorName: err instanceof Error ? err.name : typeof err });
      }
      pruneTimer = clock.setTimeout(prune, PRUNE_INTERVAL_MS);
    };
    prune();

    let closing: Promise<void> | undefined;
    return {
      agentEntry,
      clientEntry,
      admin,
      ca: certs.ca,
      store,
      close() {
        closing ??= (async () => {
          if (pruneTimer !== undefined) clock.clearTimeout(pruneTimer);
          await Promise.all(servers.map(closeServer));
          store.close();
          log.info('stopped');
        })();
        return closing;
      },
    };
  } catch (err) {
    await Promise.all(servers.map(closeServer));
    store.close();
    throw err;
  }
}
