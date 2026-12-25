// 端到端测试：vm-provisioning（真实 Hyper-V）。
// 依据：openspec/changes/p3a-vm-infra/specs/vm-provisioning/spec.md
//       「建出的 VM 的设置」（VM 的设置、磁盘扩到要的大小、同名的 VM 已存在）、
//       「seed 的格式」（cloud-init 认得它）、「seed 的内容」（VM 里的文件）、
//       「弹出 seed」（弹出后文件没了、重复弹出、弹出后重启照常连回）、
//       「开机、关机、重启和查状态」（关机再开机、查一台不存在的 VM）、
//       「删除 VM」（删除后什么都不剩、删除不存在的 VM）；
//       tasks.md 10.1；design.md 决策 3（目录、状态归类、关机）、决策 5（seed）、决策 10。
//       openspec/changes/p3b-vm-access/specs/vm-provisioning/spec.md「接交换机之前确认它是 Private」（交换机不是 Private）；
//       p3b-vm-access design.md 决策 14 的 R4-S-1；
//       p3b-vm-access specs/vm-provisioning/spec.md「VM 里的 DNS 查询带 EDNS0」（第一次开机之后、弹出 seed 并重启之后），
//       design.md 决策 10（`options edns0`），tasks.md 4.1。
//
// 一台 VM：CPU 2、内存 2048 MiB、磁盘 40 GiB、VLAN 100（规格"VM 的设置""磁盘扩到要的大小"给的值）。
// 用例按顺序跑、共用这台 VM：先读设置和 VM 里的文件，再试同名重建，然后弹出 seed、重启、关机再开机，最后删除。
// 读回 Hyper-V 设置用 runner 的 inspectVm（形状见 DeepSeaHyperV.psm1 Get-DeepSeaVmInfo）。
// 准备和收尾见 ../hyperv-e2e.ts。只在 DEEPSEA_E2E=1 时收集。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HyperVOpError } from '../../../src/hyperv/errors.ts';
import { defaultPowerShellPath } from '../../../src/hyperv/powershell.ts';
import { vlanAddresses } from '../../../src/hyperv/vlan.ts';
import { createVm, ejectSeed, getVmState, removeVm, restartVm, startVm, stopVm } from '../../../src/hyperv/vms.ts';
import { resourceName } from '../../hyperv/resources.ts';
import {
  CREATE_VM_OP_MS,
  createVmsAndWaitOnline,
  e2eLog,
  EXEC_MS,
  expectExit0,
  inspectVm,
  logRouterTiming,
  newHyperVE2eState,
  runHyperVE2eSetup,
  samePath,
  setupHyperVE2e,
  setupTimeoutMs,
  teardownHyperVE2e,
  teardownTimeoutMs,
  VM_ONLINE_MS,
  vmExec,
} from '../hyperv-e2e.ts';
import type { HyperVE2eEnv, HyperVE2eState, TestVm } from '../hyperv-e2e.ts';

const VM = resourceName('prov');
/** 从没建过的名字。 */
const MISSING = resourceName('none');
/** 「交换机不是 Private」：测试自己建的 Internal 交换机，和想接到它上面的 VM（不该建出来）。 */
const INTERNAL_SW = resourceName('intsw');
const ON_INTERNAL = resourceName('onintsw');
const VLAN = 100;
const CPUS = 2;
const MEMORY_MIB = 2048;
const DISK_GIB = 40;
/** 关机：正常关机期限 60 秒（DEFAULT_GRACE_SEC）加上 runner 的期限。 */
const STOP_MS = 60_000 + 2 * 60_000;
/** 重启下线：VM 正常关机时中转端被 systemd 停掉，连接断开。 */
const GOING_OFFLINE_MS = STOP_MS;
/** runner 的一次普通调用（DEFAULT_OP_TIMEOUT_MS）。 */
const OP_MS = 2 * 60_000;

const state: HyperVE2eState = newHyperVE2eState();
let env: HyperVE2eEnv;
let vm: TestVm;
let imageMtimeMs: number;

beforeAll(async () => {
  await runHyperVE2eSetup(state, async () => {
    env = await setupHyperVE2e(state, [VM]);
    // 建 VM 之前记下黄金镜像的修改时间（"删除后什么都不剩"：黄金镜像不变）
    imageMtimeMs = statSync(env.agentImage.path).mtimeMs;
    vm = (await createVmsAndWaitOnline(state, env, [{ name: VM, vlan: VLAN, cpus: CPUS, memoryMiB: MEMORY_MIB, diskGiB: DISK_GIB }]))[0]!;
    logRouterTiming(env, [vm]);
  });
}, setupTimeoutMs(1));

/**
 * 后面几个用例按顺序用同一台 VM：先断言前提（VM 在运行、网关显示中转端在线），前一个用例失败时这里就报"前提"不满足，
 * 不会把后面的失败误认为是这个场景本身的问题。
 */
async function expectRunningAndOnline(scenario: string): Promise<void> {
  expect(await getVmState(VM), `前提（${scenario}）：VM 应在运行`).toBe('running');
  expect(env.gateway.isOnline(VM), `前提（${scenario}）：网关应显示中转端在线`).toBe(true);
}

afterAll(async () => {
  await teardownHyperVE2e(state);
}, teardownTimeoutMs(1));

function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 直接跑一段 PowerShell（只用在测试准备和收尾上；脚本里的名字和 Id 都由测试自己生成或校验过，只含安全字符）。 */
function ps(script: string): string {
  const r = spawnSync(defaultPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`], {
    encoding: 'utf8',
    timeout: OP_MS,
  });
  if (r.status !== 0) throw new Error(`powershell failed (${String(r.status)}): ${r.stderr}`);
  return r.stdout.trim();
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('vm-provisioning：建出的 VM 的设置', () => {
  test('VM 的设置', async () => {
    const info = await inspectVm(env, VM);
    expect(info.generation).toBe(2);
    expect(info.secureBoot).toBe('On');
    expect(info.secureBootTemplate).toBe('MicrosoftUEFICertificateAuthority');
    expect(info.dynamicMemory).toBe(false);
    expect(info.memoryStartupMiB).toBe(MEMORY_MIB);
    expect(info.processorCount).toBe(CPUS);
    expect(info.checkpointType).toBe('Disabled');
    expect(info.automaticStartAction).toBe('Start');
    expect(info.adapters).toHaveLength(1);
    const nic = info.adapters[0]!;
    expect(nic.switchName).toBe(env.network.switchName);
    expect(nic.vlanMode).toBe('Access');
    expect(nic.accessVlanId).toBe(VLAN);
    expect(nic.dhcpGuard).toBe('On');
    expect(nic.routerGuard).toBe('On');
    expect(nic.macAddressSpoofing).toBe('Off');
    expect(info.disks).toHaveLength(1);
    expect(samePath(info.disks[0]!.parentPath, env.agentImage.path), `parent disk is ${info.disks[0]!.parentPath}`).toBe(true);
    expect(info.state).toBe('Running');
    // VM 的文件都在 <VM 根目录>/<名字>/ 下
    expect(samePath(info.path, vm.vmDir), `vm path is ${info.path}`).toBe(true);
    expect(samePath(info.disks[0]!.path, vm.diskPath), `system disk is ${info.disks[0]!.path}`).toBe(true);
    expect(info.dvds.some((d) => d !== '' && samePath(d, vm.seedPath)), `dvd drives: ${info.dvds.join(', ')}`).toBe(true);
  }, OP_MS + 10_000);

  test('磁盘扩到要的大小', async () => {
    const r = await vmExec(env, VM, 'df -B1G --output=size /');
    expectExit0(r, 'df');
    const lines = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    // 第一行是表头 1G-blocks，第二行是大小，形如 "39G"
    const m = /^(\d+)G?$/.exec(lines[1] ?? '');
    expect(m, `df output:\n${r.stdout}`).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(37);
  }, EXEC_MS + 10_000);
});

describe('vm-provisioning：seed', () => {
  test('cloud-init 认得它', async () => {
    const r = await vmExec(env, VM, 'hostname');
    expectExit0(r, 'hostname');
    expect(r.stdout.trim()).toBe(VM);
  }, EXEC_MS + 10_000);

  test('VM 里的文件', async () => {
    const st = await vmExec(env, VM, "stat -c '%U %a' /etc/deepsea/agent.token");
    expectExit0(st, 'stat agent.token');
    expect(st.stdout.trim()).toBe('deepsea 600');
    const h = await vmExec(env, VM, 'getent hosts deepsea-manager');
    expectExit0(h, 'getent hosts deepsea-manager');
    const addrs = h.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((a) => a !== undefined && a !== '');
    expect(addrs).toEqual([vlanAddresses(VLAN).gateway]);
  }, 2 * EXEC_MS + 10_000);
});

/** 「第一次开机之后」读到的 /etc/resolv.conf，「弹出 seed 并重启之后」拿来比较；没读到时是 undefined。 */
let resolvConfAtFirstBoot: string | undefined;
/** 「弹出后重启照常连回」做完了重启并连回时设为 true，「弹出 seed 并重启之后」以它为前提。 */
let restartedAfterEject = false;

/** 读 /etc/resolv.conf：先断言它不是符号链接（`test -L` 失败），再返回 cat 的输出。 */
async function readResolvConf(): Promise<string> {
  const l = await vmExec(env, VM, 'test -L /etc/resolv.conf');
  expect(l.exitCode, `test -L /etc/resolv.conf should fail (not a symlink); stdout: ${l.stdout}\nstderr: ${l.stderr}`).toBe(1);
  const f = await vmExec(env, VM, 'test -f /etc/resolv.conf');
  expectExit0(f, 'test -f /etc/resolv.conf');
  const c = await vmExec(env, VM, 'cat /etc/resolv.conf');
  expectExit0(c, 'cat /etc/resolv.conf');
  return c.stdout;
}

// 规格的场景用 VLAN 5（网关 10.64.0.21）；这个文件的 VM 用 VLAN 100（规格"VM 的设置"给的值），
// 所以断言的是这台 VM 自己的网关（vlanAddresses(100).gateway = 10.64.1.145）。VLAN 5 的网关在 resolv-conf.test.ts 里查。
describe('vm-provisioning / VM 里的 DNS 查询带 EDNS0', () => {
  test('第一次开机之后', async () => {
    await expectRunningAndOnline('第一次开机之后');
    expect(existsSync(vm.seedPath), '前提（第一次开机之后）：seed 应还没弹出').toBe(true);
    const content = await readResolvConf();
    expect(content).toBe(`nameserver ${vlanAddresses(VLAN).gateway}\noptions edns0\n`);
    resolvConfAtFirstBoot = content;
  }, 3 * EXEC_MS + 10_000);
});

describe('vm-provisioning：同名的 VM', () => {
  test('同名的 VM 已存在', async () => {
    const before = await inspectVm(env, VM);
    const filesBefore = readdirSync(vm.vmDir).sort();
    const seedBefore = sha256File(vm.seedPath);

    const err = await createVm({
      name: VM,
      cpus: CPUS,
      memoryMiB: MEMORY_MIB,
      diskGiB: DISK_GIB,
      vlan: VLAN,
      managerUrl: env.gateway.managerUrl,
      caPem: env.gateway.caPem,
      token: env.gateway.agentToken(VM),
      switchName: env.network.switchName,
      baseImage: env.agentImage.path,
      vmRoot: env.vmRoot,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err, 'creating a vm with an existing name should fail').toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('exists');

    const after = await inspectVm(env, VM);
    expect(after.state).toBe('Running');
    // 差分盘的文件大小随 VM 运行变化，只比路径和父盘
    const disks = (i: typeof before) => i.disks.map((d) => ({ path: d.path, parentPath: d.parentPath }));
    expect(disks(after)).toEqual(disks(before));
    expect(after.dvds).toEqual(before.dvds);
    expect(after.adapters).toEqual(before.adapters);
    expect(readdirSync(vm.vmDir).sort()).toEqual(filesBefore);
    expect(sha256File(vm.seedPath)).toBe(seedBefore);
    expect(env.gateway.isOnline(VM)).toBe(true);
  }, CREATE_VM_OP_MS + 2 * OP_MS + 10_000);
});

describe('vm-provisioning / 接交换机之前确认它是 Private / 交换机不是 Private', () => {
  test('用 Internal 交换机建 VM：以 exists 失败，Hyper-V 上没有这台 VM，没有 VM 目录', async () => {
    // runner 只建 Private 交换机，Internal 的直接用 PowerShell 建；名字不分大小写先确认没有重名的
    const sameName = Number(ps(`@(Hyper-V\\Get-VMSwitch | Where-Object { $_.Name -ieq '${INTERNAL_SW}' }).Count`));
    expect(sameName, `前提：没有叫 ${INTERNAL_SW} 的交换机`).toBe(0);
    // 建出之后按返回对象的 Id 操作，不再按名字找（docs/lessons.md）
    const id = ps(`$sw = Hyper-V\\New-VMSwitch -Name '${INTERNAL_SW}' -SwitchType Internal; $sw.Id.Guid`).toLowerCase();
    expect(id, `New-VMSwitch returned ${JSON.stringify(id)}`).toMatch(GUID);
    try {
      expect(ps(`(Hyper-V\\Get-VMSwitch -Id '${id}').SwitchType.ToString()`), '前提：交换机是 Internal').toBe('Internal');
      expect(await getVmState(ON_INTERNAL), '前提：还没有这台 VM').toBe('missing');

      const err = await createVm(
        {
          name: ON_INTERNAL,
          cpus: 1,
          memoryMiB: 1024,
          diskGiB: DISK_GIB,
          vlan: VLAN + 1,
          managerUrl: env.gateway.managerUrl,
          caPem: env.gateway.caPem,
          token: env.gateway.agentToken(VM),
          switchName: INTERNAL_SW,
          baseImage: env.agentImage.path,
          vmRoot: env.vmRoot,
        },
        { log: e2eLog },
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err, 'creating a vm on an internal switch should fail').toBeInstanceOf(HyperVOpError);
      expect((err as HyperVOpError).code).toBe('exists');
      expect(await getVmState(ON_INTERNAL)).toBe('missing');
      expect(existsSync(path.join(env.vmRoot, ON_INTERNAL))).toBe(false);
    } finally {
      // 万一建出了 VM（检查漏了），先删 VM，网卡还接着时删不掉交换机
      if ((await getVmState(ON_INTERNAL)) !== 'missing') await removeVm(ON_INTERNAL, env.vmRoot, { log: e2eLog });
      ps(`Hyper-V\\Get-VMSwitch -Id '${id}' | Hyper-V\\Remove-VMSwitch -Force -Confirm:$false`);
    }
    expect(Number(ps(`@(Hyper-V\\Get-VMSwitch | Where-Object { $_.Id -eq '${id}' }).Count`)), 'the internal switch should be removed').toBe(0);
  }, CREATE_VM_OP_MS + 5 * 60_000 + 8 * OP_MS + 10_000);
});

describe('vm-provisioning：弹出 seed', () => {
  test('弹出后文件没了', async () => {
    await expectRunningAndOnline('弹出后文件没了');
    expect(existsSync(vm.seedPath), '前提（弹出后文件没了）：seed.iso 应还在').toBe(true);
    await ejectSeed(VM, env.vmRoot, { log: e2eLog });
    const info = await inspectVm(env, VM);
    expect(info.dvds.length, 'the dvd drive should still be there').toBeGreaterThan(0);
    for (const d of info.dvds) expect(d, 'no dvd drive should have a file mounted').toBe('');
    expect(existsSync(path.join(vm.vmDir, 'seed.iso'))).toBe(false);
    expect(readdirSync(vm.vmDir).filter((f) => f.toLowerCase().endsWith('.iso'))).toEqual([]);
    expect(await getVmState(VM)).toBe('running');
  }, 4 * OP_MS + 10_000);

  test('重复弹出', async () => {
    await expectRunningAndOnline('重复弹出');
    expect(existsSync(vm.seedPath), '前提（重复弹出）：seed 应已经弹出过').toBe(false);
    await expect(ejectSeed(VM, env.vmRoot, { log: e2eLog })).resolves.toBeUndefined();
  }, 2 * OP_MS + 10_000);

  test('弹出后重启照常连回', async () => {
    await expectRunningAndOnline('弹出后重启照常连回');
    expect(existsSync(vm.seedPath), '前提（弹出后重启照常连回）：seed 应已经弹出').toBe(false);
    const since = Date.now();
    await restartVm(VM, { log: e2eLog });
    const offlineAt = await env.gateway.waitOffline(VM, GOING_OFFLINE_MS, since);
    await env.gateway.waitOnline(VM, VM_ONLINE_MS, offlineAt);
    expect(env.gateway.isOnline(VM)).toBe(true);
    restartedAfterEject = true;
  }, 2 * OP_MS + STOP_MS + GOING_OFFLINE_MS + VM_ONLINE_MS + 10_000);
});

// 接在「弹出后重启照常连回」之后：那个用例弹出了 seed、重启并等中转端重新连上，这里再看 /etc/resolv.conf。
describe('vm-provisioning / VM 里的 DNS 查询带 EDNS0', () => {
  test('弹出 seed 并重启之后', async () => {
    await expectRunningAndOnline('弹出 seed 并重启之后');
    expect(existsSync(vm.seedPath), '前提（弹出 seed 并重启之后）：seed 应已经弹出').toBe(false);
    expect(restartedAfterEject, '前提（弹出 seed 并重启之后）：弹出后应已重启并连回').toBe(true);
    expect(resolvConfAtFirstBoot, '前提（弹出 seed 并重启之后）：「第一次开机之后」应已读到 resolv.conf').toBeDefined();
    const content = await readResolvConf();
    expect(content).toBe(resolvConfAtFirstBoot);
    expect(content).toBe(`nameserver ${vlanAddresses(VLAN).gateway}\noptions edns0\n`);
    // 解析一个公网域名（和 vm-network-isolation 的端到端测试用同一个名字）
    const h = await vmExec(env, VM, 'getent hosts api.anthropic.com');
    expectExit0(h, 'getent hosts api.anthropic.com');
    const addrs = h.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((a) => a !== undefined && a !== '');
    expect(addrs.length, `getent hosts printed ${h.stdout}`).toBeGreaterThanOrEqual(1);
  }, 4 * EXEC_MS + 10_000);
});

describe('vm-provisioning：开机、关机、重启和查状态', () => {
  test('关机再开机', async () => {
    await expectRunningAndOnline('关机再开机');
    await stopVm(VM, { log: e2eLog });
    expect(await getVmState(VM)).toBe('stopped');
    const since = Date.now();
    await startVm(VM, { log: e2eLog });
    expect(await getVmState(VM)).toBe('running');
    await env.gateway.waitOnline(VM, VM_ONLINE_MS, since);
  }, STOP_MS + 4 * OP_MS + VM_ONLINE_MS + 10_000);

  test('查一台不存在的 VM', async () => {
    expect(await getVmState(MISSING)).toBe('missing');
  }, OP_MS + 10_000);
});

describe('vm-provisioning：删除 VM', () => {
  test('删除后什么都不剩', async () => {
    // 删的是一台运行中的 VM
    await expectRunningAndOnline('删除后什么都不剩');
    await removeVm(VM, env.vmRoot, { log: e2eLog });
    expect(await getVmState(VM)).toBe('missing');
    expect(existsSync(vm.vmDir)).toBe(false);
    expect(existsSync(env.agentImage.path)).toBe(true);
    expect(statSync(env.agentImage.path).mtimeMs).toBe(imageMtimeMs);
  }, 5 * 60_000 + 2 * OP_MS + 10_000);

  test('删除不存在的 VM', async () => {
    await expect(removeVm(MISSING, env.vmRoot, { log: e2eLog })).resolves.toBeUndefined();
  }, 5 * 60_000 + 10_000);
});
