// 端到端（真实 Hyper-V）：DeepSeaHyperV.psm1 按名字定位 VM、删交换机时的保护（审查 A2、A6、A7）。
// - 同名的 VM 有两台：按名字的操作一律以 exists 失败，两台都不动；
// - 有一台只差大小写的 VM：建 VM 以 exists 失败，什么都不建；
// - 建到一半失败（审查 A10）：删掉的是 New-VM 建出的那台；
// - 同名的交换机有两台（审查 R2-S-4、R3-H-2）：按名字的操作、建交换机和三种建 VM 以 exists 失败，两台都不动；
// - 有一台只差大小写的交换机（审查 R3-H-1）：同样以 exists 失败，没有网卡接到它上面；要接的交换机不存在时建 VM 以 not_found 失败；
// - 交换机上还接着 VM 的网卡：removeSwitch 以 exists 失败，交换机还在；先删 VM 再删就成功；
// - checkSwitchFree（审查 R2-F-3）：除了 exceptVm 还有别的 VM 的网卡就以 exists 失败，只剩 exceptVm 的就通过。
// 重名和大写名字的 VM 只能绕开 runner 直接用 PowerShell 建（runner 的名字规则不收大写，也不会建出重名），
// 不带磁盘（-NoVHD），不开机。名字都带 `deepsea-test-<运行编号>-` 前缀；收尾按名字（不分大小写）把它们删掉。
// 只在 DEEPSEA_E2E=1 时收集；跑之前和其他 Hyper-V 端到端测试一样先拿宿主机级的锁。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../src/hyperv/errors.ts';
import { defaultPowerShellPath } from '../../src/hyperv/powershell.ts';
import { runnerOf } from '../../src/hyperv/vms.ts';
import { acquireHyperVLock, cleanupStaleResources, resourceName, teardownRun } from '../hyperv/resources.ts';
import type { HyperVLock } from '../hyperv/resources.ts';

const run = runnerOf({});
const DUP = resourceName('dup');
const CASE = resourceName('case');
const SW = resourceName('sw');
const ON_SW = resourceName('onsw');
const HALF = resourceName('half');
const DUP_SW = resourceName('dupsw');
const ON_DUP_SW = resourceName('ondupsw');
const FREE_SW = resourceName('freesw');
const FREE_ROUTER = resourceName('freer');
const FREE_OTHER = resourceName('freeo');
const CASE_SW = resourceName('casesw');
const TRUNK_SW = resourceName('trunksw');
const ON_CASE_SW = resourceName('oncasesw');
/** runner 一次调用的余量（冷启动 PowerShell 加 Hyper-V 操作）。 */
const OP_MS = 120_000;

let lock: HyperVLock | undefined;
let root: string;

/** 直接跑一段 PowerShell（只用在测试准备和收尾上；脚本里的名字和路径都由测试自己生成，只含安全字符）。 */
function ps(script: string): string {
  const r = spawnSync(defaultPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.status !== 0) throw new Error(`powershell failed (${String(r.status)}): ${r.stderr}`);
  return r.stdout.trim();
}

/** 名字（不分大小写）等于 name 的 VM 有几台。 */
function countVms(name: string): number {
  return Number(ps(`@(Hyper-V\\Get-VM | Where-Object { $_.Name -ieq '${name}' }).Count`));
}

// 下面三组参数里的盘、ISO 都不存在：交换机的检查在 New-VHD 之前，检查漏了就会在 New-VHD 处以 hyperv 失败
function vmParams(name: string, switchName: string, work: string): Record<string, unknown> {
  return {
    name,
    cpus: 1,
    memoryMiB: 1024,
    diskGiB: 16,
    vlan: 100,
    switchName,
    baseImage: path.join(work, 'base.vhdx'),
    vmRoot: work,
    seedPath: path.join(work, 'seed.iso'),
  };
}

function routerParams(name: string, switchName: string, uplinkSwitch: string, work: string): Record<string, unknown> {
  return {
    name,
    switchName,
    uplinkSwitch,
    baseImage: path.join(work, 'base.vhdx'),
    vmRoot: work,
    seedPath: path.join(work, 'seed.iso'),
    trunkMac: '02AABBCCDD01',
    uplinkMac: '02AABBCCDD02',
  };
}

function buildParams(name: string, switchName: string, work: string): Record<string, unknown> {
  return {
    name,
    vmRoot: work,
    diskPath: path.join(work, 'disk.vhdx'),
    parentDisk: '',
    diskGiB: 16,
    dvdPaths: [path.join(work, 'seed.iso')],
    pipeName: `deepsea-build-${name}`,
    cpus: 1,
    memoryMiB: 1024,
    switchName,
  };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => undefined,
    (e: unknown) => e,
  );
}

beforeAll(async () => {
  lock = await acquireHyperVLock({ timeoutMs: 30 * 60_000 });
  await cleanupStaleResources(run);
  root = makeTempDir('psm1-hyperv');
}, 31 * 60_000);

afterAll(async () => {
  try {
    // 重名、大写的 VM runner 删不了（这正是被测的行为），按名字不分大小写直接删
    for (const name of [DUP, CASE]) {
      ps(`Hyper-V\\Get-VM | Where-Object { $_.Name -ieq '${name}' } | Hyper-V\\Remove-VM -Force -Confirm:$false`);
    }
    // 重名的交换机 runner 也删不了
    ps(`Hyper-V\\Get-VMSwitch | Where-Object { $_.Name -ceq '${DUP_SW}' } | Hyper-V\\Remove-VMSwitch -Force -Confirm:$false`);
    // 大写名字的交换机 runner 同样删不了（不分大小写比较只删这一个名字）。它和大写名字的 VM（CASE）一样只靠这里删：
    // 残留清理按区分大小写的 `deepsea-test-` 前缀列资源，列不出它们，进程在这之前被杀就要手动删（审查 R4-F-3、R4-S-2）
    ps(`Hyper-V\\Get-VMSwitch | Where-Object { $_.Name -ieq '${CASE_SW}' } | Hyper-V\\Remove-VMSwitch -Force -Confirm:$false`);
    await teardownRun(run);
  } finally {
    lock?.release();
  }
}, 10 * 60_000);

describe('DeepSeaHyperV.psm1：同名的 VM 有不止一台', () => {
  test('按名字的操作以 exists 失败，两台 VM 都还在', async () => {
    ps(`Hyper-V\\New-VM -Name '${DUP}' -NoVHD -Generation 2 -Path '${path.join(root, 'a')}' | Out-Null`);
    ps(`Hyper-V\\New-VM -Name '${DUP}' -NoVHD -Generation 2 -Path '${path.join(root, 'b')}' | Out-Null`);
    expect(countVms(DUP), '前提：两台同名的 VM').toBe(2);
    for (const op of ['getVmState', 'inspectVm', 'ejectSeed', 'removeVm', 'startVm'] as const) {
      const err = await rejection(run(op, { name: DUP }));
      expect(err, op).toBeInstanceOf(HyperVOpError);
      expect((err as HyperVOpError).code, op).toBe('exists');
    }
    expect(countVms(DUP)).toBe(2);
    expect(ps(`@(Hyper-V\\Get-VM | Where-Object { $_.Name -ceq '${DUP}' -and $_.State -ne 'Off' }).Count`)).toBe('0');
  }, 8 * OP_MS);
});

describe('DeepSeaHyperV.psm1：有一台只差大小写的 VM', () => {
  test('建 VM 以 exists 失败，什么都没建', async () => {
    ps(`Hyper-V\\New-VM -Name '${CASE.toUpperCase()}' -NoVHD -Generation 2 -Path '${path.join(root, 'upper')}' | Out-Null`);
    expect(countVms(CASE), '前提：一台大写名字的 VM').toBe(1);
    const work = path.join(root, 'build');
    const err = await rejection(
      run('createBuildVm', {
        name: CASE,
        vmRoot: work,
        diskPath: path.join(work, 'disk.vhdx'),
        parentDisk: '',
        diskGiB: 16,
        dvdPaths: [path.join(work, 'seed.iso')],
        pipeName: `deepsea-build-${CASE}`,
        cpus: 1,
        memoryMiB: 1024,
        switchName: 'Default Switch',
      }),
    );
    expect(err).toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('exists');
    expect(countVms(CASE)).toBe(1);
    expect(ps(`@(Hyper-V\\Get-VM | Where-Object { $_.Name -ceq '${CASE}' }).Count`)).toBe('0');
    expect(existsSync(path.join(work, 'disk.vhdx'))).toBe(false);
  }, 3 * OP_MS);
});

describe('DeepSeaHyperV.psm1：建到一半失败', () => {
  test('New-VM 之后的一步出错：建出的那台 VM 被删掉，抛原来的错误', async () => {
    const work = path.join(root, 'half');
    // DVD 的 ISO 不存在：Add-VMDvdDrive 在 New-VM 之后失败
    const err = await rejection(
      run('createBuildVm', {
        name: HALF,
        vmRoot: work,
        diskPath: path.join(work, 'disk.vhdx'),
        parentDisk: '',
        diskGiB: 16,
        dvdPaths: [path.join(work, 'missing.iso')],
        pipeName: `deepsea-build-${HALF}`,
        cpus: 1,
        memoryMiB: 1024,
        switchName: 'Default Switch',
      }),
    );
    expect(err).toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('hyperv');
    expect(countVms(HALF)).toBe(0);
  }, 3 * OP_MS);
});

// 审查 R2-S-4：交换机按 Id 区分，名字也可以重复
describe('DeepSeaHyperV.psm1：同名的交换机有不止一台', () => {
  test('getSwitch、removeSwitch、建 VM 以 exists 失败，两台交换机都还在，没有建出 VM', async () => {
    ps(`Hyper-V\\New-VMSwitch -Name '${DUP_SW}' -SwitchType Private | Out-Null`);
    ps(`Hyper-V\\New-VMSwitch -Name '${DUP_SW}' -SwitchType Private | Out-Null`);
    const countSwitches = (): number => Number(ps(`@(Hyper-V\\Get-VMSwitch | Where-Object { $_.Name -ceq '${DUP_SW}' }).Count`));
    expect(countSwitches(), '前提：两台同名的交换机').toBe(2);
    for (const op of ['getSwitch', 'removeSwitch'] as const) {
      const err = await rejection(run(op, { switchName: DUP_SW }));
      expect(err, op).toBeInstanceOf(HyperVOpError);
      expect((err as HyperVOpError).code, op).toBe('exists');
    }
    const work = path.join(root, 'ondupsw');
    const err = await rejection(
      run('createBuildVm', {
        name: ON_DUP_SW,
        vmRoot: work,
        diskPath: path.join(work, 'disk.vhdx'),
        parentDisk: '',
        diskGiB: 16,
        dvdPaths: [path.join(work, 'seed.iso')],
        pipeName: `deepsea-build-${ON_DUP_SW}`,
        cpus: 1,
        memoryMiB: 1024,
        switchName: DUP_SW,
      }),
    );
    expect(err).toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('exists');
    expect(countVms(ON_DUP_SW)).toBe(0);
    expect(existsSync(path.join(work, 'disk.vhdx'))).toBe(false);

    // 审查 R3-H-2：建 VM 的另外两个操作（路由 VM 的 trunk、上行各一次）、建交换机、checkSwitchFree 也查重名。
    // 测上行那次 trunk 要接一台正常的交换机，否则先在 trunk 上以 not_found 失败
    await run('createSwitch', { switchName: TRUNK_SW });
    for (const [label, op, params] of [
      ['createVm', 'createVm', vmParams(ON_DUP_SW, DUP_SW, work)],
      ['createRouterVm trunk', 'createRouterVm', routerParams(ON_DUP_SW, DUP_SW, 'Default Switch', work)],
      ['createRouterVm uplink', 'createRouterVm', routerParams(ON_DUP_SW, TRUNK_SW, DUP_SW, work)],
      ['createSwitch', 'createSwitch', { switchName: DUP_SW }],
      ['checkSwitchFree', 'checkSwitchFree', { switchName: DUP_SW, exceptVm: resourceName('nosuchvm') }],
    ] as const) {
      const e = await rejection(run(op, params));
      expect(e, label).toBeInstanceOf(HyperVOpError);
      expect((e as HyperVOpError).code, label).toBe('exists');
    }
    expect(countVms(ON_DUP_SW)).toBe(0);
    expect(existsSync(path.join(work, 'disk.vhdx'))).toBe(false);
    expect(countSwitches()).toBe(2);
    expect(await run('removeSwitch', { switchName: TRUNK_SW })).toEqual({ removed: true });
  }, 14 * OP_MS);
});

// 审查 R3-H-1：Hyper-V 的 -SwitchName 不分大小写（review.md 第 52 条），只差大小写的另一台交换机在时，
// 建 VM 不能接到它上面（它可能是 External 交换机，绕开路由 VM）
describe('DeepSeaHyperV.psm1：有一台只差大小写的交换机', () => {
  test('按名字的操作、建交换机、建 VM 以 exists 失败，没有建出 VM，交换机还在且没有网卡', async () => {
    ps(`Hyper-V\\New-VMSwitch -Name '${CASE_SW.toUpperCase()}' -SwitchType Private | Out-Null`);
    const upper = (): number => Number(ps(`@(Hyper-V\\Get-VMSwitch | Where-Object { $_.Name -ceq '${CASE_SW.toUpperCase()}' }).Count`));
    expect(upper(), '前提：一台大写名字的交换机').toBe(1);
    const work = path.join(root, 'oncasesw');
    for (const [label, op, params] of [
      ['getSwitch', 'getSwitch', { switchName: CASE_SW }],
      ['removeSwitch', 'removeSwitch', { switchName: CASE_SW }],
      ['createSwitch', 'createSwitch', { switchName: CASE_SW }],
      ['checkSwitchFree', 'checkSwitchFree', { switchName: CASE_SW, exceptVm: resourceName('nosuchvm') }],
      ['createVm', 'createVm', vmParams(ON_CASE_SW, CASE_SW, work)],
      ['createRouterVm trunk', 'createRouterVm', routerParams(ON_CASE_SW, CASE_SW, 'Default Switch', work)],
      ['createBuildVm', 'createBuildVm', buildParams(ON_CASE_SW, CASE_SW, work)],
    ] as const) {
      const e = await rejection(run(op, params));
      expect(e, label).toBeInstanceOf(HyperVOpError);
      expect((e as HyperVOpError).code, label).toBe('exists');
    }
    expect(countVms(ON_CASE_SW)).toBe(0);
    expect(existsSync(path.join(work, 'disk.vhdx'))).toBe(false);
    expect(ps(`@(Hyper-V\\Get-VMSwitch | Where-Object { $_.Name -ceq '${CASE_SW}' }).Count`)).toBe('0');
    expect(upper()).toBe(1);
    expect(ps(`$sw = Hyper-V\\Get-VMSwitch | Where-Object { $_.Name -ceq '${CASE_SW.toUpperCase()}' }; @(Hyper-V\\Get-VMNetworkAdapter -All | Where-Object { $_.SwitchId -eq $sw.Id }).Count`)).toBe('0');
  }, 10 * OP_MS);

  test('要接的交换机不存在：建 VM 以 not_found 失败，什么都没建', async () => {
    const missing = resourceName('nosuchsw');
    const work = path.join(root, 'onmissingsw');
    for (const [label, op, params] of [
      ['createVm', 'createVm', vmParams(ON_CASE_SW, missing, work)],
      ['createRouterVm trunk', 'createRouterVm', routerParams(ON_CASE_SW, missing, 'Default Switch', work)],
      ['createBuildVm', 'createBuildVm', buildParams(ON_CASE_SW, missing, work)],
    ] as const) {
      const e = await rejection(run(op, params));
      expect(e, label).toBeInstanceOf(HyperVOpError);
      expect((e as HyperVOpError).code, label).toBe('not_found');
    }
    expect(countVms(ON_CASE_SW)).toBe(0);
    expect(existsSync(path.join(work, 'disk.vhdx'))).toBe(false);
  }, 5 * OP_MS);
});

describe('DeepSeaHyperV.psm1：交换机上还接着网卡', () => {
  test('removeSwitch 以 exists 失败，交换机还在；删掉 VM 后再删成功', async () => {
    await run('createSwitch', { switchName: SW });
    ps(`Hyper-V\\New-VM -Name '${ON_SW}' -NoVHD -Generation 2 -Path '${path.join(root, 'onsw')}' -SwitchName '${SW}' | Out-Null`);
    const err = await rejection(run('removeSwitch', { switchName: SW }));
    expect(err).toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('exists');
    expect(await run('getSwitch', { switchName: SW })).toMatchObject({ name: SW, switchType: 'Private' });
    // 网卡还接着（没有被 -Force 断开）
    expect(ps(`(Hyper-V\\Get-VMNetworkAdapter -VMName '${ON_SW}').SwitchName`)).toBe(SW);

    await run('removeVm', { name: ON_SW });
    expect(await run('removeSwitch', { switchName: SW })).toEqual({ removed: true });
    expect(await run('getSwitch', { switchName: SW })).toBeNull();
  }, 6 * OP_MS);

  test('checkSwitchFree：还有别的 VM 的网卡就以 exists 失败；只剩 exceptVm 的网卡、或交换机不存在时通过', async () => {
    await run('createSwitch', { switchName: FREE_SW });
    ps(`Hyper-V\\New-VM -Name '${FREE_ROUTER}' -NoVHD -Generation 2 -Path '${path.join(root, 'freer')}' -SwitchName '${FREE_SW}' | Out-Null`);
    ps(`Hyper-V\\New-VM -Name '${FREE_OTHER}' -NoVHD -Generation 2 -Path '${path.join(root, 'freeo')}' -SwitchName '${FREE_SW}' | Out-Null`);
    for (const exceptVm of [FREE_ROUTER, resourceName('nosuchvm')]) {
      const err = await rejection(run('checkSwitchFree', { switchName: FREE_SW, exceptVm }));
      expect(err, exceptVm).toBeInstanceOf(HyperVOpError);
      expect((err as HyperVOpError).code, exceptVm).toBe('exists');
    }
    await run('removeVm', { name: FREE_OTHER });
    expect(await run('checkSwitchFree', { switchName: FREE_SW, exceptVm: FREE_ROUTER })).toBeNull();
    // exceptVm 不存在时不排除任何 VM：路由 VM 的网卡也算
    expect(await rejection(run('checkSwitchFree', { switchName: FREE_SW, exceptVm: resourceName('nosuchvm') }))).toMatchObject({ code: 'exists' });
    expect(await run('checkSwitchFree', { switchName: resourceName('nosuchsw'), exceptVm: FREE_ROUTER })).toBeNull();
    // 查询不改任何东西：路由 VM 的网卡还接着
    expect(ps(`(Hyper-V\\Get-VMNetworkAdapter -VMName '${FREE_ROUTER}').SwitchName`)).toBe(FREE_SW);
    await run('removeVm', { name: FREE_ROUTER });
    expect(await run('removeSwitch', { switchName: FREE_SW })).toEqual({ removed: true });
  }, 10 * OP_MS);
});
