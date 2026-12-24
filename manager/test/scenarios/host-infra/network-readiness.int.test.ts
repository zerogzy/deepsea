// 场景测试：host-infra / 没准备好时不能新建 VM / 网络没装好
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「没准备好时不能新建 VM」；design.md 决策 3（readiness()：
//       镜像 ready 且网络 ready 才是 ok，网络 installing 或 failed 时 network_not_ready；这时不建记录、不调用 Hyper-V 建 VM）。
// 同一需求的其余三个场景在 readiness.int.test.ts（第 9 组）。
//
// 集成层：startInfraEnv 走真实的启动准备。网络停在 installing 用假 Hyper-V 的 hold（停在 createRouterVm）；
// 放行后让这次 createRouterVm 以注入的错误失败，网络变为 failed。
import { afterEach, describe, expect, test } from 'vitest';
import { INFRA_TEST_TIMEOUT_MS, listVms, postVm, startInfraEnv, waitNetwork, waitNetworkFailed, waitReady, within } from './helpers.ts';
import type { InfraEnv } from './helpers.ts';
import type { FakeHyperVHold } from '../../../../packages/test-kit/src/index.ts';

let env: InfraEnv | undefined;
let held: FakeHyperVHold | undefined;
afterEach(async () => {
  // 停住的 Hyper-V 调用先放行，后台的网络安装才能结束，管理端才关得掉
  held?.release();
  held = undefined;
  await env?.stop();
  env = undefined;
});

describe('host-infra / 没准备好时不能新建 VM', () => {
  test(
    'host-infra / 没准备好时不能新建 VM / 网络没装好',
    async () => {
      env = await startInfraEnv({ mode: 'hold', existingSwitch: false });
      const { s, hv, stages } = env;
      held = hv.hold('createRouterVm');
      hv.failNext('createRouterVm', 'hyperv');
      stages.releaseAll();
      await waitReady(s);

      // 网络 installing：停在建路由 VM 这一步
      await within(held.reached, 'Hyper-V 收到 createRouterVm（网络在安装）');
      await waitNetwork(s, (st) => st.state === 'installing', 'installing');
      const r1 = await postVm(s, 'vm-a');
      expect(r1.status, `installing 时（error=${String(r1.body?.error)}）`).toBe(503);
      expect(r1.body?.error).toBe('network_not_ready');
      expect(await listVms(s), 'VM 列表里没有多出记录').toEqual([]);
      expect(hv.count('createVm'), '没有调用 Hyper-V 建 VM').toBe(0);

      // 网络 failed：放行后这次 createRouterVm 失败
      held.release();
      held = undefined;
      await waitNetworkFailed(s);
      const r2 = await postVm(s, 'vm-a');
      expect(r2.status, `failed 时（error=${String(r2.body?.error)}）`).toBe(503);
      expect(r2.body?.error).toBe('network_not_ready');
      expect(await listVms(s), 'VM 列表里没有多出记录').toEqual([]);
      expect(hv.count('createVm'), '没有调用 Hyper-V 建 VM').toBe(0);
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
