// 启动时的准备：镜像（p3b-vm-access design.md 决策 3；网络部分在第 10 组）。
//
// serve 起好监听之后在后台跑，不挡住启动；状态只在内存里，GET /admin/api/infra 显示。
// - 镜像：checking → building {kind, phase, startedAt} → ready {agent, router} 或 failed {error, at}。
//   1. 调 P3a 的 buildImages({ cacheDir, salt, onProgress })；输入没变时它直接返回缓存里的产物；
//   2. 缓存里没有时开始构建，期间 readiness() 回 image_building；
//   3. 成功后把两个镜像的文件名、哈希、claude 版本和时间记进 settings 表的 infra.image（不是后台能改的设置项，
//      resolveSettings 不认识它）；
//   4. 失败：failed，记告警 image_build_failed（带错误信息），readiness() 回 image_failed，不自动重试。
// - 重新构建：上次失败时原样再构建一次；上次成功时 infra.imageSalt 加 1 再构建（出一个新文件名的 agent 镜像）；
//   正在构建时回 busy。旧镜像不删。
// - 同一个缓存目录同一时间只构建一次：进程内只有一个构建；缓存目录里的 build.lock 写着 PID，
//   锁着的进程还在时不构建（failed，错误里有那个 PID），不在了就接管；构建结束删锁。
// - 不在 git 检出里（列不出中转端包的文件）：failed，错误写明"管理端要在 git 检出的仓库里运行"。
// - 网络（给了 options.network 时）：镜像 ready 之后 pending → installing → ready / failed。
//   期望的路由配置 {routerImage, relayPort, dropAddresses, uplinkSwitch, vmRoot} 和 settings 表的 infra.router（上次装成功的）比较：
//   一样且路由 VM 在：关着就开机，然后 ready；不一样或路由 VM 不在：removeNetwork({keepSwitch}) 再 installNetwork，
//   成功后更新 infra.router。旧记录里没有 uplinkSwitch、vmRoot 时算不一样；删旧路由 VM 按记录里的 vmRoot。失败：failed，告警 network_failed；权限失败时带要以管理员身份运行的命令。
//   "重新安装网络"强制拆了重装，记管理审计 infra.network_reinstall。
// - 宿主机公网地址（决策 5）：每 ADDRESS_CHECK_MS 比对一次；和 infra.router 里的不一样、并且连续两次查到的相同，
//   就重建路由 VM（离上次因地址重建开始不到 ROUTER_REBUILD_MIN_INTERVAL_MS 就等到满了再建，失败的那次也算），记审计 infra.router_rebuilt
//   （操作者为系统：actor null，带新旧地址）。
// - 防火墙：网络 ready 之后、每次比对时只读检查一次（firewall-check.ts），不改防火墙。上一次还没查完时跳过；
//   关闭时结束正在查的那次（AbortSignal）。
// - readiness()：镜像 ready 且网络 ready（没给 network 时不看网络）才是 {ok: true}；Hyper-V 不可用时 hyperv_unavailable；
//   网络没 ready 时 network_not_ready。
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { agentPackageEntries, gitLsFiles } from '../hyperv/image/agent-package.ts';
import { buildImages } from '../hyperv/image/build.ts';
import type { BuildImagesOptions, BuildPhase, BuiltImage, ImageKind } from '../hyperv/image/build.ts';
import { REPO_ROOT } from '../hyperv/image/inputs.ts';
import type { NetworkInterfaceInfo } from 'node:os';
import type { AuditSink } from '../audit/index.ts';
import { networkInterfaces as osNetworkInterfaces } from 'node:os';
import { HyperVOpError } from '../hyperv/errors.ts';
import { ADMIN_SCRIPT, getVmState, installNetwork, removeNetwork, startVm } from '../hyperv/vms.ts';
import type { HyperVOptions, OpRunner } from '../hyperv/vms.ts';
import { hostPublicAddresses } from './host-address.ts';
import type { Logger } from '../log.ts';
import type { FirewallCheck, FirewallState } from './firewall-check.ts';
import type { HyperVNames } from '../vm/hyperv-provider.ts';
import type { Store } from '../store/index.ts';
import type { Readiness } from '../vm/provider.ts';
import type { InfraView } from '../vm/hyperv-provider.ts';

/** 一个镜像产物（GET infra 里显示的部分）。 */
export interface ImageInfo {
  /** 文件名，例如 agent-0123456789abcdef.vhdx。 */
  file: string;
  /** 输入哈希。 */
  hash: string;
  /** agent 镜像里 `claude --version` 的输出；路由镜像为 null。 */
  claudeVersion: string | null;
  /** 构建时间（ISO 8601）。 */
  builtAt: string;
}

export type ImageState =
  | { state: 'checking' }
  | { state: 'building'; kind: ImageKind; phase: BuildPhase; startedAt: string }
  | { state: 'ready'; agent: ImageInfo; router: ImageInfo }
  | { state: 'failed'; error: string; at: string };

/** 镜像构建锁的文件名（在缓存目录里）。 */
export const BUILD_LOCK_FILE = 'build.lock';

/** 不在 git 检出里时的错误信息。 */
export const NOT_GIT_CHECKOUT_ERROR = '管理端要在 git 检出的仓库里运行（列不出中转端包的文件）';

/** settings 表里的内部状态（不是后台的设置项）。 */
export const INFRA_IMAGE_KEY = 'infra.image';
export const INFRA_IMAGE_SALT_KEY = 'infra.imageSalt';

/** 网络的状态（决策 3）。 */
export type NetworkState =
  | { state: 'pending' }
  | { state: 'installing' }
  | { state: 'ready'; dropAddresses: string[] }
  | {
      state: 'failed';
      error: string;
      at: string;
      /** 因为权限失败时，要以管理员身份运行的命令（install-network-admin.ps1 -SwitchName <交换机>）；否则 null。 */
      adminCommand: string | null;
    };

/** settings 表里上次装成功的路由配置（内部状态，不是后台设置项）。 */
export const INFRA_ROUTER_KEY = 'infra.router';
export interface RouterConfig {
  routerImage: string;
  relayPort: number;
  dropAddresses: string[];
  /**
   * 路由 VM 上行网卡接的交换机（设置 hyperv.uplinkSwitch，改了要重启）。中转端入口的来源检查按设置里的交换机判断，
   * 路由 VM 还接在旧交换机上时所有中转端连接都会被拒，所以变了就重建（审查意见 F5）。比较不分大小写（Hyper-V 的名字不分）。
   */
  uplinkSwitch: string;
  /** 路由 VM 所在的 VM 根目录（设置 hyperv.vmRoot，改了要重启）。变了就按旧目录删掉、在新目录里重建。 */
  vmRoot: string;
}

/** 公网地址多久比对一次（毫秒）。 */
export const ADDRESS_CHECK_MS = 60_000;
/** 两次因地址变化重建路由 VM 之间至少隔多久（毫秒）。 */
export const ROUTER_REBUILD_MIN_INTERVAL_MS = 5 * 60_000;

/** 网络部分要的东西（第 10 组）。没给时只准备镜像，readiness 不看网络（只给建 VM 这层的测试用）。 */
export interface InfraNetworkOptions {
  runner: OpRunner;
  names: Pick<HyperVNames, 'switchName' | 'routerName' | 'uplinkSwitch'>;
  vmRoot: string;
  /** 中转端入口实际监听的端口（监听之后才知道）。 */
  agentEntryPort: () => number;
  /** 宿主机的网卡列表，默认 os.networkInterfaces。 */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** 防火墙只读检查；默认不查（状态 unknown），serve 给 createFirewallCheck()。 */
  firewallCheck?: FirewallCheck;
  /** 记管理审计（重新安装网络、因地址变化重建路由 VM）。 */
  audit?: AuditSink;
  /** 读路由镜像的虚拟大小，默认读 VHDX 头（测试的假镜像不是真 VHDX）。 */
  imageVirtualSizeBytes?: (imagePath: string) => number;
}

export interface InfraPreparerOptions {
  store: Store;
  clock: Clock;
  logger: Logger;
  /** 镜像缓存目录（不存在时建出来）。 */
  cacheDir: string;
  /** 仓库根目录：中转端包用 git ls-files 列文件，默认管理端代码所在的仓库。列不出来时镜像 failed（不在 git 检出里）。 */
  repoRoot?: string;
  /**
   * buildImages 的可注入部分：测试给假的 stageRunner、download、items、hypervDir，也可以给 agentPackage（给了就不按 repoRoot 列文件）。
   * cacheDir、salt、onProgress 由这里给。
   */
  build?: Omit<BuildImagesOptions, 'cacheDir' | 'salt' | 'onProgress'>;
  /** 查 PID 还在不在，默认 process.kill(pid, 0)。 */
  pidAlive?: (pid: number) => boolean;
  /** PowerShell 和 Hyper-V 模块能不能用；默认能（P3a 的 runner 会在第一次调用时报错）。 */
  hypervAvailable?: () => boolean;
  network?: InfraNetworkOptions;
}

export interface InfraPreparer extends InfraView {
  /** 开始后台准备（只调一次）。 */
  start(): void;
  /** 镜像的当前状态。 */
  image(): ImageState;
  /** 重新构建；正在构建时为 'busy'。 */
  rebuildImage(): 'started' | 'busy';
  /** 网络的当前状态。 */
  network(): NetworkState;
  /** 宿主机现在的公网地址（最近一次比对的结果）。 */
  hostAddresses(): string[];
  /** 防火墙检查的结果。 */
  firewall(): FirewallState;
  /** 重新安装网络（拆了重装路由 VM）；镜像没就绪或正在装时为 'busy'。actor 记进审计。 */
  reinstallNetwork(actor: { id: number; username: string }): 'started' | 'busy';
  readiness(): Readiness;
  /** 等当前的准备或构建结束（关闭和测试用）。 */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** GET /admin/api/infra 的镜像部分（时间都是 ISO 字符串）。网络、公网地址、防火墙、中转端包版本由第 10、15、17 组加。 */
export interface InfraImageResponse {
  image: ImageState;
}

/** GET /admin/api/infra 的响应（中转端包版本由第 17 组加）。 */
export interface InfraResponse extends InfraImageResponse {
  network: NetworkState;
  hostAddresses: string[];
  firewall: FirewallState;
}

/** 存进 settings 表 infra.image 的内容。 */
export interface StoredImages {
  agent: ImageInfo & { path: string };
  router: ImageInfo & { path: string };
}

/** 默认的进程存活检查：signal 0 不发信号，只查权限和存在（EPERM 说明进程在、只是不是我们的）。 */
export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 构建锁被别的进程占着。 */
class BuildLockedError extends Error {
  constructor(pid: number, file: string) {
    super(`镜像缓存正被进程 ${pid} 构建（锁文件 ${file}），等它结束后在后台点"重新构建"`);
    this.name = 'BuildLockedError';
  }
}

function info(b: BuiltImage): ImageInfo & { path: string } {
  return {
    file: b.manifest.file,
    hash: b.manifest.hash,
    claudeVersion: b.manifest.claudeVersion ?? null,
    builtAt: b.manifest.builtAt,
    path: b.path,
  };
}

const publicInfo = ({ file, hash, claudeVersion, builtAt }: ImageInfo): ImageInfo => ({ file, hash, claudeVersion, builtAt });

export function createInfraPreparer(options: InfraPreparerOptions): InfraPreparer {
  const { store, clock, logger, cacheDir } = options;
  const pidAlive = options.pidAlive ?? defaultPidAlive;
  const hypervAvailable = options.hypervAvailable ?? (() => true);
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const lockFile = path.join(cacheDir, BUILD_LOCK_FILE);
  // 列不出中转端包的文件（不是 git 检出、没有 git）：错误信息换成固定的一句
  const agentPackage =
    options.build?.agentPackage ??
    (async () => {
      let files: string[];
      try {
        files = gitLsFiles(repoRoot);
      } catch {
        throw new Error(NOT_GIT_CHECKOUT_ERROR);
      }
      return agentPackageEntries(repoRoot, () => files);
    });
  const iso = (): string => new Date(clock.now()).toISOString();

  let state: ImageState = { state: 'checking' };
  let images: StoredImages | undefined;
  let running: Promise<void> | undefined;
  let closed = false;

  const settings = (): Record<string, unknown> => store.settings.all();
  const salt = (): number => {
    const v = settings()[INFRA_IMAGE_SALT_KEY];
    return Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0;
  };

  /** 拿锁：没有锁就建；锁里的进程还在就抛 BuildLockedError；不在了（或内容不是 PID）就接管。 */
  const acquireLock = (): void => {
    mkdirSync(cacheDir, { recursive: true });
    try {
      writeFileSync(lockFile, `${process.pid}\n`, { flag: 'wx' });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const text = readFileSync(lockFile, 'utf8').trim();
    const pid = /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : undefined;
    if (pid !== undefined && pid !== process.pid && pidAlive(pid)) throw new BuildLockedError(pid, lockFile);
    const tmp = `${lockFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${process.pid}\n`);
    renameSync(tmp, lockFile);
    logger.warn('image_build_lock_taken_over', { stalePid: pid ?? null });
  };
  const releaseLock = (): void => {
    try {
      if (readFileSync(lockFile, 'utf8').trim() === String(process.pid)) rmSync(lockFile, { force: true });
    } catch {
      // 锁已经不在
    }
  };

  const fail = (err: unknown): void => {
    const error = err instanceof Error ? err.message : String(err);
    state = { state: 'failed', error, at: iso() };
    logger.error('image_build_failed', { errorName: err instanceof Error ? err.name : typeof err });
    if (closed) return;
    store.alerts.insert({ at: clock.now(), kind: 'image_build_failed', vmId: null, subAccountId: null, source: null, detail: { error } });
  };

  // ---- 网络（决策 3、5） ----
  const net = options.network;
  let netState: NetworkState = { state: 'pending' };
  /** 交给（或要交给）路由 VM 的丢弃地址。 */
  let hostAddrs: string[] = [];
  /** 最近一次比对看到的公网地址（GET infra 显示的）。 */
  let seenAddrs: string[] = [];
  let fw: FirewallState = { state: 'unknown' };
  let netRunning: Promise<void> | undefined;
  /** 和 infra.router 不同、已经看到一次的地址（等第二次相同再重建）。 */
  let candidate: string[] | undefined;
  let lastRebuildAt = Number.NEGATIVE_INFINITY;
  let addrTimer: ReturnType<Clock['setTimeout']> | undefined;
  // 真的查询会启动 PowerShell：库里默认不查（unknown），serve 在 main.ts 里显式给出 createFirewallCheck()
  const firewallCheck: FirewallCheck = net?.firewallCheck ?? (async () => ({ state: 'unknown' }));
  const readAddresses = (): string[] => hostPublicAddresses((net?.networkInterfaces ?? osNetworkInterfaces)());
  const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
  /**
   * 上次装成功的配置。uplinkSwitch、vmRoot 是后来加的两项：旧记录里没有时为 undefined，sameConfig 按"不一样"处理、
   * 重建一次（不知道旧路由 VM 接在哪个交换机上，宁可多断网约 30 秒，也不把接错的判成 ready）。
   */
  const storedRouter = (): (Omit<RouterConfig, 'uplinkSwitch' | 'vmRoot'> & Partial<Pick<RouterConfig, 'uplinkSwitch' | 'vmRoot'>>) | undefined => {
    const v = settings()[INFRA_ROUTER_KEY] as Partial<RouterConfig> | undefined;
    if (v === undefined || v === null || typeof v !== 'object') return undefined;
    if (typeof v.routerImage !== 'string' || !Number.isInteger(v.relayPort) || !Array.isArray(v.dropAddresses)) return undefined;
    if (!v.dropAddresses.every((a) => typeof a === 'string')) return undefined;
    return {
      routerImage: v.routerImage,
      relayPort: v.relayPort!,
      dropAddresses: [...v.dropAddresses],
      ...(typeof v.uplinkSwitch === 'string' ? { uplinkSwitch: v.uplinkSwitch } : {}),
      ...(typeof v.vmRoot === 'string' ? { vmRoot: v.vmRoot } : {}),
    };
  };
  const samePathText = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const sameConfig = (a: NonNullable<ReturnType<typeof storedRouter>>, b: RouterConfig): boolean =>
    a.routerImage.toLowerCase() === b.routerImage.toLowerCase() &&
    a.relayPort === b.relayPort &&
    sameList(a.dropAddresses, b.dropAddresses) &&
    a.uplinkSwitch !== undefined &&
    a.uplinkSwitch.toLowerCase() === b.uplinkSwitch.toLowerCase() &&
    a.vmRoot !== undefined &&
    samePathText(a.vmRoot, b.vmRoot);

  /** 正在跑的防火墙查询；关闭时用 fwAbort 结束它（真的查询起了 PowerShell）。 */
  let fwRunning: Promise<void> | undefined;
  const fwAbort = new AbortController();
  /** 查一次防火墙。上一次还没查完时不再起一个（审查意见 F15：真的查询每次起 PowerShell，期限 2 分钟，比对每分钟一次）。 */
  const checkFirewall = (): Promise<void> => {
    if (net === undefined || closed) return Promise.resolve();
    if (fwRunning !== undefined) return fwRunning;
    const n = net;
    // 查询放到下一个微任务里开始：它同步抛错时，finally 也在 fwRunning 赋值之后才清掉它
    fwRunning = Promise.resolve().then(async () => {
      try {
        const result = await firewallCheck(n.agentEntryPort(), fwAbort.signal);
        if (!closed) fw = result;
      } catch (err) {
        if (!closed) fw = { state: 'error', error: err instanceof Error ? err.message : String(err) };
      } finally {
        fwRunning = undefined;
      }
    });
    return fwRunning;
  };

  type NetReason = 'startup' | 'reinstall' | 'address';
  /** 准备一次网络：startup 时配置一样就不重建；reinstall、address 强制拆了重装。 */
  const prepareNetwork = async (reason: NetReason, actor?: { id: number; username: string }, previous?: string[]): Promise<void> => {
    const n = net!;
    const hv: HyperVOptions = {
      runner: n.runner,
      ...(n.imageVirtualSizeBytes === undefined ? {} : { imageVirtualSizeBytes: n.imageVirtualSizeBytes }),
    };
    const { switchName, routerName, uplinkSwitch } = n.names;
    const want: RouterConfig = {
      routerImage: images!.router.path,
      relayPort: n.agentEntryPort(),
      dropAddresses: [...hostAddrs],
      uplinkSwitch,
      vmRoot: n.vmRoot,
    };
    const prev = storedRouter();
    // 旧路由 VM 在上次装时的 VM 根目录里：按那个目录删（P3a 的 removeVm 只删 <vmRoot>\<name> 下的 VM）。
    // 旧记录里没有、或那个目录已经不在了，按现在的目录删
    const removeRoot = prev?.vmRoot !== undefined && existsSync(prev.vmRoot) ? prev.vmRoot : n.vmRoot;
    netState = { state: 'installing' };
    try {
      if (reason === 'startup') {
        const vmState = await getVmState(routerName, hv);
        if (prev !== undefined && sameConfig(prev, want) && vmState !== 'missing') {
          if (vmState === 'stopped') {
            await startVm(routerName, hv);
            logger.info('router_started', {});
          }
          netState = { state: 'ready', dropAddresses: want.dropAddresses };
          return;
        }
      }
      await removeNetwork({ switchName, routerName, vmRoot: removeRoot, keepSwitch: true }, hv);
      await installNetwork(
        { switchName, routerName, uplinkSwitch, routerImage: want.routerImage, vmRoot: n.vmRoot, relayPort: want.relayPort, dropAddresses: want.dropAddresses },
        hv,
      );
      if (!closed) store.settings.setMany({ [INFRA_ROUTER_KEY]: want });
      netState = { state: 'ready', dropAddresses: want.dropAddresses };
      logger.info('network_installed', { reason, relayPort: want.relayPort, dropAddresses: want.dropAddresses });
      if (reason === 'reinstall' && actor !== undefined) {
        n.audit?.admin({ actor, action: 'infra.network_reinstall', target: { type: 'infra', id: 'network', name: null }, outcome: 'ok' });
      }
      if (reason === 'address') {
        n.audit?.admin({
          actor: null,
          action: 'infra.router_rebuilt',
          target: { type: 'infra', id: 'network', name: null },
          detail: { from: previous ?? [], to: want.dropAddresses },
          outcome: 'ok',
        });
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const permission = err instanceof HyperVOpError && err.code === 'permission';
      netState = {
        state: 'failed',
        error,
        at: iso(),
        adminCommand: permission
          ? `powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${ADMIN_SCRIPT.replaceAll('/', '\\')} -SwitchName ${switchName}`
          : null,
      };
      logger.error('network_failed', { reason, op: err instanceof HyperVOpError ? err.op : null, code: err instanceof HyperVOpError ? err.code : null });
      if (reason === 'reinstall' && actor !== undefined) {
        n.audit?.admin({ actor, action: 'infra.network_reinstall', target: { type: 'infra', id: 'network', name: null }, outcome: 'failed' });
      }
      if (!closed) store.alerts.insert({ at: clock.now(), kind: 'network_failed', vmId: null, subAccountId: null, source: null, detail: { error } });
    }
  };

  const startNetwork = (reason: NetReason, actor?: { id: number; username: string }, previous?: string[]): void => {
    if (reason !== 'address') {
      hostAddrs = readAddresses();
      seenAddrs = [...hostAddrs];
    }
    netRunning = prepareNetwork(reason, actor, previous)
      .then(checkFirewall)
      .finally(() => {
        netRunning = undefined;
        scheduleAddressCheck();
      });
  };

  /** 定时比对公网地址（决策 5）。 */
  const scheduleAddressCheck = (): void => {
    if (net === undefined || closed || addrTimer !== undefined) return;
    addrTimer = clock.setTimeout(() => {
      addrTimer = undefined;
      if (closed) return;
      addressCheck();
      scheduleAddressCheck();
    }, ADDRESS_CHECK_MS);
  };
  const addressCheck = (): void => {
    void checkFirewall();
    if (netRunning !== undefined || images === undefined) return;
    const now = readAddresses();
    seenAddrs = now;
    const installed = storedRouter()?.dropAddresses ?? hostAddrs;
    if (sameList(now, installed)) {
      candidate = undefined;
      return;
    }
    // 第一次看到：记下，等下一次；第二次相同才重建（网卡重连时地址会来回变）
    if (candidate === undefined || !sameList(candidate, now)) {
      candidate = now;
      return;
    }
    if (clock.now() - lastRebuildAt < ROUTER_REBUILD_MIN_INTERVAL_MS) return;
    candidate = undefined;
    // 开始重建就记下时刻，不论成败：失败的重建也要隔满间隔再来，免得每两次比对就拆装一次、告警刷屏（审查意见 F6）
    lastRebuildAt = clock.now();
    const previous = [...installed];
    hostAddrs = now;
    logger.warn('host_addresses_changed', { from: previous, to: now });
    startNetwork('address', undefined, previous);
  };

  const run = async (): Promise<void> => {
    state = { state: 'checking' };
    let locked = false;
    let startedAt: string | undefined;
    try {
      const built = await buildImages({
        ...options.build,
        agentPackage,
        cacheDir,
        salt: salt(),
        onProgress: (e) => {
          // 第一个进度事件说明缓存没命中、要构建：这时才拿锁（同步，拿不到就让 buildImages 失败）
          if (!locked) {
            acquireLock();
            locked = true;
            startedAt = iso();
            logger.info('image_build_started', {});
          }
          if (e.phase !== 'done') state = { state: 'building', kind: e.kind, phase: e.phase, startedAt: startedAt! };
        },
      });
      if (built.agent === undefined || built.router === undefined) throw new Error('image build returned no agent or router image');
      images = { agent: info(built.agent), router: info(built.router) };
      state = { state: 'ready', agent: publicInfo(images.agent), router: publicInfo(images.router) };
      logger.info('image_ready', { agent: images.agent.file, router: images.router.file, built: locked });
      if (!closed) store.settings.setMany({ [INFRA_IMAGE_KEY]: images });
      if (net !== undefined && !closed) startNetwork('startup');
    } catch (err) {
      images = undefined;
      fail(err);
    } finally {
      if (locked) releaseLock();
    }
  };

  const startRun = (): void => {
    running = run().finally(() => {
      running = undefined;
    });
  };

  return {
    start() {
      if (running === undefined && state.state === 'checking') startRun();
    },
    image: () => state,
    rebuildImage() {
      if (running !== undefined) return 'busy';
      // 上次成功：重建序号加 1，出一个新的 agent 镜像；上次失败：原样再来一次
      if (state.state === 'ready') store.settings.setMany({ [INFRA_IMAGE_SALT_KEY]: salt() + 1 });
      startRun();
      return 'started';
    },
    readiness(): Readiness {
      if (!hypervAvailable()) return { ok: false, error: 'hyperv_unavailable' };
      if (state.state === 'failed') return { ok: false, error: 'image_failed' };
      if (state.state !== 'ready') return { ok: false, error: 'image_building' };
      if (net !== undefined && netState.state !== 'ready') return { ok: false, error: 'network_not_ready' };
      return { ok: true };
    },
    agentImage: () => (state.state === 'ready' && images !== undefined ? images.agent.path : null),
    network: () => netState,
    hostAddresses: () => [...seenAddrs],
    firewall: () => fw,
    reinstallNetwork(actor) {
      if (net === undefined || images === undefined || netRunning !== undefined || running !== undefined) return 'busy';
      startNetwork('reinstall', actor);
      return 'started';
    },
    async idle() {
      while (running !== undefined) await running;
    },
    async close() {
      // 不等正在跑的构建（真的构建要几十分钟、停不下来）：之后的结果不再写库
      closed = true;
      if (addrTimer !== undefined) clock.clearTimeout(addrTimer);
      addrTimer = undefined;
      // 结束正在跑的防火墙查询（真的查询结束它起的 PowerShell，审查意见 F15）
      fwAbort.abort();
    },
  };
}
