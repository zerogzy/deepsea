// host-infra 场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、P3a 的 buildImages 的接口类型、假的 Hyper-V
// 和 infra/prepare.ts 的接口（类型和常量），不依赖启动准备的实现。
//
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「启动时准备镜像」「没准备好时不能新建 VM」
//       「重新构建镜像」「同一个镜像缓存同一时间只构建一次」；design.md 决策 3。
//
// 管理端在 startTestManager({hyperv: {runner, build, ...}}) 下（给了 runner、没给 infra）走真实的启动准备：后台调
// P3a 的 buildImages，cacheDir 是 <数据目录>\images，build 里的假输入原样交给它。假输入的写法照
// manager/test/scenarios/vm-image/build-p3b.int.test.ts：
// - download：按 url 往 dest 写固定内容；items 是测试自己的 ISO 和 Node 包；
// - hypervDir：临时目录里的假模板；agentPackage：固定的 TarEntry；
// - stageRunner：可控的（HoldStageRunner）。每次调用记一个 HeldStage，测试拿到"第 n 次调用"（第 1 阶段 base、
//   第 2 阶段 agent、第 3 次是 router）的句柄后放行成功或失败；也可以切到"自动成功 / 自动失败"。不用 delay 赛跑。
//   成功时照真执行器先调 spec.onConvert?.()，再往 outputDisk 写占位内容，agent 阶段报告带 stable 通道的清单行。
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { createFakeHyperV, makeTempDir, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, FakeHyperV, TestManager } from '../../../../packages/test-kit/src/index.ts';
import type { ManagerHyperVOptions } from '../../../src/app.ts';
import type { StageResult, StageRunner, StageSpec } from '../../../src/hyperv/image/build.ts';
import type { Downloader } from '../../../src/hyperv/image/download.ts';
import type { DownloadItem } from '../../../src/hyperv/image/inputs.ts';
import type { TarEntry } from '../../../src/hyperv/image/tar.ts';
import { BUILD_LOCK_FILE } from '../../../src/infra/prepare.ts';
import type { ImageState, InfraResponse, NetworkState } from '../../../src/infra/prepare.ts';
import type { FirewallCheck, FirewallState } from '../../../src/infra/firewall-check.ts';
import type { Clock } from '../../../src/clock.ts';
import { ROUTER_FILES } from '../../../src/hyperv/router-config.ts';
import type { NetworkInterfaceInfo } from 'node:os';
import { readIso } from '../vm-provisioning/iso-reader.ts';

/**
 * 用例期限：每个用例起一个测试管理端、登录一次后台（scrypt，负载下几百毫秒），假构建跑一到两遍（下载、算哈希、
 * 打 tar 都在本机临时目录里），有的用例还要重启一次管理端。宿主机忙时集成层默认的 5 秒不够，统一给 20 秒；
 * 单步的等待另有自己的期限。
 */
export const INFRA_TEST_TIMEOUT_MS = 20_000;
/** 等镜像状态变化（假构建一遍、或者停到某个阶段）的期限。 */
export const INFRA_WAIT_MS = 8_000;
/** 等 stageRunner 收到第 n 次调用的期限。 */
export const STAGE_WAIT_MS = 8_000;
/**
 * "没有自己再构建一次"：失败之后没有可等的事件，只能看一段时间里 stageRunner 没有再被调用。
 * 这是唯一的固定观察窗口，只用来断言"没有发生"，不用来等任何事发生。
 */
export const NO_RETRY_OBSERVE_MS = 500;
const POLL_MS = 20;

export const SWITCH = 'deepsea-sw';
/** 路由 VM 名、上行交换机（第 10 组；管理端的默认名字）。 */
export const ROUTER = 'deepsea-router';
export const UPLINK_SWITCH = 'Default Switch';
/** 假镜像的虚拟大小（P3a 的 createVm 要求磁盘不小于它；假镜像不是真的 VHDX）。 */
const IMAGE_VIRTUAL_BYTES = 10 * 1024 ** 3;

export const CLAUDE_VERSION = '2.1.999 (Claude Code)';
const NODE_VERSION = 'v24.24.0';

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- 假的构建输入 ----

const ISO_URL = 'https://example.invalid/ubuntu-host-infra.iso';
const NODE_URL = 'https://example.invalid/node-host-infra.tar.xz';
const ISO_GOOD = Buffer.from('deepsea-test 假的 Ubuntu ISO 内容（host-infra）\n');
const NODE_GOOD = Buffer.from('deepsea-test 假的 Node 二进制包内容（host-infra）\n');
const ITEMS: { ubuntuIso: DownloadItem; node: DownloadItem } = {
  ubuntuIso: { name: 'ubuntu-host-infra.iso', url: ISO_URL, sha256: sha256(ISO_GOOD) },
  node: { name: 'node-host-infra.tar.xz', url: NODE_URL, sha256: sha256(NODE_GOOD) },
};

const AGENT_PACKAGE: TarEntry[] = [
  { path: 'agent/package.json', data: Buffer.from('{"name":"@deepsea/agent"}') },
  { path: 'agent/src/main.ts', data: Buffer.from('host-infra') },
];

const fakeDownload: Downloader = async (url, dest) => {
  const data = url === ISO_URL ? ISO_GOOD : url === NODE_URL ? NODE_GOOD : undefined;
  if (data === undefined) throw new Error(`假下载：没有设定 ${url} 的内容`);
  writeFileSync(dest, data);
};

function makeHypervDir(): string {
  const dir = makeTempDir('hostinfra-hyperv');
  const files: Record<string, string> = {
    'autoinstall/user-data': '#cloud-config\n# deepsea-test autoinstall\n',
    'autoinstall/meta-data': '',
    'provision/agent/provision.sh': '#!/bin/bash\necho deepsea-test agent\n',
    'provision/router/provision.sh': '#!/bin/bash\necho deepsea-test router\n',
    'guest/agent/deepsea-agent.service': '[Unit]\nDescription=deepsea-test\n',
    'guest/router/deepsea-router.sh': '#!/bin/bash\necho deepsea-test router guest\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

// ---- 可控的 stageRunner ----

export interface HeldStage {
  /** 第几次调用（从 1 开始）。 */
  readonly index: number;
  readonly spec: StageSpec;
  /** 放行：成功（写出产物盘、报告完成行）。 */
  succeed(): void;
  /** 放行：失败（报告 failed，不写盘）。 */
  fail(): void;
  /** 已经放行了吗。 */
  readonly released: boolean;
}

export type StageMode = 'hold' | 'succeed' | 'fail';

export interface HoldStageRunner {
  readonly runner: StageRunner;
  /** 收到的每次调用（按先后）。 */
  readonly stages: HeldStage[];
  /** 之后的调用怎么处理：hold（停住等测试放行，默认）、succeed、fail。已经停住的不受影响。 */
  mode: StageMode;
  /** 等第 n 次调用（从 1 开始）到来，返回它的句柄。 */
  stage(n: number, timeoutMs?: number): Promise<HeldStage>;
  /** 把停住的都放行为成功，并把 mode 切到 succeed。 */
  releaseAll(): void;
  /** 收尾：mode 切到 fail，停住的都放行为失败（让后台构建结束）。 */
  shutdown(): void;
}

function successResult(spec: StageSpec): StageResult {
  // 真执行器在把工作盘合成独立的盘（Convert-VHD）之前调 onConvert。
  spec.onConvert?.();
  writeFileSync(spec.outputDisk, Buffer.from(`deepsea-test 占位盘 ${spec.kind} ${spec.vmName}\n`));
  const markers: string[] = [];
  if (spec.kind === 'agent') {
    markers.push(`manifest ${JSON.stringify({ claudeVersion: CLAUDE_VERSION, nodeVersion: NODE_VERSION, autoUpdatesChannel: 'stable' })}`);
  }
  markers.push(spec.doneMarker);
  const prefix = 'DEEPSEA-BUILD ';
  if (spec.doneMarker.startsWith(prefix)) markers.push(spec.doneMarker.slice(prefix.length));
  return { markers };
}

const FAIL_RESULT: StageResult = { markers: ['failed deepsea-test 假的阶段失败', 'DEEPSEA-BUILD failed deepsea-test 假的阶段失败'] };

export function createHoldStageRunner(initial: StageMode = 'hold'): HoldStageRunner {
  const stages: HeldStage[] = [];
  const waiters = new Set<() => void>();
  const pending: Array<{ stage: HeldStage; finish: (ok: boolean) => void }> = [];
  const self: HoldStageRunner = {
    stages,
    mode: initial,
    runner: (spec) =>
      new Promise<StageResult>((resolve, reject) => {
        let released = false;
        const finish = (ok: boolean): void => {
          if (released) return;
          released = true;
          const i = pending.findIndex((p) => p.stage === stage);
          if (i >= 0) pending.splice(i, 1);
          try {
            resolve(ok ? successResult(spec) : FAIL_RESULT);
          } catch (err) {
            reject(err as Error);
          }
        };
        const stage: HeldStage = {
          index: stages.length + 1,
          spec: { ...spec, dvds: [...spec.dvds] },
          succeed: () => finish(true),
          fail: () => finish(false),
          get released() {
            return released;
          },
        };
        stages.push(stage);
        for (const w of [...waiters]) w();
        if (self.mode === 'succeed') finish(true);
        else if (self.mode === 'fail') finish(false);
        else pending.push({ stage, finish });
      }),
    stage(n, timeoutMs = STAGE_WAIT_MS) {
      return new Promise<HeldStage>((resolve, reject) => {
        const check = (): boolean => {
          const s = stages[n - 1];
          if (s === undefined) return false;
          done();
          resolve(s);
          return true;
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error(`stageRunner 在 ${timeoutMs} ms 内没有收到第 ${n} 次调用（现有 ${stages.length} 次：${stages.map((s) => s.spec.kind).join(', ')}）`));
        }, timeoutMs);
        const waiter = (): void => void check();
        const done = (): void => {
          clearTimeout(timer);
          waiters.delete(waiter);
        };
        if (!check()) waiters.add(waiter);
      });
    },
    releaseAll() {
      self.mode = 'succeed';
      for (const p of [...pending]) p.finish(true);
    },
    shutdown() {
      self.mode = 'fail';
      for (const p of [...pending]) p.finish(false);
    },
  };
  return self;
}

// ---- 测试环境 ----

export interface InfraEnv {
  m: TestManager;
  s: AdminClient;
  hv: FakeHyperV;
  stages: HoldStageRunner;
  /** 镜像缓存目录：<数据目录>\images。 */
  cacheDir: string;
  /** 重启管理端（同一个数据目录、同一份 hyperv 选项），重新登录后台，返回新的会话。 */
  restart(): Promise<AdminClient>;
  stop(): Promise<void>;
}

export interface InfraEnvOptions {
  /** stageRunner 一开始的处理方式，默认 hold。 */
  mode?: StageMode;
  /** 给了就作为 hyperv.repoRoot，并且不给 build.agentPackage（测"不在 git 检出里"）。 */
  repoRoot?: string;
  pidAlive?: (pid: number) => boolean;
  /** 一开始 Hyper-V 上就有 Private 交换机 deepsea-sw，默认是。false 时只有上行交换机（"第一次启动"）。 */
  existingSwitch?: boolean;
  /** 交给 startTestManager 的时钟（测公网地址的定时比对）。 */
  clock?: Clock;
  /** 宿主机的网卡列表，默认 privateInterfaces()（只有回环和私有地址，不读本机网卡）。 */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** 防火墙的只读检查，默认回 allowed（不启动 PowerShell）。 */
  firewallCheck?: FirewallCheck;
}

/**
 * 起测试管理端：假的 Hyper-V runner（有上行交换机 Default Switch，默认还建好 deepsea-sw）、假的构建输入、可控的 stageRunner，
 * 不注入 infra。网卡列表和防火墙检查总是注入（默认只有私有地址、已放行），不读本机网卡、不启动 PowerShell。登录一次后台。
 */
export async function startInfraEnv(opts: InfraEnvOptions = {}): Promise<InfraEnv> {
  const hypervDir = makeHypervDir();
  const stages = createHoldStageRunner(opts.mode ?? 'hold');
  const hv = createFakeHyperV();
  hv.addSwitch(UPLINK_SWITCH, 'Internal');
  if (opts.existingSwitch !== false) hv.addSwitch(SWITCH, 'Private');
  const hyperv: ManagerHyperVOptions = {
    networkInterfaces: opts.networkInterfaces ?? (() => privateInterfaces()),
    firewallCheck: opts.firewallCheck ?? (async () => ({ state: 'allowed' })),
    runner: hv.runner,
    build: {
      stageRunner: stages.runner,
      download: fakeDownload,
      items: ITEMS,
      hypervDir,
      ...(opts.repoRoot === undefined ? { agentPackage: async () => AGENT_PACKAGE } : {}),
    },
    ...(opts.repoRoot !== undefined ? { repoRoot: opts.repoRoot } : {}),
    ...(opts.pidAlive !== undefined ? { pidAlive: opts.pidAlive } : {}),
    imageVirtualSizeBytes: () => IMAGE_VIRTUAL_BYTES,
  };
  const cleanupHypervDir = (): void => {
    makeWritable(hypervDir);
    try {
      // 测试自己的临时目录；删不掉留给全局清理
      rmSync(hypervDir, { recursive: true, force: true });
    } catch {
      // 忽略
    }
  };
  let m: TestManager;
  try {
    m = await startTestManager({ hyperv, ...(opts.clock !== undefined ? { clock: opts.clock } : {}) });
  } catch (err) {
    stages.shutdown();
    cleanupHypervDir();
    throw err;
  }
  const cacheDir = path.join(m.dir, 'images');
  let s: AdminClient;
  try {
    s = await m.adminSession();
  } catch (err) {
    stages.shutdown();
    await m.stop();
    cleanupHypervDir();
    throw err;
  }
  return {
    m,
    s,
    hv,
    stages,
    cacheDir,
    async restart() {
      await m.restart();
      return m.adminSession();
    },
    async stop() {
      // 停住的阶段放行为失败，让后台构建结束，管理端才关得掉
      stages.shutdown();
      makeWritable(cacheDir);
      try {
        await m.stop();
      } finally {
        cleanupHypervDir();
      }
    },
  };
}

// ---- 读状态 ----

/** GET /admin/api/infra，断言 200，返回镜像的状态。 */
export async function imageState(s: AdminClient): Promise<ImageState> {
  const res = await s.get('/admin/api/infra');
  expect(res.status, `GET /admin/api/infra（error=${String(res.body?.error)}）`).toBe(200);
  expect(res.body?.image, 'GET /admin/api/infra 应带 image').toBeDefined();
  return res.body.image as ImageState;
}

/** 轮询 GET infra，直到镜像状态满足 pred，返回那时的状态；超时报错（带最后一次的状态）。 */
export async function waitImage(s: AdminClient, pred: (st: ImageState) => boolean, what: string, timeoutMs = INFRA_WAIT_MS): Promise<ImageState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await imageState(s);
    if (pred(st)) return st;
    if (Date.now() > deadline) throw new Error(`镜像状态在 ${timeoutMs} ms 内没有变为 ${what}：${JSON.stringify(st)}`);
    await sleep(POLL_MS);
  }
}

export type ReadyImage = Extract<ImageState, { state: 'ready' }>;
export type FailedImage = Extract<ImageState, { state: 'failed' }>;
export type BuildingImage = Extract<ImageState, { state: 'building' }>;

export async function waitReady(s: AdminClient, timeoutMs = INFRA_WAIT_MS): Promise<ReadyImage> {
  return (await waitImage(s, (st) => st.state === 'ready', 'ready', timeoutMs)) as ReadyImage;
}

export async function waitFailed(s: AdminClient, timeoutMs = INFRA_WAIT_MS): Promise<FailedImage> {
  return (await waitImage(s, (st) => st.state === 'failed', 'failed', timeoutMs)) as FailedImage;
}

// ---- 网络、公网地址、防火墙（第 10 组） ----
//
// 依据：spec.md「启动时准备网络」「宿主机的公网地址进丢弃名单」「防火墙只检查不修改」「基础设施的状态只给管理员看」；
//       design.md 决策 3、5。GET /admin/api/infra 是 { image, network, hostAddresses, firewall }（InfraResponse）。

/** GET /admin/api/infra，断言 200 并且带 network、hostAddresses、firewall 三项，返回整个响应体。 */
export async function infraState(s: AdminClient): Promise<InfraResponse> {
  const res = await s.get('/admin/api/infra');
  expect(res.status, `GET /admin/api/infra（error=${String(res.body?.error)}）`).toBe(200);
  const body = res.body as Partial<InfraResponse> | undefined;
  expect(body?.network, `GET /admin/api/infra 应带 network：${JSON.stringify(body)}`).toBeDefined();
  expect(Array.isArray(body?.hostAddresses), `GET /admin/api/infra 应带 hostAddresses 数组：${JSON.stringify(body)}`).toBe(true);
  expect(body?.firewall, `GET /admin/api/infra 应带 firewall：${JSON.stringify(body)}`).toBeDefined();
  return body as InfraResponse;
}

/** 轮询 GET infra，直到整个状态满足 pred；超时报错（带最后一次的状态）。 */
export async function waitInfra(s: AdminClient, pred: (st: InfraResponse) => boolean, what: string, timeoutMs = INFRA_WAIT_MS): Promise<InfraResponse> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await infraState(s);
    if (pred(st)) return st;
    if (Date.now() > deadline) throw new Error(`基础设施状态在 ${timeoutMs} ms 内没有变为 ${what}：${JSON.stringify({ network: st.network, hostAddresses: st.hostAddresses, firewall: st.firewall, image: st.image.state })}`);
    await sleep(POLL_MS);
  }
}

export async function waitNetwork(s: AdminClient, pred: (st: NetworkState) => boolean, what: string, timeoutMs = INFRA_WAIT_MS): Promise<NetworkState> {
  return (await waitInfra(s, (st) => pred(st.network), `network ${what}`, timeoutMs)).network;
}

export type ReadyNetwork = Extract<NetworkState, { state: 'ready' }>;
export type FailedNetwork = Extract<NetworkState, { state: 'failed' }>;

export async function waitNetworkReady(s: AdminClient, timeoutMs = INFRA_WAIT_MS): Promise<ReadyNetwork> {
  return (await waitNetwork(s, (st) => st.state === 'ready', 'ready', timeoutMs)) as ReadyNetwork;
}

export async function waitNetworkFailed(s: AdminClient, timeoutMs = INFRA_WAIT_MS): Promise<FailedNetwork> {
  return (await waitNetwork(s, (st) => st.state === 'failed', 'failed', timeoutMs)) as FailedNetwork;
}

export async function waitFirewall(s: AdminClient, pred: (st: FirewallState) => boolean, what: string, timeoutMs = INFRA_WAIT_MS): Promise<FirewallState> {
  return (await waitInfra(s, (st) => pred(st.firewall), `firewall ${what}`, timeoutMs)).firewall;
}

/** 等 p 完成，超过 timeoutMs 就报错（带 what）。用于等假 Hyper-V 的 hold 被走到。 */
export async function within<T>(p: Promise<T>, what: string, timeoutMs = INFRA_WAIT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${timeoutMs} ms 内没有等到：${what}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function reinstallNetwork(s: AdminClient): Promise<AdminHttpResponse> {
  return s.post('/admin/api/infra/network/reinstall', {});
}

/** 从 from 起（hv.calls 的下标）某个操作的调用。 */
export function callsSince(hv: FakeHyperV, from: number, op: FakeHyperV['calls'][number]['op']): FakeHyperV['calls'] {
  return hv.calls.slice(from).filter((c) => c.op === op);
}

/** 路由 VM seed 里能看到的配置：中转端口（relay.env 的 RELAY_PORT）和 nft 集合 host_public 里的地址。 */
export interface RouterSeedView {
  seedPath: string;
  relayPort: number;
  hostPublic: string[];
  nftRuleset: string;
}

/**
 * 读现在这台路由 VM 的 seed（假 Hyper-V 里 deepsea-router 的 DVD），解出 relay.env 和 nft 规则集。
 * seed 的格式是 P3a 的 routerSeed（user-data 第一行 #cloud-config，第二行是 JSON 的 write_files）。
 */
export function readRouterSeed(hv: FakeHyperV): RouterSeedView {
  const router = hv.vm(ROUTER);
  expect(router, `假 Hyper-V 里应有路由 VM ${ROUTER}`).toBeDefined();
  const seedPath = router!.dvds[0];
  expect(typeof seedPath === 'string' && seedPath.length > 0, `${ROUTER} 的 DVD 里应有 seed`).toBe(true);
  const iso = readIso(readFileSync(seedPath!));
  const ud = iso.files.find((f) => f.name === 'user-data');
  expect(ud, 'seed 里应有 user-data').toBeDefined();
  const text = ud!.data.toString('utf8');
  const parsed = JSON.parse(text.slice(text.indexOf('\n') + 1)) as { write_files: { path: string; content: string }[] };
  const file = (p: string): string => {
    const f = parsed.write_files.find((x) => x.path === p);
    expect(f, `seed 应写 ${p}`).toBeDefined();
    return f!.content;
  };
  const relayEnv = file(ROUTER_FILES.relayEnv);
  const m = /^RELAY_PORT=(\d+)$/m.exec(relayEnv);
  expect(m, `relay.env 里应有 RELAY_PORT：${relayEnv}`).not.toBeNull();
  const nft = file(ROUTER_FILES.nftRuleset);
  const block = /set host_public \{([\s\S]*?)\n {2}\}/.exec(nft);
  expect(block, 'nft 规则集里应有集合 host_public').not.toBeNull();
  const elements = /elements = \{([^}]*)\}/.exec(block![1]!);
  const hostPublic =
    elements === null
      ? []
      : elements[1]!
          .split(',')
          .map((x) => x.trim())
          .filter((x) => x !== '');
  return { seedPath: seedPath!, relayPort: Number(m![1]), hostPublic, nftRuleset: nft };
}

/** 一张网卡上的一个 IPv4 地址（os.networkInterfaces() 的形状）。 */
export function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:15:5d:00:00:01', internal, cidr: `${address}/24` };
}

/** 只有回环和私有地址的网卡列表（startInfraEnv 的默认值）。 */
export function privateInterfaces(): NodeJS.Dict<NetworkInterfaceInfo[]> {
  return { 'Loopback Pseudo-Interface 1': [ipv4('127.0.0.1', true)], Ethernet: [ipv4('192.168.1.10')] };
}

/** 回环、私有地址加一张有公网地址的网卡。 */
export function interfacesWithPublic(address: string): NodeJS.Dict<NetworkInterfaceInfo[]> {
  return { ...privateInterfaces(), 'Ethernet 2': [ipv4(address)] };
}

/** 断言是 ISO 8601 时间，并且落在 [from - 1 秒, 现在 + 1 秒] 里。 */
export function expectIsoBetween(v: unknown, from: number, label: string): void {
  expect(typeof v, `${label} 应是字符串`).toBe('string');
  const t = Date.parse(v as string);
  expect(Number.isNaN(t), `${label}=${String(v)} 应是能解析的时间`).toBe(false);
  expect(new Date(t).toISOString(), `${label} 应是 ISO 8601（toISOString 的格式）`).toBe(v);
  expect(t, `${label} 不早于测试开始`).toBeGreaterThanOrEqual(from - 1000);
  expect(t, `${label} 不晚于现在`).toBeLessThanOrEqual(Date.now() + 1000);
}

/** 缓存目录顶层的 agent 镜像文件名（agent-<哈希>.vhdx）。 */
export function agentImageFiles(cacheDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(cacheDir);
  } catch {
    return [];
  }
  return names.filter((n) => /^agent-[0-9a-f]+\.vhdx$/.test(n)).sort();
}

export function fileSha(file: string): string {
  return sha256(readFileSync(file));
}

export function lockPath(cacheDir: string): string {
  return path.join(cacheDir, BUILD_LOCK_FILE);
}

// ---- 后台 API ----

/** POST /admin/api/vms（2 个 CPU、4096 MiB、64 GiB），不检查状态码。 */
export function postVm(s: AdminClient, name: string): Promise<AdminHttpResponse> {
  return s.post('/admin/api/vms', { name, cpuCount: 2, memoryMiB: 4096, diskGiB: 64 });
}

export async function listVms(s: AdminClient): Promise<any[]> {
  const res = await s.get('/admin/api/vms');
  expect(res.status, `GET /admin/api/vms（error=${String(res.body?.error)}）`).toBe(200);
  return res.body.vms as any[];
}

export function rebuild(s: AdminClient): Promise<AdminHttpResponse> {
  return s.post('/admin/api/infra/image/rebuild', {});
}

/** 告警列表（新的在前）。 */
export async function alerts(s: AdminClient): Promise<any[]> {
  const res = await s.get('/admin/api/alerts');
  expect(res.status, `GET /admin/api/alerts（error=${String(res.body?.error)}）`).toBe(200);
  return res.body.alerts as any[];
}

/** 等 hv.calls 里出现条件成立的调用。 */
export async function waitHvCall(hv: FakeHyperV, pred: (c: FakeHyperV['calls'][number]) => boolean, what: string, timeoutMs = INFRA_WAIT_MS): Promise<FakeHyperV['calls'][number]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = hv.calls.find(pred);
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`${timeoutMs} ms 内 Hyper-V 没收到 ${what}`);
    await sleep(POLL_MS);
  }
}

// ---- 文件 ----

function listFiles(dir: string): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const full = path.join(dir, name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...listFiles(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
}

/** 产物建好后是只读的：删临时目录前改回可写。 */
export function makeWritable(dir: string): void {
  for (const f of listFiles(dir)) {
    try {
      chmodSync(f, 0o644);
    } catch {
      // 已经不在了，跳过。
    }
  }
}
