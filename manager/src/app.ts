// 管理端的组装（p2-manager design.md 决策 1、2）：打开数据库、检查证书、起三个入口和调度。serve 和测试都调它。
//
// 三个入口：
//   中转端入口  HTTPS，设置 agentEntry.host/port，证书 agent-entry.crt；只有 /agent
//   使用端入口  HTTPS，设置 clientEntry.host/port，证书 client-entry.crt；/client、/client/api/*
//   管理后台    HTTP，固定 127.0.0.1，设置 admin.port；/、/admin/api/*、静态文件
// 不在表里的路径一律 404。两个 HTTPS 入口由网关起（gateway.ts 的 entries，决策 5），身份经 DbDirectory 查：
// 中转端用 VM 的接入凭据，使用端用连接票据。子账号停用时以 4001、改密码和重置密码时以 4003 断开它的所有连接；
// 使用端限速的设置改了立即生效。
//
// 启动后写一条 listening 日志：agentEntry、clientEntry、admin 三个入口实际的 {host, port}。
// close()：不再接新连接，关闭现有连接（网关），写回 last_seen_at，关数据库。
import { mkdirSync } from 'node:fs';
import type { Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WS_CLOSE_CODES } from '@deepsea/protocol';
import { CLIENT_API_PREFIX, createClientApi } from './accounts/client-api.ts';
import { DbDirectory, subIdentity } from './accounts/directory.ts';
import { SubAccountService } from './accounts/sub-accounts.ts';
import { LoginThrottle, ScryptGate } from './accounts/throttle.ts';
import type { ScryptGateOptions } from './accounts/throttle.ts';
import { IpThrottle } from './accounts/ip-throttle.ts';
import { TicketTable } from './accounts/tickets.ts';
import { adminAccountRoutes } from './admin/api-admins.ts';
import { auditRoutes } from './admin/api-audit.ts';
import { createAudit } from './audit/index.ts';
import { usageRoutes } from './admin/api-usage.ts';
import { recordResult } from './usage/manager-usage.ts';
import { UsagePoller } from './usage/poller.ts';
import type { Audit, AuditSink } from './audit/index.ts';
import { subAccountRoutes } from './admin/api-sub-accounts.ts';
import { vmRoutes } from './admin/api-vms.ts';
import { settingsRoutes } from './admin/api-settings.ts';
import { ReclaimPusher } from './agent-ops/reclaim.ts';
import { SignInOps } from './agent-ops/sign-in.ts';
import { agentPackage } from './upgrade/package.ts';
import { Upgrader } from './upgrade/upgrader.ts';
import { HealthPoller } from './agent-ops/health.ts';
import { alertRoutes } from './admin/api-alerts.ts';
import { createAdminServer } from './admin/server.ts';
import { AdminSessions } from './admin/session.ts';
import { systemClock } from './clock.ts';
import type { Clock, TimerHandle } from './clock.ts';
import { DEFAULT_HEARTBEAT, DEFAULT_LIMITS } from './config.ts';
import type { ClientLimits } from './config.ts';
import { DB_FILE, ensureEntryCerts, isInitialized } from './data-dir.ts';
import { startGateway } from './gateway.ts';
import type { Gateway } from './gateway.ts';
import type { InfraPreparerOptions } from './infra/prepare.ts';
import { createAgentSourceFilter } from './infra/agent-source.ts';
import type { FrontMode } from './frp/proxy-protocol.ts';
import { createPublicEntry } from './frp/public-entry.ts';
import type { PublicEntry, PublicEntryOptions } from './frp/public-entry.ts';
import { readPublicEntry } from './frp/config.ts';
import { publicEntryRoutes } from './admin/api-public-entry.ts';
import type { AgentSourceFilterOptions } from './infra/agent-source.ts';
import type { FirewallCheck } from './infra/firewall-check.ts';
import type { OpRunner } from './hyperv/vms.ts';
import { infraRoutes } from './admin/api-infra.ts';
import { backupRoutes } from './admin/api-backup.ts';
import { clientPackageRoutes } from './admin/api-client-package.ts';
import { createClientPackageBuilder } from './client-package/builder.ts';
import type { ClientPackageBuilder, ClientPackageOptions } from './client-package/builder.ts';
import { createBackupScheduler, resolveBackupDir } from './backup/schedule.ts';
import type { BackupScheduler, BackupSchedulerDeps } from './backup/schedule.ts';
import { runnerOf } from './hyperv/vms.ts';
import { createAutoStarter } from './infra/auto-start.ts';
import { createInfraPreparer } from './infra/prepare.ts';
import { createReconciler } from './infra/reconcile.ts';
import type { InfraPreparer } from './infra/prepare.ts';
import { createHyperVProvider, DEFAULT_HYPERV_NAMES } from './vm/hyperv-provider.ts';
import type { HyperVNames, InfraView } from './vm/hyperv-provider.ts';
import type { ForwardedRequest } from './router.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { resolveSettings } from './settings.ts';
import type { Settings } from './settings.ts';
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
  /**
   * 每个转发给中转端的使用端请求发出后调用（测试管理端的 RPC 记录器用，同 GatewayOptions.onForwardRequest）。
   * 只交给调用方，不写日志；调用方抛错不影响转发。管理端自己以 cid mgr 发的请求不经过它。
   */
  onForwardRequest?: (r: ForwardedRequest) => void;
  /**
   * Hyper-V 的实现用的可注入部分（p3b-vm-access design.md 决策 2、3、16）：测试换成假的 runner、假的镜像构建、注入的网卡列表。
   * 给了 runner 时管理端用 Hyper-V 的实现（不看平台和 hyperv.enabled），没给时按 serve 的规则决定。
   */
  hyperv?: ManagerHyperVOptions;
  /**
   * 中转端入口的来源限制（决策 6）用的可注入部分：网卡列表和连接的来源地址。测试注入；默认 os.networkInterfaces、socket.remoteAddress。
   */
  agentEntrySource?: Pick<AgentSourceFilterOptions, 'networkInterfaces' | 'remoteAddress'>;
  /**
   * scrypt 的两个限流器（决策 8：子账号登录和后台登录各一个）的参数；测试用 hold 把名额占住。不给时用默认（子账号 4/64，后台 2/16）。
   */
  scryptGates?: { sub?: ScryptGateOptions; admin?: ScryptGateOptions };
  /** 公网入口（决策 7）的可注入部分：frpc.exe 所在目录（测试"不在或被换过"）、读状态的间隔。没有"frpc 路径"的设置。 */
  publicEntry?: Pick<PublicEntryOptions, 'binaryDir' | 'statusIntervalMs'>;
  /** 中转端升级包（决策 9）。默认从仓库现算；测试给假的包和版本，返回 null 表示升级功能关闭。 */
  upgradePackage?: () => Promise<AgentUpgradePackage | null>;
  /** 备份（p3b-vm-access 决策 12）的可注入部分：建硬链接、跳过 icacls、平台、跑 icacls、授权给谁、每一步开始前的钩子。 */
  backup?: Pick<BackupSchedulerDeps, 'link' | 'skipAcl' | 'platform' | 'runCommand' | 'aclPrincipal' | 'onStep'>;
  /** 使用端安装包（决策 11）的可注入部分：打包脚本（测试换成假的构建）、Electron 的目录（测"依赖没装"）。 */
  clientPackage?: ClientPackageOptions;
}

/** 管理端这份代码对应的中转端包：版本是 tar 的 SHA-256 前 16 个十六进制字符（决策 9）。 */
export interface AgentUpgradePackage {
  version: string;
  tar: Buffer;
}

export interface ManagerHyperVOptions {
  /** P3a 的 OpRunner，默认真的启动 PowerShell。 */
  runner?: OpRunner;
  /**
   * 镜像构建（buildImages）的可注入部分：假的 stageRunner（测试用 hold 控制）、download、items、hypervDir、agentPackage。
   * 默认是 Hyper-V 的实现、真的下载、按 repoRoot 列中转端包。
   */
  build?: InfraPreparerOptions['build'];
  /** 仓库根目录（中转端包用 git ls-files 列文件），默认管理端代码所在的仓库。测"不在 git 检出里"时给一个空目录。 */
  repoRoot?: string;
  /** 查 PID 还在不在（镜像构建锁），默认 process.kill(pid, 0)。 */
  pidAlive?: (pid: number) => boolean;
  /** PowerShell 和 Hyper-V 模块能不能用（readiness 的 hyperv_unavailable），默认能。 */
  hypervAvailable?: () => boolean;
  /** 宿主机的网卡列表（公网地址进丢弃名单，决策 5），默认 os.networkInterfaces。 */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** 防火墙的只读检查（决策 3）。默认不查（unknown）；serve 给 createFirewallCheck()（跑 manager/hyperv/preflight.ps1 的只读查询），测试注入结果。 */
  firewallCheck?: FirewallCheck;
  /** 宿主机的逻辑核数（validateSpec 的 CPU 上限），默认 os.availableParallelism()。 */
  logicalCpus?: number;
  /** 读黄金镜像的虚拟大小（字节），默认读 VHDX 头。测试的假镜像文件不是真的 VHDX，换成固定值。 */
  imageVirtualSizeBytes?: (imagePath: string) => number;
  /**
   * Hyper-V 上的名字（决策 2）：VM 名前缀（默认 deepsea-）、DeepSea 交换机（deepsea-sw）、路由 VM（deepsea-router）、上行交换机
   * （设置 hyperv.uplinkSwitch，默认 Default Switch）。端到端测试用 deepsea-test-<运行编号>- 前缀。serve 不暴露这个选项。
   */
  names?: Partial<HyperVNames>;
  /**
   * 测试注入：跳过启动时的准备（决策 3），直接用给定的就绪状态和 agent 镜像路径。只给建 VM 这一层的测试用；
   * 测启动准备本身的测试不给它，走真实的准备流程（假的 stageRunner）。
   */
  infra?: InfraView;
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
  /** VM 生命周期（测试的进程内句柄用：dropOwnerInMemory）。 */
  readonly vms: VmLifecycle;
  /** 实际用的建 VM 接口（注入的、Hyper-V 的或 UnavailableProvider）。 */
  readonly provider: VmProvider;
  /** 审计（测试的进程内句柄用：writer.flush、dir）。 */
  readonly audit: Audit;
  /** 中转端上报的用量（测试的进程内句柄用：pollNow）。 */
  readonly usage: UsagePoller;
  /** 管理端以 mgr 向中转端发请求（决策 9；测试的进程内句柄用）。 */
  readonly requestAgent: Gateway['requestAgent'];
  /**
   * 换使用端入口的模式（p3b-vm-access 决策 7）：proxy 只监听 127.0.0.1、每条连接要先发 PROXY v2 头；direct 照设置监听。
   * 公网入口启用、停用时调；测试的进程内句柄也用。clientEntry 跟着更新。
   */
  setClientEntryMode(mode: FrontMode): Promise<ListenAddress>;
  /** 公网入口（决策 7；测试的进程内句柄用：frpcPid）。 */
  readonly publicEntry: PublicEntry;
  /** 备份（决策 12；测试的进程内句柄用：status、runNow）。 */
  readonly backup: BackupScheduler;
  /** 使用端安装包（决策 11；测试的进程内句柄用：status、buildPid、idle）。 */
  readonly clientPackage: ClientPackageBuilder;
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

function clientLimitsOf(s: Settings): ClientLimits {
  return {
    bytesPerSec: s['limits.client.bytesPerSec'],
    bytesBurst: s['limits.client.bytesBurst'],
    framesPerSec: s['limits.client.framesPerSec'],
    framesBurst: s['limits.client.framesBurst'],
    maxConnections: s['limits.client.maxConnections'],
  };
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'content-length': '0', connection: 'close' });
  res.end();
}

/** 后台上没有 WebSocket：升级请求一律 404。 */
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
  /**
   * 关闭时依次执行：网关（断开所有连接）在前；审计等 VM 的操作队列跑完再关；VM 生命周期（写回 last_seen_at）在后，最后才关数据库。
   */
  const closers: Array<() => void | Promise<void>> = [];
  const runClosers = async (): Promise<void> => {
    for (const c of closers.splice(0)) {
      try {
        await c();
      } catch (err) {
        log.error('close_failed', { errorName: err instanceof Error ? err.name : typeof err });
      }
    }
  };
  try {
    const settings = resolveSettings(store.settings.all());
    // 公网入口的 frps 地址并进使用端入口证书的 SAN（决策 7）
    const savedPublicEntry = readPublicEntry(store);
    const certs = await ensureEntryCerts(dataDir, settings, () => clock.now(), {
      clientEntry: savedPublicEntry.serverAddr === null ? [] : [savedPublicEntry.serverAddr],
    });
    if (certs.reissued.length > 0) log.info('entry_certs_reissued', { files: certs.reissued });

    // 审计（决策 10、11）：先恢复索引、清理一次，再起入口；保留天数每次清理时从设置现取。网关关掉之后才关审计，
    // 网关关闭时作废的请求还能记下来
    const audit = createAudit({
      dataDir,
      store,
      clock,
      logger: log,
      retentionDays: () => resolveSettings(store.settings.all())['audit.retentionDays'],
      // 管理端自己统计用量（决策 14）：审计订阅收到的 result，按（VM、会话、序号）只算一次
      onResult: (vmId, sid, seq, msg) => recordResult({ store, clock, logger: log }, vmId, sid, seq, msg),
    });
    // 关审计之前先等 VM 的操作队列跑完（收回到一半时关闭，后面几步的记录不丢；第 1 轮审查 B13）。VM 生命周期在后面才建
    let drainVms = (): Promise<void> => Promise.resolve();
    closers.push(async () => {
      await drainVms();
      await audit.close();
    });
    await audit.start();

    // scrypt 的并发：子账号登录和后台登录各一个限流器（p3b-vm-access 决策 8），外网把子账号那份占满时管理员照样能登录；锁定各一份
    const gate = new ScryptGate({ maxConcurrent: 4, maxQueue: 64, ...options.scryptGates?.sub });
    const adminGate = new ScryptGate({ maxConcurrent: 2, maxQueue: 16, ...options.scryptGates?.admin });
    // 按来源地址限制子账号的登录和改密码（决策 8），改设置立即生效
    const ipThrottles = {
      login: new IpThrottle({ clock, perMinute: settings['login.ipAttemptsPerMinute'] }),
      password: new IpThrottle({ clock, perMinute: settings['login.ipAttemptsPerMinute'] }),
    };
    const tickets = new TicketTable(clock);
    // 网关在后面才起来；停用、改密码、重置密码时以 4001 / 4003 断开这个子账号的所有连接（决策 5、6）
    let gateway: Gateway | undefined;
    const accounts = new SubAccountService({
      store,
      clock,
      logger: log,
      throttle: new LoginThrottle(clock),
      gate,
      tickets,
      events: {
        onLoginsRevoked: (id, reason) => {
          gateway?.disconnectIdentity(subIdentity(id), reason === 'disabled' ? WS_CLOSE_CODES.accountDisabled : WS_CLOSE_CODES.loginInvalid);
        },
        // 子账号的登录、失败、锁定和退出：记来源地址和使用端版本，不记密码
        onLoginAttempt: (a) =>
          audit.login({
            who: 'sub',
            action: a.ok ? 'login' : a.lockedNow === true ? 'locked' : 'login_failed',
            username: a.username,
            accountId: a.subAccountId ?? null,
            error: a.ok ? null : (a.error ?? null),
            remote: a.remote ?? null,
            clientVersion: a.clientVersion ?? null,
          }),
        onLogout: (e) =>
          audit.login({ who: 'sub', action: 'logout', username: e.username, accountId: e.subAccountId, remote: e.remote ?? null, clientVersion: e.clientVersion ?? null }),
      },
    });
    const clientApi = createClientApi({
      accounts,
      logger: log,
      ipThrottles,
      onRateLimited: (remote) => audit.login({ who: 'sub', action: 'rate_limited', username: null, remote }),
    });
    const sessions = new AdminSessions(store, clock);
    const adminApi = createAdminServer({ logger: log, authenticate: (cookie) => sessions.authenticate(cookie) });
    adminApi.register(adminAccountRoutes({ store, clock, logger: log, sessions, throttle: new LoginThrottle(clock), gate: adminGate, audit }));
    adminApi.register(auditRoutes({ query: audit.query }));
    adminApi.register(usageRoutes({ store }));
    // 健康信息（决策 13）：中转端连上后每 60 秒取一次，授权成功后立即取一次；网关起来后接上 requestAgent
    // 中转端升级（决策 9）：启动时算一次这份代码的包，算不出来时升级功能关闭
    const upgradePkg = await (options.upgradePackage ?? (() => agentPackage()))();
    if (upgradePkg === null) log.warn('upgrade_unavailable', { reason: 'no_package' });
    const upgrader = new Upgrader({
      store,
      clock,
      logger: log,
      audit,
      pkg: upgradePkg,
      auto: () => resolveSettings(store.settings.all())['upgrade.auto'],
      isOnline: (id) => vms.isOnline(id),
    });
    closers.push(() => upgrader.close());
    const health = new HealthPoller({ store, clock, logger: log, onHealth: (id, h) => upgrader.onHealth(id, h) });
    // 中转端入口的来源限制（决策 6），改设置立即生效
    const agentSource = createAgentSourceFilter({
      allowFrom: settings['agentEntry.allowFrom'],
      uplinkSwitch: options.hyperv?.names?.uplinkSwitch ?? settings['hyperv.uplinkSwitch'],
      store,
      clock,
      logger: log,
      ...options.agentEntrySource,
    });
    closers.push(() => health.close());
    // 建 VM 的接口（p3b-vm-access 决策 2）：注入的优先；给了 hyperv.runner 时用 Hyper-V 的实现
    // （第 9 组起 serve 在 Windows 且 hyperv.enabled 时也用它）。中转端入口的端口在监听之后才知道，所以传取值函数
    let agentEntryPort = 0;
    const hv =
      options.provider !== undefined
        ? { provider: options.provider, infra: undefined }
        : hypervSetup(settings['hyperv.enabled'] ? options.hyperv : undefined, {
            dataDir,
            settings,
            caPem: certs.ca,
            agentEntryPort: () => agentEntryPort,
            logger: log,
            store,
            clock,
            audit,
          });
    const provider: VmProvider = hv.provider;
    if (hv.infra !== undefined) {
      const infra = hv.infra;
      adminApi.register(infraRoutes({ infra, logger: log, audit, agentPackageVersion: upgradePkg?.version ?? null }));
      // 先于审计关闭（unshift 排到审计前面），关闭期间记的审计不丢（统一审查 F21）
      closers.unshift(() => infra.close());
    }
    const vms = new VmLifecycle({
      store,
      clock,
      logger: log,
      provider,
      audit,
      // 销毁成功后重算重复账号，剩下的那台不再标着（第 1 轮审查 B11）
      onDestroyed: () => health.recomputeDuplicates(),
    });
    closers.push(() => vms.close());
    drainVms = () => vms.drain();
    // 自动开机和核对（p3b-vm-access 决策 4）：只在建 VM 的接口能开机、能列出 VM 时（Hyper-V 的实现）
    const autoStarter = provider.start !== undefined ? createAutoStarter({ store, clock, logger: log, provider, isOnline: (id) => vms.isOnline(id), audit }) : undefined;
    const reconciler = provider.listVms !== undefined ? createReconciler({ store, clock, logger: log, provider }) : undefined;
    // 这两个同样先于审计关闭（统一审查 F21）
    if (autoStarter !== undefined) closers.unshift(() => autoStarter.close());
    if (reconciler !== undefined) closers.unshift(() => reconciler.close());
    adminApi.register(
      subAccountRoutes({
        accounts,
        logger: log,
        audit,
        // 删除子账号时按收回的流程销毁它的 VM（决策 7、8）；数据库里查，含上次没销毁成功、还在 destroying 的
        destroyVmOf: async (subId) => {
          const vmId = vms.liveVmOf(subId);
          if (vmId === undefined) return true;
          const r = await vms.destroyForDeletion(vmId);
          return r.ok || r.error === 'destroyed';
        },
      }),
    );
    // 回收时长：中转端连上时和改设置时下发（决策 7、15）；值每次从数据库读当前设置
    const reclaim = new ReclaimPusher({
      values: () => {
        const s = resolveSettings(store.settings.all());
        return { idleMs: s['reclaim.idleMs'], unattendedMs: s['reclaim.unattendedMs'] };
      },
      online: () => vms.onlineIds(),
      logger: log,
    });
    // 备份（决策 12）：设置每次现取；监听起来之后 start（清临时目录、排下一次）。关闭时等正在跑的一次结束：
    // 放在审计之前关（跑完要记审计），unshift 之后只排在网关后面
    const backup = createBackupScheduler({
      dataDir,
      store,
      clock,
      logger: log,
      audit,
      config: () => {
        const s = resolveSettings(store.settings.all());
        return { hour: s['backup.hour'], keepDays: s['backup.keepDays'], dir: resolveBackupDir(dataDir, s['backup.dir']) };
      },
      ...options.backup,
    });
    closers.unshift(() => backup.close());
    adminApi.register(backupRoutes({ backup, logger: log, audit }));
    adminApi.register(
      settingsRoutes({
        store,
        running: settings,
        caPem: certs.ca,
        audit,
        // 使用端的限速改了立即生效：已有的令牌桶截到新上限（决策 5）；回收时长改了下发给在线的中转端
        onChange: (changed, after) => {
          if (changed.includes('agentEntry.allowFrom')) agentSource.setAllowFrom(after['agentEntry.allowFrom']);
          if (changed.includes('login.ipAttemptsPerMinute')) {
            ipThrottles.login.setPerMinute(after['login.ipAttemptsPerMinute']);
            ipThrottles.password.setPerMinute(after['login.ipAttemptsPerMinute']);
          }
          if (changed.includes('backup.hour')) backup.reschedule();
          if (changed.some((k) => k.startsWith('limits.client.'))) gateway?.setClientLimits(clientLimitsOf(after));
          if (changed.some((k) => k.startsWith('reclaim.'))) void reclaim.pushAll();
        },
      }),
    );
    // 中转端上报的用量（决策 14）：连上 5 分钟后取第一次，之后每小时；网关起来后接上 requestAgent
    const usage = new UsagePoller({ store, clock, logger: log });
    closers.push(() => usage.close());
    adminApi.register(alertRoutes({ store, clock, logger: log, audit }));
    // Claude 授权（决策 12）：网关起来后接上 requestAgent
    const signIn = new SignInOps({
      get: (id) => store.vms.get(id),
      isOnline: (id) => vms.isOnline(id),
      signedIn: (id) => vms.signedIn(id),
      onSignedIn: (id) => void health.pollNow(id),
      clock,
      logger: log,
    });
    adminApi.register(
      vmRoutes({
        vms,
        get: (id) => store.vms.get(id),
        list: () => store.vms.list(),
        logger: log,
        isOnline: (id) => vms.isOnline(id),
        signIn,
        audit,
        ...(upgradePkg !== null ? { upgrader } : {}),
      }),
    );

    const adminServer = adminApi.server;
    adminServer.on('upgrade', (_req, socket: Duplex) => rejectUpgrade(socket));
    servers.push(adminServer);

    // 两个 HTTPS 入口由网关起（决策 2、5）：中转端入口只有 /agent，使用端入口有 /client 和 /client/api/*，其余 404
    gateway = await startGateway({
      config: { limits: { client: clientLimitsOf(settings), agent: DEFAULT_LIMITS.agent }, heartbeat: DEFAULT_HEARTBEAT },
      logger: log,
      clock,
      directory: new DbDirectory({ accounts, vms }),
      observer: audit.observer,
      ...(options.onForwardRequest === undefined ? {} : { onForwardRequest: options.onForwardRequest }),
      entries: [
        {
          name: 'agentEntry',
          host: settings['agentEntry.host'],
          port: settings['agentEntry.port'],
          tls: certs.agentEntry,
          acceptSocket: (socket) => agentSource.accept(socket),
          paths: ['/agent'],
        },
        {
          name: 'clientEntry',
          host: settings['clientEntry.host'],
          port: settings['clientEntry.port'],
          tls: certs.clientEntry,
          // 前置层（决策 7）：公网入口启用着就从 proxy 开始，之后由公网入口切换
          front: { mode: savedPublicEntry.enabled ? 'proxy' : 'direct' },
          paths: ['/client'],
          onRequest: (req, res) => {
            if ((req.url ?? '').startsWith(CLIENT_API_PREFIX)) clientApi(req, res);
            else notFound(res);
          },
        },
      ],
      agentEvents: {
        connected: (id) => {
          vms.agentConnected(id);
          void reclaim.pushTo(id);
          health.connected(id);
          usage.connected(id);
          audit.subscriber.connected(id).catch((err: unknown) => {
            log.error('internal_error', { what: 'audit.connected', errorName: err instanceof Error ? err.name : typeof err });
          });
        },
        disconnected: (id) => {
          audit.subscriber.disconnected(id);
          health.disconnected(id);
          usage.disconnected(id);
          upgrader.disconnected(id);
          vms.agentDisconnected(id);
        },
        seen: (id) => vms.agentSeen(id),
      },
    });
    const gw = gateway;
    closers.unshift(() => gw.close());
    vms.attachAgents(gw);
    reclaim.attach((agentId, method, params, opts) => gw.requestAgent(agentId, method, params, opts));
    signIn.attach((agentId, method, params, opts) => gw.requestAgent(agentId, method, params, opts));
    health.attach((agentId, method, params, opts) => gw.requestAgent(agentId, method, params, opts));
    upgrader.attach((agentId, method, params, opts) => gw.requestAgent(agentId, method, params, opts));
    usage.attach((agentId, method, params, opts) => gw.requestAgent(agentId, method, params, opts));
    audit.subscriber.attach(
      (agentId, method, params, opts) => gw.requestAgent(agentId, method, params, opts),
      (agentId, paused) => gw.sendMgrFlow(agentId, paused),
    );
    // 公网入口（决策 7）：保存立即生效；启动时按存起来的配置运行；关闭时先于网关结束 frpc
    const publicEntry = createPublicEntry({
      dataDir,
      store,
      clock,
      logger: log,
      audit,
      initialMode: savedPublicEntry.enabled ? 'proxy' : 'direct',
      setClientEntryMode: (mode) => gw.setEntryMode('clientEntry', mode),
      clientEntry: () => gw.addresses[1]!,
      reissueClientCert: async (serverAddr) => {
        const c = await ensureEntryCerts(dataDir, settings, () => clock.now(), { clientEntry: serverAddr === null ? [] : [serverAddr] });
        if (c.reissued.length > 0) log.info('entry_certs_reissued', { files: c.reissued });
        gw.setEntryTls('clientEntry', c.clientEntry);
      },
      ...options.publicEntry,
    });
    closers.unshift(() => publicEntry.close());
    adminApi.register(publicEntryRoutes({ publicEntry }));
    // 使用端安装包（决策 11）：主机名取这次启动时生效的设置（改了要重启才进证书，同 settingsRoutes 的 running），
    // 端口取使用端入口实际监听的；启动时清上次留下的临时目录；关闭时结束正在跑的打包子进程
    const clientPackage = createClientPackageBuilder({
      dataDir,
      store,
      clock,
      logger: log,
      audit,
      clientEntryHostnames: () => settings['clientEntry.hostnames'],
      clientEntryPort: () => gw.addresses[1]!.port,
      ...options.clientPackage,
    });
    closers.unshift(() => clientPackage.close());
    clientPackage.start();
    adminApi.register(clientPackageRoutes({ builder: clientPackage, logger: log }));
    const [agentEntry, clientEntry] = gateway.addresses as [ListenAddress, ListenAddress];
    agentEntryPort = agentEntry.port;
    // 启动准备在监听起来之后在后台跑，不挡住启动（决策 3）
    hv.infra?.start();
    autoStarter?.start();
    reconciler?.start();
    backup.start();
    void publicEntry.start().catch((err: unknown) => {
      log.error('internal_error', { what: 'publicEntry.start', errorName: err instanceof Error ? err.name : typeof err });
    });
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
      // 换模式以后跟着网关更新（setClientEntryMode）
      get clientEntry() {
        return gw.addresses[1] ?? clientEntry;
      },
      admin,
      ca: certs.ca,
      store,
      vms,
      provider,
      audit,
      backup,
      usage,
      requestAgent: (agentId, method, params, opts) => gw.requestAgent(agentId, method, params, opts),
      setClientEntryMode: (mode) => gw.setEntryMode('clientEntry', mode),
      clientPackage,
      publicEntry,
      close() {
        closing ??= (async () => {
          if (pruneTimer !== undefined) clock.clearTimeout(pruneTimer);
          await runClosers();
          await Promise.all(servers.map(closeServer));
          store.close();
          log.info('stopped');
        })();
        return closing;
      },
    };
  } catch (err) {
    await runClosers();
    await Promise.all(servers.map(closeServer));
    store.close();
    throw err;
  }
}

/**
 * 按选项决定建 VM 的接口（决策 2、3）：没给 hyperv 选项（或设置 hyperv.enabled 为假）时是 UnavailableProvider；
 * 给了就是 Hyper-V 的实现，runner 默认真的启动 PowerShell。没注入 infra 时走真实的启动准备（infra/prepare.ts），
 * 由调用方在监听起来之后 start()。
 */
function hypervSetup(
  hv: ManagerHyperVOptions | undefined,
  ctx: { dataDir: string; settings: Settings; caPem: string; agentEntryPort: () => number; logger: Logger; store: Store; clock: Clock; audit?: AuditSink },
): { provider: VmProvider; infra: InfraPreparer | undefined } {
  if (hv === undefined) return { provider: new UnavailableProvider(), infra: undefined };
  const runner = runnerOf(hv.runner === undefined ? {} : { runner: hv.runner });
  // VM 根目录默认 <数据目录>\vms（决策 2），设置 hyperv.vmRoot 可以改（决策 13）；P3a 的 createVm 和 installNetwork 要求它已经存在
  const vmRoot = ctx.settings['hyperv.vmRoot'] || path.join(ctx.dataDir, 'vms');
  // 上行交换机：测试的 names 优先，其次设置 hyperv.uplinkSwitch
  const names = { ...DEFAULT_HYPERV_NAMES, uplinkSwitch: ctx.settings['hyperv.uplinkSwitch'], ...hv.names };
  // 建不出来（指到不存在的盘、拔掉的盘等）时不让管理端起不来（统一审查 F9）：记日志，Hyper-V 部分不可用
  // （新建 VM 回 503 no_provider），其余照常，后台能把设置改回来（改了要重启）
  try {
    mkdirSync(vmRoot, { recursive: true });
  } catch (err) {
    ctx.logger.error('hyperv_vm_root_unavailable', { vmRoot, errorCode: (err as NodeJS.ErrnoException | null)?.code ?? 'unknown' });
    return { provider: new UnavailableProvider(), infra: undefined };
  }
  const preparer =
    hv.infra === undefined
      ? createInfraPreparer({
          store: ctx.store,
          clock: ctx.clock,
          logger: ctx.logger,
          cacheDir: ctx.settings['hyperv.imageCache'] || path.join(ctx.dataDir, 'images'),
          ...(hv.repoRoot === undefined ? {} : { repoRoot: hv.repoRoot }),
          ...(hv.build === undefined ? {} : { build: hv.build }),
          ...(hv.pidAlive === undefined ? {} : { pidAlive: hv.pidAlive }),
          ...(hv.hypervAvailable === undefined ? {} : { hypervAvailable: hv.hypervAvailable }),
          network: {
            runner,
            names,
            vmRoot,
            agentEntryPort: ctx.agentEntryPort,
            ...(hv.networkInterfaces === undefined ? {} : { networkInterfaces: hv.networkInterfaces }),
            ...(hv.firewallCheck === undefined ? {} : { firewallCheck: hv.firewallCheck }),
            ...(hv.imageVirtualSizeBytes === undefined ? {} : { imageVirtualSizeBytes: hv.imageVirtualSizeBytes }),
            ...(ctx.audit === undefined ? {} : { audit: ctx.audit }),
          },
        })
      : undefined;
  const infra: InfraView = hv.infra ?? preparer!;
  const provider = createHyperVProvider({
    runner,
    names,
    vmRoot,
    agentEntryPort: ctx.agentEntryPort,
    caPem: ctx.caPem,
    infra,
    ...(hv.logicalCpus === undefined ? {} : { logicalCpus: hv.logicalCpus }),
    ...(hv.imageVirtualSizeBytes === undefined ? {} : { imageVirtualSizeBytes: hv.imageVirtualSizeBytes }),
    logger: ctx.logger,
  });
  return { provider, infra: preparer };
}
