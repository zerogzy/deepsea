// Hyper-V 端到端测试三个文件共用的准备和收尾（不是测试文件）。依据：p3a-vm-infra tasks.md 10.1、design.md 决策 10。
//
// 每个端到端文件的 beforeAll 调 setupHyperVE2e，依次：
//   1. assertPreflight()：宿主机前提（只读），不通过就失败，信息原样抛出；
//   2. acquireHyperVLock()：宿主机级的锁，最多等 30 分钟；
//   3. cleanupStaleResources：删掉运行编号已经没有活进程的 `deepsea-test-` 资源；
//   4. buildImages：缓存在 `<仓库根>/.dev/vm-images`，构建 VM 叫 `deepsea-test-<运行编号>-build-<阶段>`；
//   5. startVmGateway，再 installNetwork（中转端口是网关的端口，交换机和路由 VM 的名字由 resourceName 生成，
//      VM 根目录是 makeTempDir('hyperv')）。
// 建 VM 由各文件调 createVmsAndWaitOnline。beforeAll 的主体整个放进 runHyperVE2eSetup，登记成进行中的准备。
// afterAll 调 teardownHyperVE2e：先设取消标志、等进行中的准备结束（最多 SETUP_DRAIN_MS；beforeAll 超时后 afterAll
// 会和还在跑的准备并发），再关网关、teardownRun、removeNetwork、释放锁；每一步都尝试，前一步失败不跳过后一步，
// 最后把所有错误一起抛出。还没拿到锁（前提检查没过、锁超时）时不碰任何 Hyper-V 资源。
// 准备的每一步之间查取消标志，设了就抛错停下；等上线这种长等待在取消时立刻结束。镜像构建和等锁中途打断不了，
// 等不到它们结束时照常收尾，记一条错误。
//
// 共用交换机：tasks.md「会停下来找用户的情况」——建 Private 交换机没有权限时，由用户以管理员身份建 `deepsea-test-shared-sw`，
// 之后端到端测试改用它（docs/hyperv.md「网络安装」）。所以这里先查它在不在：在、并且是 Private 的，就用它，收尾时留下；
// 不在就用本次运行的 `deepsea-test-<运行编号>-sw`。
//
// token：只用测试网关生成的假 token，只交给 createVm，不写进任何输出和断言信息。
// 两个耗时（tasks.md 10.1）以 `[p3a-timing]` 开头的一行 JSON 输出。
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { ExecResult } from '../../../packages/protocol/src/index.ts';
import { getRunId, makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { buildImages } from '../../src/hyperv/image/build.ts';
import type { BuiltImage } from '../../src/hyperv/image/build.ts';
import { REPO_ROOT } from '../../src/hyperv/image/inputs.ts';
import { createVm, installNetwork, removeNetwork, runnerOf } from '../../src/hyperv/vms.ts';
import type { CreatedVm, InstalledNetwork, OpRunner } from '../../src/hyperv/vms.ts';
import { assertPreflight } from '../hyperv/preflight.ts';
import type { PreflightFacts } from '../hyperv/preflight.ts';
import { acquireHyperVLock, cleanupStaleResources, resourceName, SHARED_SWITCH, teardownRun } from '../hyperv/resources.ts';
import type { HyperVLock } from '../hyperv/resources.ts';
import { startVmGateway } from '../hyperv/vm-gateway.ts';
import type { VmGateway } from '../hyperv/vm-gateway.ts';

// ---- 期限（design.md 决策 10「期限」；e2e 层没有统一超时，每个用例和钩子都显式写） ----

/** 等宿主机锁：resources.ts 的默认值。 */
export const LOCK_WAIT_MS = 30 * 60_000;
/** 镜像构建：首次 60 分钟，命中缓存几秒。 */
export const IMAGE_BUILD_MS = 60 * 60_000;
/** 网络安装：getSwitch、createSwitch、createRouterVm 各一次 runner 调用（createRouterVm 的期限 5 分钟）。 */
export const NETWORK_INSTALL_MS = 8 * 60_000;
/** createVm 一次 runner 调用的期限（vms.ts OP_TIMEOUTS_MS.createVm）。 */
export const CREATE_VM_OP_MS = 5 * 60_000;
/** 建 VM（开机）到中转端上线。 */
export const VM_ONLINE_MS = 10 * 60_000;
/** 隔离探测：每次 5 秒。 */
export const PROBE_SEC = 5;
/** 一次探测的 exec 期限：探测本身 5 秒，加上 bash 启动和往返。 */
export const PROBE_EXEC_MS = 20_000;
/** 普通的一条 exec 命令。 */
export const EXEC_MS = 30_000;
/** 前提检查、清理残留、启动网关等零碎步骤。 */
const MISC_SETUP_MS = 10 * 60_000;

/** beforeAll 的期限：等锁 + 首次构建 + 网络安装 + 每台 VM（建 + 上线），加零碎步骤的余量。 */
export function setupTimeoutMs(vmCount: number): number {
  return LOCK_WAIT_MS + IMAGE_BUILD_MS + NETWORK_INSTALL_MS + vmCount * (CREATE_VM_OP_MS + VM_ONLINE_MS) + MISC_SETUP_MS;
}

/** 收尾时等还在跑的准备停下的期限（beforeAll 超时后 afterAll 会和它并发）。 */
export const SETUP_DRAIN_MS = 5 * 60_000;

/** afterAll 的期限：等准备停下，关网关，每台 VM 一次 removeVm（5 分钟），删路由 VM 和交换机，加余量。 */
export function teardownTimeoutMs(vmCount: number): number {
  return SETUP_DRAIN_MS + (vmCount + 2) * 5 * 60_000 + 5 * 60_000;
}

// ---- 准备和收尾 ----

export interface HyperVE2eEnv {
  run: OpRunner;
  facts: PreflightFacts;
  gateway: VmGateway;
  vmRoot: string;
  agentImage: BuiltImage;
  routerImage: BuiltImage;
  network: InstalledNetwork;
  /** 用的是用户建的共用交换机（收尾时不删）。 */
  sharedSwitch: boolean;
  /** installNetwork 返回的时刻（路由 VM 已经 Start-VM）。 */
  routerStartedAt: number;
}

/** 准备过程中逐步填上；收尾按填了哪些来做。用 newHyperVE2eState() 建。 */
export interface HyperVE2eState {
  /** 收尾开始时设上；准备的每一步之间查它，设了就抛错停下。 */
  readonly cancel: AbortController;
  /** 进行中的准备（runHyperVE2eSetup 登记），收尾先等它结束。 */
  setup?: Promise<void>;
  lock?: HyperVLock;
  gateway?: VmGateway;
  network?: { switchName: string; routerName: string; vmRoot: string; keepSwitch: boolean };
  env?: HyperVE2eEnv;
}

export function newHyperVE2eState(): HyperVE2eState {
  return { cancel: new AbortController() };
}

/** 收尾已经开始时抛错，让准备停在这一步。 */
export function checkNotCancelled(state: HyperVE2eState): void {
  if (state.cancel.signal.aborted) throw new Error('hyper-v e2e setup cancelled: teardown has started');
}

/** 等 p，但收尾开始时立刻以错误结束（p 自己的结果之后被忽略）。用在要等很久的步骤上（等上线）。 */
export function unlessCancelled<T>(state: HyperVE2eState, p: Promise<T>): Promise<T> {
  checkNotCancelled(state);
  const signal = state.cancel.signal;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('hyper-v e2e setup cancelled: teardown has started'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** beforeAll 的主体都放进这里跑：登记成进行中的准备，收尾会先等它结束。 */
export function runHyperVE2eSetup<T>(state: HyperVE2eState, fn: () => Promise<T>): Promise<T> {
  const p = fn();
  state.setup = p.then(
    () => undefined,
    () => undefined,
  );
  return p;
}

export function e2eLog(line: string): void {
  console.log(`[p3a-e2e] ${line}`);
}

/** 输出一个耗时（tasks.md 10.1）。 */
export function logTiming(what: string, ms: number, extra: Record<string, unknown> = {}): void {
  console.log(`[p3a-timing] ${JSON.stringify({ what, ms, ...extra })}`);
}

export async function setupHyperVE2e(state: HyperVE2eState, vms: readonly string[]): Promise<HyperVE2eEnv> {
  const facts = assertPreflight();
  checkNotCancelled(state);
  const lock = await acquireHyperVLock({ timeoutMs: LOCK_WAIT_MS });
  // 等锁期间收尾可能已经做完（那时它看不到锁）：这里拿到了也要放掉
  if (state.cancel.signal.aborted) {
    lock.release();
    checkNotCancelled(state);
  }
  state.lock = lock;
  const run = runnerOf({});
  const stale = await cleanupStaleResources(run, e2eLog);
  if (stale.length > 0) e2eLog(`removed ${stale.length} stale resources`);
  checkNotCancelled(state);

  const cacheDir = path.join(REPO_ROOT, '.dev', 'vm-images');
  mkdirSync(cacheDir, { recursive: true });
  const buildStarted = Date.now();
  const images = await buildImages({ cacheDir, buildVmName: (kind) => resourceName(`build-${kind}`), log: e2eLog });
  const agentImage = images.agent;
  const routerImage = images.router;
  if (agentImage === undefined || routerImage === undefined) throw new Error('buildImages did not return both the agent and the router image');
  logTiming('build-images', Date.now() - buildStarted, { agentCached: agentImage.cached, routerCached: routerImage.cached });
  checkNotCancelled(state);

  const gateway = await startVmGateway({ vms });
  if (state.cancel.signal.aborted) {
    // 收尾可能已经关过网关（那时还没有这个）：自己关掉
    await gateway.close();
    checkNotCancelled(state);
  }
  state.gateway = gateway;

  const shared = (await run('getSwitch', { switchName: SHARED_SWITCH })) as { switchType?: unknown } | null;
  const sharedSwitch = shared !== null && shared !== undefined && shared.switchType === 'Private';
  const switchName = sharedSwitch ? SHARED_SWITCH : resourceName('sw');
  const routerName = resourceName('router');
  const vmRoot = makeTempDir('hyperv');
  if (sharedSwitch) e2eLog(`using the shared switch ${SHARED_SWITCH}`);
  checkNotCancelled(state);
  // 先登记，installNetwork 中途失败（例如超时）时收尾也会去删
  state.network = { switchName, routerName, vmRoot, keepSwitch: sharedSwitch };
  const network = await installNetwork({ switchName, routerName, routerImage: routerImage.path, vmRoot, relayPort: gateway.port }, { log: e2eLog });
  const routerStartedAt = Date.now();
  checkNotCancelled(state);

  state.env = { run, facts, gateway, vmRoot, agentImage, routerImage, network, sharedSwitch, routerStartedAt };
  return state.env;
}

export async function teardownHyperVE2e(state: HyperVE2eState): Promise<void> {
  const errors: unknown[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown> | unknown): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      e2eLog(`teardown step ${what} failed: ${(err as Error).message}`);
      errors.push(err);
    }
  };
  // 先让还在跑的准备停下（beforeAll 超时后 afterAll 和它并发），等它结束再删资源、放锁
  state.cancel.abort();
  if (state.setup !== undefined) {
    const setup = state.setup;
    let timer: NodeJS.Timeout | undefined;
    const finished = await Promise.race([
      setup.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), SETUP_DRAIN_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!finished) {
      // 还在跑的多半是镜像构建或等锁，这两步不能中途打断；照常收尾，它之后在下一个检查点停下
      const err = new Error(`hyper-v e2e setup still running ${SETUP_DRAIN_MS} ms after teardown started`);
      e2eLog(err.message);
      errors.push(err);
    }
  }
  if (state.gateway !== undefined) {
    const gw = state.gateway;
    await attempt('close gateway', () => gw.close());
  }
  if (state.lock !== undefined) {
    const lock = state.lock;
    const run = runnerOf({});
    await attempt('teardownRun', () => teardownRun(run, getRunId(), e2eLog));
    if (state.network !== undefined) {
      const n = state.network;
      await attempt('removeNetwork', () => removeNetwork({ switchName: n.switchName, routerName: n.routerName, vmRoot: n.vmRoot, keepSwitch: n.keepSwitch }));
    }
    await attempt('release lock', () => lock.release());
  }
  if (errors.length > 0) throw new AggregateError(errors, `hyper-v e2e teardown: ${errors.length} step(s) failed`);
}

// ---- 建 VM ----

export interface TestVmSpec {
  name: string;
  vlan: number;
  cpus: number;
  memoryMiB: number;
  diskGiB: number;
}

export interface TestVm extends CreatedVm {
  /** createVm 返回的时刻（VM 已经开机）。 */
  startedAt: number;
  /** 网关记下它上线的时刻。 */
  onlineAt: number;
}

/** 依次建 VM（token 用网关给的假 token），再一起等上线（每台 10 分钟），输出"测试 VM 从开机到中转端上线"的耗时。 */
export async function createVmsAndWaitOnline(state: HyperVE2eState, env: HyperVE2eEnv, specs: readonly TestVmSpec[]): Promise<TestVm[]> {
  const created: { vm: CreatedVm; startedAt: number }[] = [];
  for (const s of specs) {
    checkNotCancelled(state);
    const vm = await createVm(
      {
        name: s.name,
        cpus: s.cpus,
        memoryMiB: s.memoryMiB,
        diskGiB: s.diskGiB,
        vlan: s.vlan,
        managerUrl: env.gateway.managerUrl,
        caPem: env.gateway.caPem,
        token: env.gateway.agentToken(s.name),
        switchName: env.network.switchName,
        baseImage: env.agentImage.path,
        vmRoot: env.vmRoot,
      },
      { log: e2eLog },
    );
    created.push({ vm, startedAt: Date.now() });
  }
  return Promise.all(
    created.map(async ({ vm, startedAt }) => {
      const onlineAt = await unlessCancelled(state, env.gateway.waitOnline(vm.name, VM_ONLINE_MS, startedAt));
      logTiming('test-vm-boot-to-agent-online', onlineAt - startedAt, { vm: vm.name });
      return { ...vm, startedAt, onlineAt };
    }),
  );
}

/**
 * "路由 VM 从开机到中转端口可用"：路由 VM 没有 exec 入口，只能从经它连上来的第一台中转端看出来。
 * 记的是 installNetwork 返回（路由 VM 已开机）到第一台中转端上线的时间，是上限：里面也含了测试 VM 自己的开机时间。
 */
export function logRouterTiming(env: HyperVE2eEnv, vms: readonly TestVm[]): void {
  const first = Math.min(...vms.map((v) => v.onlineAt));
  logTiming('router-boot-to-relay-usable-upper-bound', first - env.routerStartedAt, { router: env.network.routerName });
}

// ---- exec 和探测 ----

/** 经网关在 VM 里执行一条命令（deepsea 用户的 bash -lc）。 */
export function vmExec(env: HyperVE2eEnv, vm: string, command: string, options: { stdin?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
  return env.gateway.exec(vm, command, { timeoutMs: EXEC_MS, ...options });
}

/** 断言命令以 0 退出；失败信息带上命令和它的输出（这些命令都不输出凭据）。 */
export function expectExit0(r: ExecResult, what: string): void {
  expect(r.exitCode, `${what} exited ${String(r.exitCode)} (signal ${String(r.signal)}, timedOut ${String(r.timedOut)})\nstdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(0);
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** 探测命令（design.md 决策 10「隔离探测的写法」）。地址只接受 IPv4 或主机名，端口只接受整数，不拼进别的东西。 */
export function probeCommand(address: string, port: number): string {
  if (!IPV4.test(address) && !HOST.test(address)) throw new Error(`bad probe address ${address}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad probe port ${port}`);
  return `timeout ${PROBE_SEC} bash -c 'exec 3<>/dev/tcp/${address}/${port}'`;
}

/** `timeout` 到期时的退出码：连接没有回应（路由 VM 丢弃、不回 RST 也不回 ICMP）。 */
export const PROBE_TIMED_OUT = 124;

/** 在 VM 里探测一次，返回 exec 的结果。 */
export function probe(env: HyperVE2eEnv, vm: string, address: string, port: number): Promise<ExecResult> {
  return vmExec(env, vm, probeCommand(address, port), { timeoutMs: PROBE_EXEC_MS });
}

/** 断言能连上（"能连上"的对照）。 */
export async function expectReachable(env: HyperVE2eEnv, vm: string, address: string, port: number): Promise<void> {
  const r = await probe(env, vm, address, port);
  expect(r.exitCode, `${vm} -> ${address}:${port} should connect; exit ${String(r.exitCode)}, stderr: ${r.stderr}`).toBe(0);
}

/**
 * 断言连不上。规格的要求是"连不上"（退出码不为 0）；requirement 另写了"它不回应，所以 VM 这边的连接以超时失败"，
 * 所以也断言是超时（124），不是被拒绝。
 */
export async function expectUnreachable(env: HyperVE2eEnv, vm: string, address: string, port: number): Promise<void> {
  const r = await probe(env, vm, address, port);
  const what = `${vm} -> ${address}:${port}`;
  expect(r.exitCode, `${what} should not connect; stderr: ${r.stderr}`).not.toBe(0);
  expect(r.exitCode, `${what} should fail by timing out (no answer), got exit ${String(r.exitCode)}; stderr: ${r.stderr}`).toBe(PROBE_TIMED_OUT);
}

// ---- 读回 Hyper-V 设置（runner 的 inspectVm、getVhd；结果形状见 manager/hyperv/DeepSeaHyperV.psm1 Get-DeepSeaVmInfo） ----

export interface VmAdapterInfo {
  name: string;
  switchName: string;
  macAddress: string;
  dhcpGuard: string;
  routerGuard: string;
  macAddressSpoofing: string;
  vlanMode: string;
  accessVlanId: number;
  nativeVlanId: number;
  allowedVlanIdList: string;
}

export interface VmInfo {
  name: string;
  state: string;
  generation: number;
  path: string;
  processorCount: number;
  dynamicMemory: boolean;
  memoryStartupMiB: number;
  checkpointType: string;
  automaticStartAction: string;
  secureBoot: string;
  secureBootTemplate: string;
  adapters: VmAdapterInfo[];
  disks: { path: string; parentPath: string; size: number }[];
  dvds: string[];
}

/** PowerShell 把只有一个元素的数组转成 JSON 时可能变成单个对象，这里统一成数组。 */
function asArray<T>(v: unknown): T[] {
  if (v === null || v === undefined) return [];
  return (Array.isArray(v) ? v : [v]) as T[];
}

export async function inspectVm(env: HyperVE2eEnv, name: string): Promise<VmInfo> {
  const raw = (await env.run('inspectVm', { name })) as Record<string, unknown>;
  return {
    ...(raw as unknown as VmInfo),
    adapters: asArray<VmAdapterInfo>(raw.adapters),
    disks: asArray<VmInfo['disks'][number]>(raw.disks),
    dvds: asArray<string>(raw.dvds),
  };
}

/** Windows 路径比较：规范化后不分大小写。 */
export function samePath(a: string, b: string): boolean {
  return path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();
}
