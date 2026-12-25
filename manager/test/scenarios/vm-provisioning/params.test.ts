// 场景测试：vm-provisioning / 建 VM 的参数先校验
// 依据：openspec/changes/p3a-vm-infra/specs/vm-provisioning/spec.md「建 VM 的参数先校验」；
//       design.md 决策 2（错误码 bad_param，token 不进错误信息）、决策 3（参数规则）。
//
// 用注入的假 runner 代替 PowerShell：断言"没有启动任何 PowerShell 进程"就是断言假 runner 一次也没被调用，
// 规格里"已有的 VM 一台不少"也由此保证（没有发生任何 Hyper-V 操作）。
// 除了被测的那一项，其余参数都给合法的值。
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { HyperVParamError } from '../../../src/hyperv/errors.ts';
import type { CreateVmParams, OpName } from '../../../src/hyperv/validate.ts';
import { createVm } from '../../../src/hyperv/vms.ts';
import type { OpRunner } from '../../../src/hyperv/vms.ts';
import { generateCa } from '../../../src/tls.ts';

const GiB = 1024 * 1024 * 1024;
/** 假黄金镜像的虚拟大小：10 GiB，diskGiB 给 40，满足"不小于镜像虚拟大小"。 */
const IMAGE_SIZE_BYTES = 10 * GiB;

let caPem = '';
beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

interface RunnerCall {
  op: OpName;
  params: Record<string, unknown>;
}

let calls: RunnerCall[] = [];
/** 假 runner：只记录调用。参数校验失败时它不该被调用。 */
const runner: OpRunner = async (op, params) => {
  calls.push({ op, params });
  return {};
};

let vmRoot = '';
let baseImage = '';
/** vmRoot 建好时就有的条目（pid 文件、镜像目录），用来确认之后没有多出 VM 目录。 */
let initialEntries: string[] = [];

beforeEach(() => {
  calls = [];
  const root = makeTempDir('vmparams');
  vmRoot = path.join(root, 'vms');
  mkdirSync(vmRoot);
  const imageDir = path.join(root, 'images');
  mkdirSync(imageDir);
  baseImage = path.join(imageDir, 'agent-test.vhdx');
  writeFileSync(baseImage, 'not a real vhdx');
  initialEntries = readdirSync(vmRoot).sort();
});

/** 一组合法的建 VM 参数，overrides 只替换被测的那一项。 */
function validParams(overrides: Partial<CreateVmParams> = {}): CreateVmParams {
  return {
    name: 'deepsea-test-vm',
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 100,
    managerUrl: 'wss://deepsea-manager:8443/agent',
    caPem,
    token: 'deepsea_at_validtoken0123456789',
    switchName: 'deepsea-test-sw',
    baseImage,
    vmRoot,
    ...overrides,
  };
}

const options = () => ({ runner, imageVirtualSizeBytes: (_imagePath: string) => IMAGE_SIZE_BYTES });

/** 调 createVm，期望它以 HyperVParamError 失败，返回这个错误。 */
async function expectParamError(params: CreateVmParams): Promise<HyperVParamError> {
  let caught: unknown;
  try {
    await createVm(params, options());
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HyperVParamError);
  return caught as HyperVParamError;
}

/** 参数错误时：没有调用 runner（没有启动 PowerShell、没有 Hyper-V 操作），vmRoot 下没有多出任何文件或目录。 */
function expectNothingHappened(): void {
  expect(calls).toEqual([]);
  expect(readdirSync(vmRoot).sort()).toEqual(initialEntries);
}

describe('vm-provisioning / 建 VM 的参数先校验 / 名字里带 PowerShell 特殊字符', () => {
  test("名字 x'; Remove-VM -Name * -Force; ' 以参数错误失败，指出是名字，没有启动 PowerShell", async () => {
    const err = await expectParamError(validParams({ name: "x'; Remove-VM -Name * -Force; '" }));
    expect(err.code).toBe('bad_param');
    expect(err.param).toBe('name');
    expect(err.message).toContain('name');
    expectNothingHappened();
  });
});

describe('vm-provisioning / 建 VM 的参数先校验 / VLAN 号越界', () => {
  for (const vlan of [1, 4095]) {
    test(`VLAN 号 ${vlan} 以参数错误失败，指出是 VLAN 号`, async () => {
      const err = await expectParamError(validParams({ vlan }));
      expect(err.code).toBe('bad_param');
      expect(err.param).toBe('vlan');
      expect(err.message).toContain('vlan');
      expectNothingHappened();
    });
  }
});

describe('vm-provisioning / 建 VM 的参数先校验 / 错误信息不回显 token', () => {
  test('含空白的 token 以参数错误失败，错误里没有 token 的任何部分', async () => {
    const token = 'deepsea_at_SECRETPART1 SECRETPART2\tSECRETPART3';
    const parts = token.split(/\s+/).filter((p) => p.length > 0);
    // 先确认拆分得到了要查的几段，免得空数组让下面的断言形同虚设
    expect(parts).toEqual(['deepsea_at_SECRETPART1', 'SECRETPART2', 'SECRETPART3']);

    const err = await expectParamError(validParams({ token }));
    expect(err.code).toBe('bad_param');
    expect(err.param).toBe('token');
    expect(err.message).toContain('token');

    // 错误对外可见的所有文本：message、toString、stack、rule 字段，以及序列化出的自有属性
    const texts = [err.message, String(err), err.stack ?? '', err.rule, JSON.stringify(err)];
    for (const text of texts) {
      expect(text).not.toContain(token);
      for (const part of parts) expect(text).not.toContain(part);
    }
    expectNothingHappened();
  });
});
