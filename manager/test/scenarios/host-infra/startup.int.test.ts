// 场景测试：host-infra / 启动时准备镜像
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「启动时准备镜像」（缓存里已有镜像、没有镜像时自动构建、
//       构建失败、不在 git 检出里）；design.md 决策 3（镜像状态 checking → building {kind, phase, startedAt} →
//       ready {agent, router} 或 failed {error, at}；失败记告警 image_build_failed、不自动重试；
//       不在 git 检出里时 failed，错误写明"管理端要在 git 检出的仓库里运行"）。
//
// 集成层：startTestManager({hyperv: {runner, build}}) 走真实的启动准备，stageRunner 是可控的（见 helpers.ts）。
// "没有启动任何构建 VM"就是 stageRunner 没有再被调用（构建 VM 只由它启动）。
// "第二阶段"指 P3a 构建的第 2 阶段：agent 镜像（第 1 阶段是 base，router 在 agent 之后）。
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import {
  alerts,
  CLAUDE_VERSION,
  expectIsoBetween,
  imageState,
  INFRA_TEST_TIMEOUT_MS,
  NO_RETRY_OBSERVE_MS,
  sleep,
  startInfraEnv,
  waitFailed,
  waitImage,
  waitReady,
} from './helpers.ts';
import type { BuildingImage, InfraEnv } from './helpers.ts';

let env: InfraEnv | undefined;
let extraDirs: string[] = [];
afterEach(async () => {
  try {
    await env?.stop();
  } finally {
    env = undefined;
    for (const d of extraDirs) rmSync(d, { recursive: true, force: true });
    extraDirs = [];
  }
});

describe('host-infra / 启动时准备镜像', () => {
  test(
    'host-infra / 启动时准备镜像 / 缓存里已有镜像',
    async () => {
      const t0 = Date.now();
      // 第一次启动：缓存是空的，假构建自动成功，把两个镜像放进 <数据目录>\images
      env = await startInfraEnv({ mode: 'succeed' });
      const first = await waitReady(env.s);
      const built = env.stages.stages.length;
      expect(env.stages.stages.map((s) => s.spec.kind), '前提：第一次真的构建了').toEqual(['base', 'agent', 'router']);

      // 重启：缓存里已有当前输入对应的两个镜像
      const s2 = await env.restart();
      const st = await waitReady(s2);
      expect(env.stages.stages.length, '重启后不应启动任何构建 VM').toBe(built);
      expect(st.agent.file, '用的是缓存里那个 agent 镜像').toBe(first.agent.file);
      expect(st.router.file, '用的是缓存里那个路由镜像').toBe(first.router.file);
      expect(st.agent.claudeVersion).toBe(CLAUDE_VERSION);
      expectIsoBetween(st.agent.builtAt, t0, 'agent.builtAt');
      expect(existsSync(path.join(env.cacheDir, st.agent.file)), 'agent 镜像在缓存目录里').toBe(true);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备镜像 / 没有镜像时自动构建',
    async () => {
      const t0 = Date.now();
      env = await startInfraEnv({ mode: 'hold' });
      const { m, s, stages } = env;

      // 第 1 阶段（base）停住：构建没有挡住后台（startInfraEnv 已登录过一次，这里再登录一次）
      const base = await stages.stage(1);
      expect(base.spec.kind).toBe('base');
      await m.adminSession();
      const b1 = (await waitImage(s, (st) => st.state === 'building', 'building')) as BuildingImage;
      expect(b1.kind, '在构建 base').toBe('base');
      expect(b1.phase, 'base 的 stageRunner 在跑时阶段是 install').toBe('install');
      expectIsoBetween(b1.startedAt, t0, 'startedAt');

      // 第 2 阶段（agent）停住
      base.succeed();
      const agent = await stages.stage(2);
      expect(agent.spec.kind).toBe('agent');
      const b2 = (await waitImage(s, (st) => st.state === 'building' && st.kind === 'agent', 'building agent')) as BuildingImage;
      expect(b2.phase, 'agent 的 stageRunner 在跑时阶段是 provision').toBe('provision');
      expectIsoBetween(b2.startedAt, t0, 'startedAt');

      stages.releaseAll();
      const ready = await waitReady(s);
      expect(stages.stages.map((x) => x.spec.kind)).toEqual(['base', 'agent', 'router']);
      expect(ready.agent.file).toMatch(/^agent-[0-9a-f]+\.vhdx$/);
      expect(ready.router.file).toMatch(/^router-[0-9a-f]+\.vhdx$/);
      expect(ready.agent.claudeVersion).toBe(CLAUDE_VERSION);
      expect(ready.router.claudeVersion).toBeNull();
      expectIsoBetween(ready.agent.builtAt, t0, 'agent.builtAt');
      expectIsoBetween(ready.router.builtAt, t0, 'router.builtAt');
      expect(typeof ready.agent.hash === 'string' && ready.agent.hash.length > 0, 'agent.hash').toBe(true);
      expect(existsSync(path.join(env.cacheDir, ready.agent.file)), 'agent 镜像在缓存目录里').toBe(true);
      expect(existsSync(path.join(env.cacheDir, ready.router.file)), '路由镜像在缓存目录里').toBe(true);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备镜像 / 构建失败',
    async () => {
      const t0 = Date.now();
      env = await startInfraEnv({ mode: 'hold' });
      const { s, stages } = env;
      (await stages.stage(1)).succeed();
      const agent = await stages.stage(2);
      expect(agent.spec.kind, '前提：第二阶段是 agent').toBe('agent');
      agent.fail();

      const failed = await waitFailed(s);
      expect(typeof failed.error === 'string' && failed.error.length > 0, `error=${String(failed.error)}`).toBe(true);
      expectIsoBetween(failed.at, t0, 'at');

      const got = (await alerts(s)).filter((a) => a.kind === 'image_build_failed');
      expect(got, '告警列表里有一条 image_build_failed').toHaveLength(1);

      // 不自动重试：一段时间里 stageRunner 没有再被调用，状态仍是 failed
      await sleep(NO_RETRY_OBSERVE_MS);
      expect(stages.stages.map((x) => x.spec.kind), '管理端没有自己再构建一次').toEqual(['base', 'agent']);
      expect((await imageState(s)).state).toBe('failed');
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备镜像 / 不在 git 检出里',
    async () => {
      const repoRoot = makeTempDir('hostinfra-notgit');
      extraDirs.push(repoRoot);
      // 前提：这个目录不在任何 git 检出里
      let inside = true;
      try {
        execFileSync('git', ['-C', repoRoot, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
      } catch {
        inside = false;
      }
      expect(inside, `前提：${repoRoot} 不在 git 检出里`).toBe(false);

      env = await startInfraEnv({ mode: 'succeed', repoRoot });
      const failed = await waitFailed(env.s);
      expect(failed.error).toContain('管理端要在 git 检出的仓库里运行');
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
