// 单元测试：对外 API 的流程（manager/src/hyperv/vms.ts，design.md 决策 3、5、8），用记录调用的假 runner，不启动 PowerShell。
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVOpError, HyperVParamError } from '../../src/hyperv/errors.ts';
import type { HyperVErrorCode } from '../../src/hyperv/errors.ts';
import { routerMacs } from '../../src/hyperv/router-config.ts';
import type { CreateVmParams, OpName } from '../../src/hyperv/validate.ts';
import { validateOpParams } from '../../src/hyperv/validate.ts';
import {
  classifyVmState,
  cleanupFailedCreate,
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

/**
 * 假 runner：记录调用；每次调用都按 OPS 表校验参数（和 runner.ps1 一样），再按 respond 回答。
 * 回答是 null 时按真模块的行为改：inspectVm 改成 not_found 错误（模块找不到 VM 时抛 not_found，不回 null），
 * listVms 改成空数组。
 */
function fakeRunner(respond: (op: OpName, params: Record<string, unknown>) => unknown = () => null): { run: OpRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: OpRunner = async (op, params) => {
    validateOpParams(op, params);
    calls.push({ op, params, seedExisted: typeof params.seedPath === 'string' && existsSync(params.seedPath) });
    const r = await respond(op, params);
    if (op === 'inspectVm' && r === null) throw new HyperVOpError('inspectVm', 'not_found', 'vm not found');
    if (op === 'listVms' && r === null) return [];
    return r;
  };
  return { run, calls };
}

/** listVms 的结果：一台叫 name、目录是 vmPath 的 VM。 */
function listed(vmPath: string, name = 'vm-a'): unknown[] {
  return [{ name, state: 'Off', path: vmPath }];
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
      managerUrl: 'wss://deepsea-manager:8443/agent',
      caPem,
      token: 'deepsea_at_vms-unit-token',
      switchName: 'deepsea-sw',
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
      switchName: 'deepsea-sw',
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
    const { run } = fakeRunner((op) => {
      if (op === 'createVm') throw new HyperVOpError('createVm', 'hyperv', 'boom');
      return null;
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

  // review.md「建 VM 失败后收拾的各种情况（第 2 轮）」
  describe('runner 失败后的收拾', () => {
    const fail = (code: HyperVErrorCode) => new HyperVOpError('createVm', code, `createVm failed with ${code}`);

    for (const code of ['exists', 'bad_param'] as const) {
      test(`runner 回 ${code}：只删目录，不查也不删 VM，抛原来的错误`, async () => {
        const { root, params } = setup();
        const original = fail(code);
        const { run, calls } = fakeRunner((op) => {
          if (op === 'createVm') throw original;
          return null;
        });
        expect(await createVm(params, { ...size, runner: run }).catch((e: unknown) => e)).toBe(original);
        expect(calls.map((c) => c.op)).toEqual(['createVm']);
        expect(readdirSync(root)).toEqual([]);
      });
    }

    for (const code of ['timeout', 'hyperv', 'permission'] as const) {
      test(`runner 回 ${code}、VM 已经建出来、路径就是这次的目录：删掉 VM 和目录，抛原来的错误`, async () => {
        const { root, params } = setup();
        const original = fail(code);
        const { run, calls } = fakeRunner((op) => {
          if (op === 'createVm') throw original;
          if (op === 'listVms') return listed(`${path.win32.join(root, 'VM-A')}\\`);
          return null;
        });
        expect(await createVm(params, { ...size, runner: run }).catch((e: unknown) => e)).toBe(original);
        expect(calls.map((c) => [c.op, c.params.name ?? c.params.prefix])).toEqual([
          ['createVm', 'vm-a'],
          ['listVms', 'vm-a'],
          ['removeVm', 'vm-a'],
        ]);
        expect(readdirSync(root)).toEqual([]);
      });
    }

    test('runner 超时、没有建出 VM（listVms 里没有这个名字）：只删目录', async () => {
      const { root, params } = setup();
      const { run, calls } = fakeRunner((op) => {
        if (op === 'createVm') throw fail('timeout');
        // 前缀相同、名字不同的 VM 不算
        if (op === 'listVms') return listed('D:\\other-vms\\vm-ab', 'vm-ab');
        return null;
      });
      await expect(createVm(params, { ...size, runner: run })).rejects.toMatchObject({ code: 'timeout' });
      expect(calls.map((c) => c.op)).toEqual(['createVm', 'listVms']);
      expect(readdirSync(root)).toEqual([]);
    });

    test('runner 超时、同名 VM 在别的目录：不是这次建的，不删它，只删目录', async () => {
      const { root, params } = setup();
      const lines: string[] = [];
      const { run, calls } = fakeRunner((op) => {
        if (op === 'createVm') throw fail('timeout');
        if (op === 'listVms') return listed('D:\\other-vms\\vm-a');
        return null;
      });
      await expect(createVm(params, { ...size, runner: run, log: (l) => lines.push(l) })).rejects.toMatchObject({ code: 'timeout' });
      expect(calls.map((c) => c.op)).toEqual(['createVm', 'listVms']);
      expect(readdirSync(root)).toEqual([]);
      expect(lines.some((l) => l.includes('left alone'))).toBe(true);
    });

    // 下面几种说不清这次的 VM 在不在，或者删 VM 失败了：VM 可能关着、不锁盘，删目录会留下没有盘的 VM（审查 R2-F-2）
    test('listVms 自己失败：保留目录，记一行日志，抛 runner 原来的错误', async () => {
      const { root, params } = setup();
      const original = fail('timeout');
      const lines: string[] = [];
      const { run, calls } = fakeRunner((op) => {
        if (op === 'createVm') throw original;
        if (op === 'listVms') throw new HyperVOpError('listVms', 'hyperv', 'list broke');
        return null;
      });
      expect(await createVm(params, { ...size, runner: run, log: (l) => lines.push(l) }).catch((e: unknown) => e)).toBe(original);
      expect(calls.map((c) => c.op)).toEqual(['createVm', 'listVms']);
      expect(readdirSync(root)).toEqual(['vm-a']);
      expect(readdirSync(path.join(root, 'vm-a'))).toEqual(['seed.iso']);
      expect(lines.some((l) => l.includes('the vm directory is kept') && l.includes('list broke'))).toBe(true);
    });

    test('listVms 回的形状不对：不当成"没有 VM"也不当成"是这次的"，不删 VM，保留目录，记日志', async () => {
      const shapes: unknown[] = [{ name: 'vm-a', path: 'x' }, [{ name: 'vm-a' }], [{ path: 'x' }], [null]];
      for (const shape of shapes) {
        const { root, params } = setup();
        const lines: string[] = [];
        const { run, calls } = fakeRunner((op) => {
          if (op === 'createVm') throw fail('hyperv');
          if (op === 'listVms') return shape;
          return null;
        });
        await expect(createVm(params, { ...size, runner: run, log: (l) => lines.push(l) })).rejects.toMatchObject({ code: 'hyperv' });
        expect(calls.map((c) => c.op), JSON.stringify(shape)).toEqual(['createVm', 'listVms']);
        expect(readdirSync(root)).toEqual(['vm-a']);
        expect(lines.some((l) => l.includes('unexpected result shape'))).toBe(true);
      }
    });

    test('同名的 VM 不止一台：说不清哪台是这次的，不删 VM，保留目录', async () => {
      const { root, params } = setup();
      const { run, calls } = fakeRunner((op) => {
        if (op === 'createVm') throw fail('timeout');
        if (op === 'listVms') return [...listed(path.win32.join(root, 'vm-a')), ...listed('D:\\other-vms\\vm-a')];
        return null;
      });
      await expect(createVm(params, { ...size, runner: run })).rejects.toMatchObject({ code: 'timeout' });
      expect(calls.map((c) => c.op)).toEqual(['createVm', 'listVms']);
      expect(readdirSync(root)).toEqual(['vm-a']);
    });

    test('removeVm 自己失败：保留目录（之后 removeVm 一次清掉 VM 和目录），记一行日志，抛 runner 原来的错误', async () => {
      const { root, params } = setup();
      const original = fail('timeout');
      const lines: string[] = [];
      const { run } = fakeRunner((op) => {
        if (op === 'createVm') throw original;
        if (op === 'listVms') return listed(path.win32.join(root, 'vm-a'));
        if (op === 'removeVm') throw new HyperVOpError('removeVm', 'hyperv', 'remove broke');
        return null;
      });
      expect(await createVm(params, { ...size, runner: run, log: (l) => lines.push(l) }).catch((e: unknown) => e)).toBe(original);
      expect(readdirSync(path.join(root, 'vm-a'))).toEqual(['seed.iso']);
      expect(lines.some((l) => l.includes('the vm directory is kept') && l.includes('remove broke'))).toBe(true);
    });

    // 审查 R3-H-3：mkdir 之后马上定位目录就失败（dirReal 为 undefined）时还没调 runner，VM 不可能是这次建的。
    // createVm 里 mkdir 和定位是同步连着的，插不进路径替换，所以直接测 cleanupFailedCreate
    test('mkdir 之后马上定位就失败：不查也不删 VM（同名 VM 正好在这次的目录也不删），不删目录，记日志', async () => {
      const { root } = setup();
      const dir = path.join(root, 'vm-a');
      mkdirSync(dir);
      const lines: string[] = [];
      const { run, calls } = fakeRunner((op) => (op === 'listVms' ? listed(path.win32.join(root, 'vm-a')) : null));
      const err = new HyperVParamError('vmRoot', 'the vm directory does not resolve to <vmRoot>\\<name>');
      await cleanupFailedCreate('createVm', 'vm-a', root, undefined, err, run, (l) => lines.push(l));
      expect(calls).toEqual([]);
      expect(existsSync(dir)).toBe(true);
      expect(lines.some((l) => l.includes('nothing is removed'))).toBe(true);
    });

    // 审查 R2-S-1：和 removeVm 一样，删目录之前再定位一次
    test('runner 跑的时候 VM 根目录的联接改指向别处：两次定位不一致，不删目录，别处的文件不动', async () => {
      const base = makeTempDir('vms-cleanup-link');
      const real = path.join(base, 'real');
      const other = path.join(base, 'other');
      mkdirSync(real);
      mkdirSync(path.join(other, 'vm-a'), { recursive: true });
      writeFileSync(path.join(other, 'vm-a', 'keep.txt'), 'keep');
      const link = path.join(base, 'root-link');
      symlinkSync(real, link, 'junction');
      const { params } = setup();
      const lines: string[] = [];
      const { run } = fakeRunner((op) => {
        if (op === 'createVm') {
          rmdirSync(link);
          symlinkSync(other, link, 'junction');
          throw fail('timeout');
        }
        return null;
      });
      await expect(createVm({ ...params, vmRoot: link }, { ...size, runner: run, log: (l) => lines.push(l) })).rejects.toMatchObject({
        code: 'timeout',
      });
      expect(readFileSync(path.join(other, 'vm-a', 'keep.txt'), 'utf8')).toBe('keep');
      expect(readdirSync(path.join(real, 'vm-a'))).toEqual(['seed.iso']);
      expect(lines.some((l) => l.includes('moved or is gone'))).toBe(true);
    });

    test('删目录失败（目录被别的进程占着）：只记日志，抛 runner 原来的错误', async () => {
      const { root, params } = setup();
      const original = fail('hyperv');
      const lines: string[] = [];
      let holder: ChildProcess | undefined;
      try {
        const { run } = fakeRunner(async (op) => {
          if (op === 'createVm') {
            // 以 VM 目录为当前目录起一个子进程：Windows 上它活着时这个目录删不掉。等它打印 ready 再失败
            const child = spawn(process.execPath, ['-e', 'console.log("ready"); setTimeout(() => {}, 60000)'], {
              cwd: path.win32.join(root, 'vm-a'),
              stdio: ['ignore', 'pipe', 'ignore'],
            });
            holder = child;
            await new Promise<void>((resolve, reject) => {
              child.stdout!.once('data', () => resolve());
              child.once('exit', () => reject(new Error('holder exited early')));
            });
            throw original;
          }
          return null;
        });
        expect(await createVm(params, { ...size, runner: run, log: (l) => lines.push(l) }).catch((e: unknown) => e)).toBe(original);
        expect(lines.some((l) => l.includes('cannot remove the vm directory'))).toBe(true);
        expect(existsSync(path.win32.join(root, 'vm-a')), '前提：目录确实没删掉').toBe(true);
      } finally {
        if (holder?.pid !== undefined) process.kill(holder.pid);
      }
    }, 30_000);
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
    expect(calls.map((c) => c.op)).toEqual(['listVms', 'removeVm']);
    expect(calls[0]!.params).toEqual({ prefix: 'vm-a' });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(root)).toBe(true);
    expect(readFileSync(image, 'utf8')).toBe('golden');
  });

  test('VM 和目录都不存在：照常调 runner，成功', async () => {
    const { root } = vmTree();
    const { run, calls } = fakeRunner((op) => (op === 'removeVm' ? { removed: false } : null));
    await removeVm('vm-b', root, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['listVms', 'removeVm']);
  });

  // 审查 R2-S-2：归属核对只用 listVms（Get-VM 的路径），不用会对每块盘调 Get-VHD 的 inspectVm
  test('盘文件已经不在（inspectVm 会失败）的 VM：removeVm、ejectSeed 照常做', async () => {
    for (const op of [removeVm, ejectSeed]) {
      const { root, dir } = vmTree();
      const { run, calls } = fakeRunner((o) => {
        if (o === 'inspectVm') throw new HyperVOpError('inspectVm', 'hyperv', 'Get-VHD: file not found');
        if (o === 'listVms') return listed(dir);
        return null;
      });
      await op('vm-a', root, { runner: run });
      expect(calls.map((c) => c.op)).toEqual(['listVms', op === removeVm ? 'removeVm' : 'ejectSeed']);
    }
  });

  test('同名 VM 不止一台：removeVm、ejectSeed 以 exists 失败，不调删除和弹出', async () => {
    for (const op of [removeVm, ejectSeed]) {
      const { root, dir } = vmTree();
      const { run, calls } = fakeRunner((o) => (o === 'listVms' ? [...listed(dir), ...listed('D:\\someone-else\\vm-a')] : null));
      await expect(op('vm-a', root, { runner: run })).rejects.toMatchObject({ code: 'exists' });
      expect(calls.map((c) => c.op)).toEqual(['listVms']);
      expect(readdirSync(dir).sort()).toEqual(['disk.vhdx', 'seed.iso']);
    }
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
      // 在 runner 删 VM、弹 seed 的那一步里换掉（之前的 listVms 照常回"没有"）
      const { run } = fakeRunner((o) => {
        if (o === 'removeVm' || o === 'ejectSeed') {
          renameSync(dir, path.join(base, 'moved-away'));
          symlinkSync(elsewhere, dir, 'junction');
        }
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
      const { run } = fakeRunner((o) => {
        if (o === 'removeVm' || o === 'ejectSeed') {
          rmdirSync(link);
          symlinkSync(path.join(base, 'other'), link, 'junction');
        }
        return null;
      });
      await expect(op('vm-a', link, { runner: run })).rejects.toMatchObject({ param: 'vmRoot' });
      expect(readFileSync(path.join(other, 'seed.iso'), 'utf8')).toBe('keep');
      expect(existsSync(path.join(dir, 'seed.iso'))).toBe(true);
    }
  });

  // 审查 A6：Hyper-V 允许重名，按名字找到的 VM 不在 <vmRoot>\<name> 就不是我们的
  test('同名 VM 在别的目录：removeVm、ejectSeed 以 exists 失败，不调删除和弹出，目录里的东西不动', async () => {
    for (const op of [removeVm, ejectSeed]) {
      const { root, dir } = vmTree();
      const { run, calls } = fakeRunner((o) => (o === 'listVms' ? listed('D:\\someone-else\\vm-a') : null));
      const err = await op('vm-a', root, { runner: run }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HyperVOpError);
      expect((err as HyperVOpError).code).toBe('exists');
      expect(calls.map((c) => c.op)).toEqual(['listVms']);
      expect(readdirSync(dir).sort()).toEqual(['disk.vhdx', 'seed.iso']);
    }
  });

  test('VM 就在 <vmRoot>\\<name>（大小写不同、结尾带反斜杠、或是 realpath 后的写法）：照常删除和弹出', async () => {
    const { base, root, dir } = vmTree();
    const link = path.join(base, 'root-link');
    symlinkSync(root, link, 'junction');
    // [给的 vmRoot, listVms 读回的路径]
    const cases: [string, string][] = [
      [root, `${path.win32.join(root, 'VM-A')}\\`],
      [link, path.win32.join(link, 'vm-a')],
      [link, path.win32.join(realpathSync.native(root), 'vm-a')],
    ];
    for (const [vmRoot, vmPath] of cases) {
      const { run, calls } = fakeRunner((o) => (o === 'listVms' ? listed(vmPath) : null));
      await ejectSeed('vm-a', vmRoot, { runner: run });
      expect(calls.map((c) => c.op), vmPath).toEqual(['listVms', 'ejectSeed']);
    }
    const { run, calls } = fakeRunner((o) => (o === 'listVms' ? listed(path.win32.join(realpathSync.native(root), 'vm-a')) : null));
    await removeVm('vm-a', link, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['listVms', 'removeVm']);
    expect(existsSync(dir)).toBe(false);
  });

  test('listVms 回的形状不对：removeVm、ejectSeed 以 hyperv 失败，什么都不动', async () => {
    for (const op of [removeVm, ejectSeed]) {
      const { root, dir } = vmTree();
      const { run, calls } = fakeRunner((o) => (o === 'listVms' ? [{ name: 'vm-a' }] : null));
      await expect(op('vm-a', root, { runner: run })).rejects.toMatchObject({ code: 'hyperv' });
      expect(calls.map((c) => c.op)).toEqual(['listVms']);
      expect(readdirSync(dir).sort()).toEqual(['disk.vhdx', 'seed.iso']);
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
    expect(calls.map((c) => c.op)).toEqual(['listVms', 'ejectSeed']);
    expect(existsSync(path.join(dir, 'seed.iso'))).toBe(false);
    expect(existsSync(path.join(dir, 'disk.vhdx'))).toBe(true);
    await ejectSeed('vm-a', root, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['listVms', 'ejectSeed', 'listVms', 'ejectSeed']);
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
  const net = (root: string, image: string) => ({ switchName: 'deepsea-sw', routerName: 'deepsea-router', routerImage: image, vmRoot: root, relayPort: 7443 });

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
    const macs = routerMacs('deepsea-router');
    expect(r).toEqual({ switchName: 'deepsea-sw', switchCreated: true, routerName: 'deepsea-router', ...macs });
    expect(calls[2]!.params).toEqual({
      name: 'deepsea-router',
      switchName: 'deepsea-sw',
      uplinkSwitch: 'Default Switch',
      baseImage: image,
      vmRoot: root,
      seedPath: path.win32.join(root, 'deepsea-router', 'seed.iso'),
      ...macs,
    });
    expect(calls[2]!.seedExisted).toBe(true);
    expect(seedText).toContain('RELAY_PORT=7443');
  });

  test('已有 Private 交换机：直接用，不再建', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner((op) => (op === 'getSwitch' ? { name: 'deepsea-sw', switchType: 'Private' } : null));
    const r = await installNetwork(net(root, image), { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['getSwitch', 'createRouterVm']);
    expect(r.switchCreated).toBe(false);
  });

  test('同名交换机不是 Private：以 exists 失败，不建路由 VM', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner((op) => (op === 'getSwitch' ? { name: 'deepsea-sw', switchType: 'Internal' } : null));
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
    // createRouterVm 以 hyperv 失败，路由 VM 可能已经建出来：先 listVms（这里回"没有"）
    expect(calls.map((c) => c.op)).toEqual(['getSwitch', 'createSwitch', 'createRouterVm', 'listVms', 'removeSwitch']);
    expect(readdirSync(root)).toEqual([]);
  });

  test('用已有交换机时建路由 VM 失败：不删交换机', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner((op) => {
      if (op === 'getSwitch') return { name: 'deepsea-sw', switchType: 'Private' };
      if (op === 'createRouterVm') throw new HyperVOpError('createRouterVm', 'hyperv', 'boom');
      return null;
    });
    await expect(installNetwork(net(root, image), { runner: run })).rejects.toThrow(/boom/);
    expect(calls.map((c) => c.op)).toEqual(['getSwitch', 'createRouterVm', 'listVms']);
  });

  test('参数不合格时不调 runner', async () => {
    const { root, image } = netSetup();
    const { run, calls } = fakeRunner();
    await expect(installNetwork({ ...net(root, image), relayPort: 0 }, { runner: run })).rejects.toMatchObject({ param: 'relayPort' });
    await expect(installNetwork({ ...net(root, image), switchName: 'DeepSea' }, { runner: run })).rejects.toMatchObject({ param: 'switchName' });
    await expect(installNetwork({ ...net(root, image), uplinkSwitch: 'a*' }, { runner: run })).rejects.toMatchObject({ param: 'uplinkSwitch' });
    expect(calls).toEqual([]);
  });

  test('removeNetwork：删路由 VM 和目录，再删交换机；keepSwitch 时留下交换机', async () => {
    const { root } = netSetup();
    mkdirSync(path.join(root, 'deepsea-router'));
    const { run, calls } = fakeRunner();
    await removeNetwork({ switchName: 'deepsea-sw', routerName: 'deepsea-router', vmRoot: root }, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['checkSwitchFree', 'listVms', 'removeVm', 'removeSwitch']);
    expect(calls[0]!.params).toEqual({ switchName: 'deepsea-sw', exceptVm: 'deepsea-router' });
    expect(existsSync(path.join(root, 'deepsea-router'))).toBe(false);
    calls.length = 0;
    await removeNetwork({ switchName: 'deepsea-test-shared-sw', routerName: 'deepsea-router', vmRoot: root, keepSwitch: true }, { runner: run });
    expect(calls.map((c) => c.op)).toEqual(['listVms', 'removeVm']);
  });

  // 审查 R2-F-3，review.md「removeNetwork 的各种情况」
  test('removeNetwork：交换机上还有别的 VM 的网卡（或查询失败）时什么都不动，路由 VM 和目录都还在', async () => {
    const errors = [
      new HyperVOpError('checkSwitchFree', 'exists', 'switch still has network adapters of other vms connected'),
      new HyperVOpError('checkSwitchFree', 'timeout', 'timed out'),
      new HyperVOpError('checkSwitchFree', 'hyperv', 'boom'),
    ];
    for (const original of errors) {
      const { root } = netSetup();
      mkdirSync(path.join(root, 'deepsea-router'));
      const { run, calls } = fakeRunner((op) => {
        if (op === 'checkSwitchFree') throw original;
        return null;
      });
      expect(await removeNetwork({ switchName: 'deepsea-sw', routerName: 'deepsea-router', vmRoot: root }, { runner: run }).catch((e: unknown) => e)).toBe(original);
      expect(calls.map((c) => c.op)).toEqual(['checkSwitchFree']);
      expect(existsSync(path.join(root, 'deepsea-router'))).toBe(true);
    }
  });

  test('removeNetwork：查过之后删交换机仍失败（中间又接上了 VM）：错误写明路由 VM 已经删了', async () => {
    const { root } = netSetup();
    mkdirSync(path.join(root, 'deepsea-router'));
    const { run, calls } = fakeRunner((op) => {
      if (op === 'removeSwitch') throw new HyperVOpError('removeSwitch', 'exists', 'switch still has network adapters connected', { exitCode: 1 });
      return null;
    });
    const err = await removeNetwork({ switchName: 'deepsea-sw', routerName: 'deepsea-router', vmRoot: root }, { runner: run }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('exists');
    expect((err as Error).message).toContain('the router vm was removed');
    // 审查 R3-H-5：和 installNetwork 一样带上原来的退出码
    expect((err as HyperVOpError).exitCode).toBe(1);
    expect(calls.map((c) => c.op)).toEqual(['checkSwitchFree', 'listVms', 'removeVm', 'removeSwitch']);
  });

  test('removeNetwork：参数不合格时不调 runner', async () => {
    const { base, root } = netSetup();
    const { run, calls } = fakeRunner();
    await expect(removeNetwork({ switchName: 'DeepSea', routerName: 'deepsea-router', vmRoot: root }, { runner: run })).rejects.toMatchObject({ param: 'switchName' });
    await expect(removeNetwork({ switchName: 'deepsea-sw', routerName: 'R', vmRoot: root }, { runner: run })).rejects.toMatchObject({ param: 'routerName' });
    await expect(removeNetwork({ switchName: 'deepsea-sw', routerName: 'deepsea-router', vmRoot: path.join(base, 'nope') }, { runner: run })).rejects.toMatchObject({
      param: 'vmRoot',
    });
    expect(calls).toEqual([]);
  });
});
