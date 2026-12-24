// 场景测试：hyperv-provider / Hyper-V 建不出来的规格先拒绝
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「Hyper-V 建不出来的规格先拒绝」；
//       design.md 决策 2（validateSpec：CPU 不超过 64 和宿主机的逻辑核数；内存是偶数；磁盘不超过 65536；
//       不合规时新建 VM 回 400 bad_spec 和 field，不建记录，不调用 Hyper-V）。
//
// 宿主机的逻辑核数用 startManager({hyperv: {logicalCpus}}) 注入。每个用例在拒绝之后再建一台恰好在边界上的，
// 确认拒绝的是这一项超限，不是什么都拒。
import { afterEach, describe, expect, test } from 'vitest';
import type { FakeHyperV } from '../../../../packages/test-kit/src/index.ts';
import { createVmApi, expectError, HV_TEST_TIMEOUT_MS, listVms, postVm, startHvEnv, waitCreated } from './helpers.ts';
import type { HvEnv, Spec } from './helpers.ts';

let env: HvEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

/** 新建被以 bad_spec 拒绝：400、field 对，列表没多出记录，Hyper-V 什么都没收到（建 VM 和查 VLAN 都没有）。 */
async function expectRejected(e: HvEnv, spec: Spec, field: string): Promise<void> {
  const before = await listVms(e.s);
  const callsBefore = e.hv.calls.length;
  const res = await postVm(e.s, 'vm-bad', spec);
  expectError(res, 400, 'bad_spec');
  expect(res.body.field).toBe(field);
  expect(await listVms(e.s)).toEqual(before);
  expect(e.m.store.vms.list().some((v) => v.name === 'vm-bad'), '数据库里没有 vm-bad').toBe(false);
  expect(e.hv.calls.slice(callsBefore).map((c) => c.op)).toEqual([]);
}

function createOps(hv: FakeHyperV): number {
  return hv.count('createVm');
}

describe('hyperv-provider / Hyper-V 建不出来的规格先拒绝', () => {
  test(
    'hyperv-provider / Hyper-V 建不出来的规格先拒绝 / 内存是奇数',
    async () => {
      env = await startHvEnv();
      await expectRejected(env, { memoryMiB: 4097 }, 'memoryMiB');
      expect(createOps(env.hv)).toBe(0);
      // 偶数照常能建
      await waitCreated(env.m, await createVmApi(env.s, 'vm-ok', { memoryMiB: 4098 }));
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / Hyper-V 建不出来的规格先拒绝 / CPU 超过宿主机的核数',
    async () => {
      env = await startHvEnv({ logicalCpus: 8 });
      await expectRejected(env, { cpuCount: 9 }, 'cpuCount');
      expect(createOps(env.hv)).toBe(0);
      // 正好等于逻辑核数照常能建
      await waitCreated(env.m, await createVmApi(env.s, 'vm-ok', { cpuCount: 8 }));
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / Hyper-V 建不出来的规格先拒绝 / 磁盘太大',
    async () => {
      env = await startHvEnv();
      await expectRejected(env, { diskGiB: 65537 }, 'diskGiB');
      expect(createOps(env.hv)).toBe(0);
      // 正好 65536 照常能建
      await waitCreated(env.m, await createVmApi(env.s, 'vm-ok', { diskGiB: 65536 }));
    },
    HV_TEST_TIMEOUT_MS,
  );
});
