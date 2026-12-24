// 场景测试：host-infra / 重新构建镜像
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「重新构建镜像」（成功之后重新构建、失败之后重新构建、
//       正在构建、重新构建记审计）；design.md 决策 3（POST /admin/api/infra/image/rebuild：上次失败原样再构建，上次成功
//       infra.imageSalt 加 1 再构建、出新文件名的 agent 镜像；正在构建回 409 busy；旧镜像不删；之后新建的 VM 用新镜像）。
//
// 集成层：startTestManager({hyperv: {runner, build}}) 走真实的启动准备，stageRunner 可控（helpers.ts）。
// "以新镜像为父盘"按 hv.calls 里 createVm 的 baseImage 断言。审计按 audit-log 场景测试的读法（审计文件）。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { waitAudit } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import {
  agentImageFiles,
  fileSha,
  INFRA_TEST_TIMEOUT_MS,
  postVm,
  rebuild,
  startInfraEnv,
  waitFailed,
  waitHvCall,
  waitImage,
  waitReady,
} from './helpers.ts';
import type { InfraEnv, ReadyImage } from './helpers.ts';

let env: InfraEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

describe('host-infra / 重新构建镜像', () => {
  test(
    'host-infra / 重新构建镜像 / 成功之后重新构建',
    async () => {
      env = await startInfraEnv({ mode: 'succeed' });
      const { s, hv, cacheDir } = env;
      const before = await waitReady(s);
      const oldFile = path.join(cacheDir, before.agent.file);
      const oldSha = fileSha(oldFile);

      const res = await rebuild(s);
      expect(res.status, `error=${String(res.body?.error)}`).toBe(202);
      expect(res.body).toEqual({});

      const after = (await waitImage(
        s,
        (st) => st.state === 'ready' && st.agent.file !== before.agent.file,
        'ready（新的 agent 镜像）',
      )) as ReadyImage;
      // 缓存里多出一个文件名不同的 agent 镜像；原来的还在、内容没变
      expect(agentImageFiles(cacheDir)).toEqual([before.agent.file, after.agent.file].sort());
      expect(existsSync(oldFile), '原来的 agent 镜像还在').toBe(true);
      expect(fileSha(oldFile), '原来的 agent 镜像内容没变').toBe(oldSha);
      expect(existsSync(path.join(cacheDir, after.agent.file)), '新的 agent 镜像在缓存里').toBe(true);

      // 之后新建的 VM 以新镜像为父盘
      const created = await postVm(s, 'vm-new');
      expect(created.status, `error=${String(created.body?.error)}`).toBe(201);
      const call = await waitHvCall(hv, (c) => c.op === 'createVm', 'createVm');
      expect(typeof call.params['baseImage'], 'createVm 的 baseImage').toBe('string');
      expect(path.win32.basename(call.params['baseImage'] as string)).toBe(after.agent.file);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 重新构建镜像 / 失败之后重新构建',
    async () => {
      env = await startInfraEnv({ mode: 'fail' });
      const { s, stages } = env;
      await waitFailed(s);
      const callsBefore = stages.stages.length;

      stages.mode = 'succeed';
      const res = await rebuild(s);
      expect(res.status, `error=${String(res.body?.error)}`).toBe(202);
      await waitReady(s);
      expect(stages.stages.length, '前提：这次确实又构建了').toBeGreaterThan(callsBefore);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 重新构建镜像 / 正在构建',
    async () => {
      env = await startInfraEnv({ mode: 'hold' });
      const { s, stages } = env;
      await stages.stage(1);
      await waitImage(s, (st) => st.state === 'building', 'building');

      const res = await rebuild(s);
      expect(res.status, `error=${String(res.body?.error)}`).toBe(409);
      expect(res.body?.error).toBe('busy');
      expect(stages.stages.length, '没有启动第二次构建').toBe(1);

      // 放行之后整个过程只构建了一遍
      stages.releaseAll();
      await waitReady(s);
      expect(stages.stages.map((x) => x.spec.kind)).toEqual(['base', 'agent', 'router']);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 重新构建镜像 / 重新构建记审计',
    async () => {
      env = await startInfraEnv({ mode: 'succeed' });
      const { m, s } = env;
      await waitReady(s);

      const res = await rebuild(s);
      expect(res.status, `error=${String(res.body?.error)}`).toBe(202);

      const isRebuild = (r: Rec): boolean => r.cat === 'admin' && r.action === 'infra.image_rebuild';
      const recs = await waitAudit(m, (rs) => rs.some(isRebuild), 'infra.image_rebuild 的管理操作');
      const hits = recs.filter(isRebuild);
      expect(hits).toHaveLength(1);
      expect(hits[0]!.kind).toBe('admin');
      expect(hits[0]!.actor?.username).toBe('admin');
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
