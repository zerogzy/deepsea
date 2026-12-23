// 单元测试：对外 API 的流程（manager/src/hyperv/vms.ts，design.md 决策 3、5、8），用记录调用的假 runner，不启动 PowerShell。
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVOpError, HyperVParamError } from '../../src/hyperv/errors.ts';
import { routerMacs } from '../../src/hyperv/router-config.ts';
import type { CreateVmParams, OpName } from '../../src/hyperv/validate.ts';
import { validateOpParams } from '../../src/hyperv/validate.ts';
import {
  classifyVmState,
  createVm,
  ejectSeed,
  getVmState,
  installNetwork,
  removeNetwork,
  removeVm,
  restartVm,
  startVm,
  stopVm,
} from '../../src/hyperv/vms.ts';
import type { OpRunner } from '../../src/hyperv/vms.ts';
import { generateCa } from '../../src/tls.ts';

const GiB = 1024 ** 3;
let caPem = '';

beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

interface Call {
  op: OpName;
  params: Record<string, unknown>;
  /** 调用时 seed 文件在不在。 */
  seedExisted: boolean;
}

/** 假 runner：记录调用；每次调用都按 OPS 表校验参数（和 runner.ps1 一样），再按 respond 回答。 */
function fakeRunner(respond: (op: OpName, params: Record<string, unknown>) => unknown = () => null): { run: OpRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: OpRunner = async (op, params) => {
    validateOpParams(op, params);
    calls.push({ op, params, seedExisted: typeof params.seedPath === 'string' && existsSync(params.seedPath) });
    return respond(op, params);
  };
  return { run, calls };
}

function setup(): { root: string; params: CreateVmParams } {
  const dir = makeTempDir('vms');
  const root = path.join(dir, 'vms');
  mkdirSync(root);
  const image = path.join(dir, 'agent.vhdx');
  writeFileSync(image, 'x');
  return {
    root,
    params: {
      name: 'vm-a',
      cpus: 2,
      memoryMiB: 2048,
      diskGiB: 40,
      vlan: 100,
      managerUrl: 'wss://moor-manager:8443/agent',
      caPem,
      token: 'moor_at_vms-unit-token',
      switchName: 'moor-sw',
      baseImage: image,
      vmRoot: root,
    },
  };
}

const size = { imageVirtualSizeBytes: () => 20 * GiB };

describe('createVm', () => {
  test('先写 seed 再调 runner 的 createVm，参数里没有 token', async () => {
    const { root, params } = setup();
    const { run, calls } = fakeRunner();
    const vm = await createVm(params, { ...size, runner: run });
    expect(calls.map((c) => c.op)).toEqual(['createVm']);
    expect(calls[0]!.seedExisted).toBe(true);
    expect(calls[0]!.params).toEqual({
      name: 'vm-a',
      cpus: 2,
      memoryMiB: 2048,
      diskGiB: 40,
      vlan: 100,
      switchName: 'moor-sw',
      baseImage: params.baseImage,
      vmRoot: root,
      seedPath: path.join(root, 'vm-a', 'seed.iso'),
    });
    expect(JSON.stringify(calls)).not.toContain(params.token);
    expect(vm).toMatchObject({ name: 'vm-a', vmDir: path.join(root, 'vm-a'), diskPath: path.join(root, 'vm-a', 'disk.vhdx') });
    expect(vm.addresses.vm).toBe('10.64.1.146');
  });

  test('runner 失败时删掉刚建的 VM 目录，抛出原来的错误', async () => {
    const { root, params } = setup();
    const { run } = fakeRunner(() => {
      throw new HyperVOpError('createVm', 'hyperv', 'boom');
    });
    await expect(createVm(params, { ...size, runner: run })).rejects.toThrow(/boom/);
    expect(readdirSync(root)).toEqual([]);
  });

  test('VM 目录已存在时以 exists 失败，不调 runner，目录里的东西不变', async () => {
    const { root, params } = setup();
    mkdirSync(path.join(root, 'vm-a'));
    writeFileSync(path.join(root, 'vm-a', 'keep'), 'old');
    const { run, calls } = fakeRunner();
    const err = await createVm(params, { ...size, runner: run }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('exists');
    expect(calls).toEqual([]);
    expect(readdirSync(path.join(root, 'vm-a'))).toEqual(['keep']);
  });

  test('runner 回 exists（Hyper-V 里已有同名 VM）时删掉本次建的目录', async () => {
    const { root, params } = setup();
    const { run } = fakeRunner(() => {
      throw new HyperVOpError('createVm', 'exists', 'vm already exists');
    });
    const err = await createVm(params, { ...size, runner: run }).catch((e: unknown) => e);
    expect((err as HyperVOpError).code).toBe('exists');
    expect(readdirSync(root)).toEqual([]);
  });

  test('日志里没有 token', async () => {
    const { params } = setup();
    const lines: string[] = [];
    const { run } = fakeRunner(() => {
      throw new HyperVOpError('createVm', 'hyperv', 'boom');
    });
    await createVm(params, { ...size, runner: run, log: (l) => lines.push(l) }).catch(() => undefined);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).not.toContain(params.token);
  });
});

describe('classifyVmState', () => {
  test.each([
    ['Running', 'running'],
    ['Starting', 'running'],
    ['Saving', 'running'],
    ['Pausing', 'running'],
    ['Resuming', 'running'],
    ['Off', 'stopped'],
    ['Stopping', 'stopped'],
    ['Saved', 'stopped'],
    ['Paused', 'stopped'],
  ] as const)('%s → %s，不记日志', (raw, want) => {
    const lines: string[] = [];
    expect(classifyVmState(raw, (l) => lines.push(l))).toBe(want);
    expect(lines).toEqual([]);
  });
  test('找不到 → missing', () => {
    expect(classifyVmState(null)).toBe('missing');
  });
  test('不认识的状态归 stopped，并记一行日志', () => {
    const lines: string[] = [];
    expect(classifyVmState('RunningCritical', (l) => lines.push(l))).toBe('stopped');
    expect(classifyVmState('running', (l) => lines.push(l))).toBe('stopped');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('RunningCritical');
  });
});

describe('getVmState、startVm、stopVm、restartVm', () => {
  test('getVmState 按 runner 回的状态名归类；null 是 missing', async () => {
    for (const [state, want] of [
      ['Running', 'running'],
      ['Off', 'stopped'],
      [null, 'missing'],
    ] as const) {
      const { run, calls } = fakeRunner(() => ({ state }));
      await expect(getVmState('vm-a', { runner: run })).resolves.toBe(want);
      expect(calls).toEqual([{ op: 'getVmState', params: { name: 'vm-a' }, seedExisted: false }]);
    }
  });
  test('getVmState：runner 回的形状不对时以 hyperv 错误失败，不当成 missing', async () => {
    for (const bad of [null, {}, [], 'Running', { state: 5 }, { status: 'Running' }]) {
      const { run } = fakeRunner(() => bad);
      await expect(getVmState('vm-a', { runner: run })).rejects.toMatchObject({ code: 'hyperv' });
    }
  });
  test('stopVm、restartVm 默认给 60 秒正常关机', async () => {
    const { run, calls } = fakeRunner();
    await stopVm('vm-a', { runner: run });
    await restartVm('vm-a', { runner: run, graceSec: 5 });
    await startVm('vm-a', { runner: run });
    expect(calls.map((c) => [c.op, c.params])).toEqual([
      ['stopVm', { name: 'vm-a', graceSec: 60 }],
      ['restartVm', { name: 'vm-a', graceSec: 5 }],
      ['startVm', { name: 'vm-a' }],
    ]);
  });
  test('名字或期限不合格时不调 runner', async () => {
    const { run, calls } = fakeRunner();
    await expect(startVm('VM;rm', { runner: run })).rejects.toBeInstanceOf(HyperVParamError);
    await expect(stopVm('vm-a', { runner: run, graceSec: 0 })).rejects.toMatchObject({ param: 'graceSec' });
    await expect(getVmState('a b', { runner: run })).rejects.toMatchObject({ param: 'name' });
    expect(calls).toEqual([]);
  });
});

describe('removeVm 和 ejectSeed 的目录检查', () => {
  function vmTree(): { base: string; root: string; dir: string } {
    const base = makeTempDir('vms-rm');
    const root = path.join(base, 'root');
    const dir = path.join(root, 'vm-a');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'disk.vhdx'), 'disk');
    writeFileSync(path.join(dir, 'seed.iso'), 'seed');
    return { base, root, dir };
  }

  test('正常情况：先调 runner 删 VM，再删整个 VM 目录；黄金镜像不动', async () => {
    const { base, root, dir } = vmTree();
    const image = path.join(base, 'agent.vhdx');
    writeFileSync(image, 'golden');
    const { run, calls } = fakeRunner();
    await removeVm('vm-a', root, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['removeVm']);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(readFileSync(image, 'utf8')).toBe('golden');
  });

  test('VM 和目录都不存在：照常调 runner，成功', async () => {
    const { root } = vmTree();
    const { run, calls } = fakeRunner(() => ({ removed: false }));
    await removeVm('vm-b', root, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['removeVm']);
  });

  test('目录不在 VM 根目录下：VM 目录是指向别处的目录联接时拒绝，不调 runner，什么都不删', async () => {
    const { base, root } = vmTree();
    const elsewhere = path.join(base, 'elsewhere', 'vm-c');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(path.join(elsewhere, 'keep.txt'), 'keep');
    symlinkSync(elsewhere, path.join(root, 'vm-c'), 'junction');
    expect(lstatSync(path.join(root, 'vm-c')).isSymbolicLink()).toBe(true);
    const { run, calls } = fakeRunner();
    for (const op of [removeVm, ejectSeed]) {
      const err = await op('vm-c', root, { runner: run }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HyperVParamError);
      expect((err as HyperVParamError).param).toBe('vmRoot');
    }
    expect(calls).toEqual([]);
    expect(readFileSync(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(path.join(root, 'vm-c'))).toBe(true);
  });

  test('目录不在 VM 根目录下：VM 根目录经 .. 和目录联接解析后，<名字> 目录不在它下面时拒绝', async () => {
    // root2 是一个目录联接，指向 base/real；base/real/vm-d 是指向 base/other/vm-d 的联接。
    // 给的 vmRoot 是 base/x/../root2（经 ..，再经联接）。
    const { base } = vmTree();
    mkdirSync(path.join(base, 'real'));
    mkdirSync(path.join(base, 'x'));
    const other = path.join(base, 'other', 'vm-d');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, 'keep.txt'), 'keep');
    symlinkSync(path.join(base, 'real'), path.join(base, 'root2'), 'junction');
    symlinkSync(other, path.join(base, 'real', 'vm-d'), 'junction');
    const { run, calls } = fakeRunner();
    const vmRoot = `${path.join(base, 'x')}\\..\\root2`;
    await expect(removeVm('vm-d', vmRoot, { runner: run })).rejects.toMatchObject({ param: 'vmRoot' });
    expect(calls).toEqual([]);
    expect(existsSync(path.join(other, 'keep.txt'))).toBe(true);
  });

  test('VM 根目录本身经过联接、VM 目录确实在它下面：照常删除', async () => {
    const { base, dir } = vmTree();
    symlinkSync(path.join(base, 'root'), path.join(base, 'root-link'), 'junction');
    const { run } = fakeRunner();
    await removeVm('vm-a', path.join(base, 'root-link'), { runner: run });
    expect(existsSync(dir)).toBe(false);
  });

  test('runner 跑的时候 VM 目录被换成指向别处的联接：删之前再查一次，拒绝，别处的文件不动', async () => {
    for (const op of [removeVm, ejectSeed]) {
      const { base, root, dir } = vmTree();
      const elsewhere = path.join(base, 'elsewhere');
      mkdirSync(elsewhere);
      writeFileSync(path.join(elsewhere, 'seed.iso'), 'keep');
      writeFileSync(path.join(elsewhere, 'keep.txt'), 'keep');
      const { run } = fakeRunner(() => {
        renameSync(dir, path.join(base, 'moved-away'));
        symlinkSync(elsewhere, dir, 'junction');
        return null;
      });
      await expect(op('vm-a', root, { runner: run })).rejects.toMatchObject({ param: 'vmRoot' });
      expect(readFileSync(path.join(elsewhere, 'seed.iso'), 'utf8')).toBe('keep');
      expect(readFileSync(path.join(elsewhere, 'keep.txt'), 'utf8')).toBe('keep');
    }
  });

  test('runner 跑的时候 VM 根目录的联接改指向别处：两次定位不一致，拒绝，什么都不删', async () => {
    for (const op of [removeVm, ejectSeed]) {
      const { base, dir } = vmTree();
      const link = path.join(base, 'root-link');
      symlinkSync(path.join(base, 'root'), link, 'junction');
      const other = path.join(base, 'other', 'vm-a');
      mkdirSync(other, { recursive: true });
      writeFileSync(path.join(other, 'seed.iso'), 'keep');
      const { run } = fakeRunner(() => {
        rmdirSync(link);
        symlinkSync(path.join(base, 'other'), link, 'junction');
        return null;
      });
      await expect(op('vm-a', link, { runner: run })).rejects.toMatchObject({ param: 'vmRoot' });
      expect(readFileSync(path.join(other, 'seed.iso'), 'utf8')).toBe('keep');
      expect(existsSync(path.join(dir, 'seed.iso'))).toBe(true);
    }
  });

  test('VM 根目录不存在：以 vmRoot 参数错误失败，不调 runner', async () => {
    const { base } = vmTree();
    const { run, calls } = fakeRunner();
    await expect(removeVm('vm-a', path.join(base, 'nope'), { runner: run })).rejects.toMatchObject({ param: 'vmRoot' });
    expect(calls).toEqual([]);
  });

  test('ejectSeed：先清空 DVD 再删 seed.iso，留下其他文件；再弹一次也成功', async () => {
    const { root, dir } = vmTree();
    const { run, calls } = fakeRunner();
    await ejectSeed('vm-a', root, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['ejectSeed']);
    expect(existsSync(path.join(dir, 'seed.iso'))).toBe(false);
    expect(existsSync(path.join(dir, 'disk.vhdx'))).toBe(true);
    await ejectSeed('vm-a', root, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['ejectSeed', 'ejectSeed']);
  });

  test('ejectSeed：runner 失败（VM 不存在）时不删 seed', async () => {
    const { root, dir } = vmTree();
    const { run } = fakeRunner(() => {
      throw new HyperVOpError('ejectSeed', 'not_found', 'vm not found');
    });
    await expect(ejectSeed('vm-a', root, { runner: run })).rejects.toMatchObject({ code: 'not_found' });
    expect(existsSync(path.join(dir, 'seed.iso'))).toBe(true);
  });
});

describe('installNetwork、removeNetwork', () => {
  function netSetup(): { base: string; root: string; image: string } {
    const base = makeTempDir('vms-net');
    const root = path.join(base, 'vms');
    mkdirSync(root);
    const image = path.join(base, 'router.vhdx');
    writeFileSync(image, 'router');
    return { base, root, image };
  }
  const net = (root: string, image: string) => ({ switchName: 'moor-sw', routerName: 'moor-router', routerImage: image, vmRoot: root, relayPort: 7443 });

  test('交换机不存在：建交换机，再写 seed、建路由 VM；MAC 固定，seed 里有中转端口', async () => {
    const { root, image } = netSetup();
    let seedText = '';
    const { run, calls } = fakeRunner((op, params) => {
      if (op === 'getSwitch') return null;
      if (op === 'createRouterVm') seedText = readFileSync(params.seedPath as string).toString('latin1');
      return null;
    });
    const r = await installNetwork(net(root, image), { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['getSwitch', 'createSwitch', 'createRouterVm']);
    const macs = routerMacs('moor-router');
    expect(r).toEqual({ switchName: 'moor-sw', switchCreated: true, routerName: 'moor-router', ...macs });
    expect(calls[2]!.params).toEqual({
      name: 'moor-router',
      switchName: 'moor-sw',
      uplinkSwitch: 'Default Switch',
      baseImage: image,
      vmRoot: root,
      seedPath: path.win32.join(root, 'moor-router', 'seed.iso'),
      ...macs,
    });
    expect(calls[2]!.seedExisted).toBe(true);
    expect(seedText).toContain('RELAY_PORT=7443');
  });

  test('已有 Private 交换机：直接用，不再建', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner((op) => (op === 'getSwitch' ? { name: 'moor-sw', switchType: 'Private' } : null));
    const r = await installNetwork(net(root, image), { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['getSwitch', 'createRouterVm']);
    expect(r.switchCreated).toBe(false);
  });

  test('同名交换机不是 Private：以 exists 失败，不建路由 VM', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner((op) => (op === 'getSwitch' ? { name: 'moor-sw', switchType: 'Internal' } : null));
    await expect(installNetwork(net(root, image), { runner: run })).rejects.toMatchObject({ code: 'exists' });
    expect(calls.map((c) => c.op)).toEqual(['getSwitch']);
    expect(readdirSync(root)).toEqual([]);
  });

  test('建路由 VM 失败：删掉路由 VM 目录和这次建的交换机，抛原来的错误', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner((op) => {
      if (op === 'getSwitch') return null;
      if (op === 'createRouterVm') throw new HyperVOpError('createRouterVm', 'hyperv', 'boom');
      return null;
    });
    await expect(installNetwork(net(root, image), { runner: run })).rejects.toThrow(/boom/);
    expect(calls.map((c) => c.op)).toEqual(['getSwitch', 'createSwitch', 'createRouterVm', 'removeSwitch']);
    expect(readdirSync(root)).toEqual([]);
  });

  test('用已有交换机时建路由 VM 失败：不删交换机', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner((op) => {
      if (op === 'getSwitch') return { name: 'moor-sw', switchType: 'Private' };
      if (op === 'createRouterVm') throw new HyperVOpError('createRouterVm', 'hyperv', 'boom');
      return null;
    });
    await expect(installNetwork(net(root, image), { runner: run })).rejects.toThrow(/boom/);
    expect(calls.map((c) => c.op)).toEqual(['getSwitch', 'createRouterVm']);
  });

  test('参数不合格时不调 runner', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner();
    await expect(installNetwork({ ...net(root, image), relayPort: 0 }, { runner: run })).rejects.toMatchObject({ param: 'relayPort' });
    await expect(installNetwork({ ...net(root, image), switchName: 'Moor' }, { runner: run })).rejects.toMatchObject({ param: 'switchName' });
    await expect(installNetwork({ ...net(root, image), uplinkSwitch: 'a*' }, { runner: run })).rejects.toMatchObject({ param: 'uplinkSwitch' });
    expect(calls).toEqual([]);
  });

  test('removeNetwork：删路由 VM 和目录，再删交换机；keepSwitch 时留下交换机', async () => {
    const { root } = netSetup();
    mkdirSync(path.join(root, 'moor-router'));
    const { run, calls } = fakeRunner();
    await removeNetwork({ switchName: 'moor-sw', routerName: 'moor-router', vmRoot: root }, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['removeVm', 'removeSwitch']);
    expect(existsSync(path.join(root, 'moor-router'))).toBe(false);
    calls.length = 0;
    await removeNetwork({ switchName: 'moor-test-shared-sw', routerName: 'moor-router', vmRoot: root, keepSwitch: true }, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['removeVm']);
  });
});
