// 场景测试：host-infra / 没准备好时不能新建 VM（镜像在构建、镜像构建失败、都就绪以后）
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「没准备好时不能新建 VM」；design.md 决策 3（readiness()：
//       镜像 building 时 image_building、failed 时 image_failed；这时不建记录、不调用 Hyper-V）。
// 「网络没装好」在第 10 组测（network-readiness.int.test.ts）。第 10 组接上网络之后，「都就绪以后」要等镜像和网络都 ready。
//
// 集成层：startTestManager({hyperv: {runner, build}}) 走真实的启动准备，stageRunner 可控（helpers.ts）。
import { afterEach, describe, expect, test } from 'vitest';
import { INFRA_TEST_TIMEOUT_MS, listVms, postVm, startInfraEnv, waitFailed, waitImage, waitNetworkReady, waitReady } from './helpers.ts';
import type { InfraEnv } from './helpers.ts';

let env: InfraEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

describe('host-infra / 没准备好时不能新建 VM', () => {
  test(
    'host-infra / 没准备好时不能新建 VM / 镜像在构建',
    async () => {
      env = await startInfraEnv({ mode: 'hold' });
      const { s, hv, stages } = env;
      await stages.stage(1);
      await waitImage(s, (st) => st.state === 'building', 'building');

      const res = await postVm(s, 'vm-a');
      expect(res.status, `error=${String(res.body?.error)}`).toBe(503);
      expect(res.body?.error).toBe('image_building');
      expect(await listVms(s), 'VM 列表里没有多出记录').toEqual([]);
      expect(hv.count('createVm'), '没有调用 Hyper-V 建 VM').toBe(0);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 没准备好时不能新建 VM / 镜像构建失败',
    async () => {
      env = await startInfraEnv({ mode: 'fail' });
      const { s, hv } = env;
      await waitFailed(s);

      const res = await postVm(s, 'vm-a');
      expect(res.status, `error=${String(res.body?.error)}`).toBe(503);
      expect(res.body?.error).toBe('image_failed');
      expect(await listVms(s), 'VM 列表里没有多出记录').toEqual([]);
      expect(hv.count('createVm'), '没有调用 Hyper-V 建 VM').toBe(0);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 没准备好时不能新建 VM / 都就绪以后',
    async () => {
      env = await startInfraEnv({ mode: 'succeed' });
      const { s } = env;
      await waitReady(s);
      await waitNetworkReady(s);

      const res = await postVm(s, 'vm-a');
      expect(res.status, `error=${String(res.body?.error)}`).toBe(201);
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
