// 单元测试：对外 API 的流程（manager/src/hyperv/vms.ts，design.md 决策 3、5、8），用记录调用的假 runner，不启动 PowerShell。
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../src/hyperv/errors.ts';
import type { CreateVmParams, OpName } from '../../src/hyperv/validate.ts';
import { validateOpParams } from '../../src/hyperv/validate.ts';
import { createVm } from '../../src/hyperv/vms.ts';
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
