// 场景测试：hyperv-provider / 销毁是幂等的
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「销毁是幂等的」；
//       design.md 决策 2（destroy 调 P3a 的 removeVm(name, vmRoot)，VM 不在算成功；providerData 为空（create 没成功）时
//       按 deepsea-<vmId> 删）。
//
// "被人手动删掉"用假 Hyper-V 的 dropVm；"建到一半失败、Hyper-V 上留下了 deepsea-<vmId>"用 failNext('createVm', 'hyperv')
// 让建失败（假 runner 在改状态之前失败，什么都没留下），再用 addVm 在 <vmRoot>\deepsea-<vmId> 放一台同名的 VM 模拟留下的。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createVmApi, destroyVm, getVm, HV_TEST_TIMEOUT_MS, startHvEnv, vmNameOf, waitCreated, waitCreateFailed } from './helpers.ts';
import type { HvEnv } from './helpers.ts';

let env: HvEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

describe('hyperv-provider / 销毁是幂等的', () => {
  test(
    'hyperv-provider / 销毁是幂等的 / VM 已经不在',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const vmId = await createVmApi(s, 'vm-a');
      await waitCreated(m, vmId);
      const name = vmNameOf(vmId);
      hv.dropVm(name);
      expect(hv.vm(name), '前提：Hyper-V 上已经没有这台').toBeUndefined();

      const res = await destroyVm(s, vmId, 'vm-a');
      expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
      expect(res.body.state).toBe('destroyed');
      expect((await getVm(s, vmId)).state).toBe('destroyed');
      expect(hv.calls.filter((c) => c.op === 'removeVm').map((c) => c.params['name'])).toEqual([name]);
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / 销毁是幂等的 / 建到一半失败的 VM',
    async () => {
      env = await startHvEnv();
      const { m, s, hv, vmRoot } = env;
      hv.failNext('createVm', 'hyperv');
      const vmId = await createVmApi(s, 'vm-a');
      await waitCreateFailed(m, vmId);
      expect(m.store.vms.get(vmId)!.providerData, '前提：没有保存数据').toBeNull();
      const name = vmNameOf(vmId);
      hv.addVm({ name, path: path.win32.join(vmRoot, name), state: 'Off' });

      const res = await destroyVm(s, vmId, 'vm-a');
      expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
      expect(res.body.state).toBe('destroyed');
      expect((await getVm(s, vmId)).state).toBe('destroyed');
      expect(hv.vm(name), 'Hyper-V 上的 deepsea-<vmId> 被删掉').toBeUndefined();
      expect(hv.calls.filter((c) => c.op === 'removeVm').map((c) => c.params['name'])).toEqual([name]);
    },
    HV_TEST_TIMEOUT_MS,
  );
});
