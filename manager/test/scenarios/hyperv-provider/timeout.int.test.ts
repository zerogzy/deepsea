// 场景测试：hyperv-provider / Hyper-V 操作到期没有结果时按失败处理
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「Hyper-V 操作到期没有结果时按失败处理」；
//       design.md 决策 2「期限」（适配层不另加超时，靠 P3a runner 的 OP_TIMEOUTS_MS；到期以 HyperVOpError('timeout') 失败，
//       和别的错误一样往上抛：新建标 provider_error，重启回 restart_failed，销毁回 destroy_failed，销毁可以重试）。
//
// 超时用假 runner 的 failNext(op, 'timeout') 注入（runner 到期后的样子），不真的等几分钟。
import { afterEach, describe, expect, test } from 'vitest';
import {
  createVmApi,
  destroyVm,
  expectError,
  getVm,
  HV_TEST_TIMEOUT_MS,
  startHvEnv,
  vmNameOf,
  waitCreated,
  waitCreateFailed,
} from './helpers.ts';
import type { HvEnv } from './helpers.ts';

let env: HvEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

describe('hyperv-provider / Hyper-V 操作到期没有结果时按失败处理', () => {
  test(
    'hyperv-provider / Hyper-V 操作到期没有结果时按失败处理 / 建 VM 超时',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      hv.failNext('createVm', 'timeout');
      const a = await createVmApi(s, 'vm-a');
      await waitCreateFailed(m, a);
      expect((await getVm(s, a)).createFailed).toBe('provider_error');

      // 之后新建另一台成功
      const b = await createVmApi(s, 'vm-b');
      const pd = await waitCreated(m, b);
      expect(pd.name).toBe(vmNameOf(b));
      expect(hv.vm(vmNameOf(b))?.state).toBe('Running');
      expect((await getVm(s, b)).createFailed).toBeNull();
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / Hyper-V 操作到期没有结果时按失败处理 / 重启超时',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const vmId = await createVmApi(s, 'vm-a');
      await waitCreated(m, vmId);
      const name = vmNameOf(vmId);
      hv.failNext('restartVm', 'timeout');

      expectError(await s.post(`/admin/api/vms/${vmId}/restart`), 502, 'restart_failed', '第一次重启');
      expect(hv.count('restartVm')).toBe(1);

      const again = await s.post(`/admin/api/vms/${vmId}/restart`);
      expect(again.status, `第二次重启（error=${String(again.body?.error)}）`).toBe(200);
      // Hyper-V 收到了第二次重启
      const restarts = hv.calls.filter((c) => c.op === 'restartVm');
      expect(restarts.map((c) => c.params['name'])).toEqual([name, name]);
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / Hyper-V 操作到期没有结果时按失败处理 / 销毁超时',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const vmId = await createVmApi(s, 'vm-a');
      await waitCreated(m, vmId);
      const name = vmNameOf(vmId);
      hv.failNext('removeVm', 'timeout');

      expectError(await destroyVm(s, vmId, 'vm-a'), 502, 'destroy_failed', '第一次销毁');
      expect((await getVm(s, vmId)).state).not.toBe('destroyed');
      expect(hv.vm(name), '超时那次没删掉').toBeDefined();

      const again = await destroyVm(s, vmId, 'vm-a');
      expect(again.status, `第二次销毁（error=${String(again.body?.error)}）`).toBe(200);
      expect(again.body.state).toBe('destroyed');
      expect((await getVm(s, vmId)).state).toBe('destroyed');
      expect(hv.vm(name)).toBeUndefined();
      expect(hv.count('removeVm')).toBe(2);
    },
    HV_TEST_TIMEOUT_MS,
  );
});
