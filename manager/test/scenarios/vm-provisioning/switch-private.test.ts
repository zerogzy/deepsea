// 场景测试：vm-provisioning / 接交换机之前确认它是 Private
// 依据：openspec/changes/p3b-vm-access/specs/vm-provisioning/spec.md「接交换机之前确认它是 Private」（ADDED）的两个场景
//       「交换机不是 Private」「交换机是 Private」；design.md 决策 14 的 R4-S-1
//       （createVm 接的交换机不是 Private 时以 exists 失败，不建 VM）。
//
// 用 test-kit 的假 Hyper-V（它照 DeepSeaHyperV.psm1 的行为）。准备方式同 params.test.ts：临时 vmRoot、假黄金镜像、
// imageVirtualSizeBytes 返回 10 GiB。真实 Hyper-V 上的同一场景在 provisioning.e2e.test.ts。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createFakeHyperV, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { FakeHyperV } from '../../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../../src/hyperv/errors.ts';
import type { CreateVmParams } from '../../../src/hyperv/validate.ts';
import { createVm } from '../../../src/hyperv/vms.ts';
import { generateCa } from '../../../src/tls.ts';

const GiB = 1024 * 1024 * 1024;
const IMAGE_SIZE_BYTES = 10 * GiB;
const VM = 'deepsea-test-vm';
const SWITCH = 'deepsea-test-sw';

let caPem = '';
beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

let hv: FakeHyperV;
let vmRoot = '';
let baseImage = '';

beforeEach(() => {
  hv = createFakeHyperV();
  const root = makeTempDir('swprivate');
  vmRoot = path.join(root, 'vms');
  mkdirSync(vmRoot);
  const imageDir = path.join(root, 'images');
  mkdirSync(imageDir);
  baseImage = path.join(imageDir, 'agent-test.vhdx');
  writeFileSync(baseImage, 'not a real vhdx');
});

function params(): CreateVmParams {
  return {
    name: VM,
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 100,
    managerUrl: 'wss://deepsea-manager:8443/agent',
    caPem,
    token: 'deepsea_at_validtoken0123456789',
    switchName: SWITCH,
    baseImage,
    vmRoot,
  };
}

const options = () => ({ runner: hv.runner, imageVirtualSizeBytes: (_imagePath: string) => IMAGE_SIZE_BYTES });

describe('vm-provisioning / 接交换机之前确认它是 Private / 交换机不是 Private', () => {
  test.each(['Internal', 'External'])('%s 类型的交换机：以 exists 失败，没有建出 VM，没有留下 VM 目录', async (switchType) => {
    hv.addSwitch(SWITCH, switchType);
    expect(hv.switches.map((s) => s.switchType), '前提：只有这一个交换机，类型是 ' + switchType).toEqual([switchType]);

    const err = await createVm(params(), options()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err, 'creating a vm on a non-private switch should fail').toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('exists');
    expect(hv.vm(VM)).toBeUndefined();
    expect(hv.vms).toHaveLength(0);
    expect(existsSync(path.join(vmRoot, VM))).toBe(false);
  });
});

describe('vm-provisioning / 接交换机之前确认它是 Private / 交换机是 Private', () => {
  test('Private 交换机：VM 建成，网卡接在这个交换机上', async () => {
    hv.addSwitch(SWITCH, 'Private');
    await createVm(params(), options());
    const vm = hv.vm(VM);
    expect(vm).toBeDefined();
    expect(vm!.adapters.length).toBeGreaterThan(0);
    for (const a of vm!.adapters) expect(a.switchName).toBe(SWITCH);
    expect(existsSync(path.join(vmRoot, VM))).toBe(true);
  });
});
