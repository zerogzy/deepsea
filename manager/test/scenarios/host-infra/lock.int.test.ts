// 场景测试：host-infra / 同一个镜像缓存同一时间只构建一次
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「同一个镜像缓存同一时间只构建一次」（另一个进程在构建、
//       锁是上次留下的）；design.md 决策 3（缓存目录里的 build.lock 写着 PID；锁着的进程还在时不构建、failed、错误里有
//       那个 PID；不在了就接管；构建结束删锁）。
//
// 集成层。锁要在管理端启动前就在 <数据目录>\images 里，而测试管理端的数据目录在启动时才建出来，所以先起一次让
// 构建失败（缓存里没有镜像、仍"需要构建"），写好锁再 restart（同一个数据目录、同一份 hyperv 选项）。
// 进程在不在由注入的 pidAlive 判定：别的进程号用一个固定的假值，不依赖本机实际有哪些进程。
// 管理端和测试在同一个进程里，"管理端自己的进程号"就是 process.pid。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, test } from 'vitest';
import { agentImageFiles, INFRA_TEST_TIMEOUT_MS, lockPath, startInfraEnv, waitFailed, waitReady } from './helpers.ts';
import type { InfraEnv } from './helpers.ts';

/** 假的"另一个还活着的进程"。 */
const OTHER_PID = 999_999;
/** 假的"已经不存在的进程"。 */
const STALE_PID = 999_998;

let env: InfraEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

/** 起管理端并让第一次构建失败（缓存里没有镜像），返回 env。 */
async function startWithEmptyCache(pidAlive: (pid: number) => boolean): Promise<InfraEnv> {
  const e = await startInfraEnv({ mode: 'fail', pidAlive });
  await waitFailed(e.s);
  expect(agentImageFiles(e.cacheDir), '前提：缓存里没有 agent 镜像').toEqual([]);
  return e;
}

function writeLock(cacheDir: string, pid: number): void {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(lockPath(cacheDir), String(pid));
}

describe('host-infra / 同一个镜像缓存同一时间只构建一次', () => {
  test(
    'host-infra / 同一个镜像缓存同一时间只构建一次 / 另一个进程在构建',
    async () => {
      env = await startWithEmptyCache((pid) => pid === OTHER_PID);
      const { stages, cacheDir } = env;
      writeLock(cacheDir, OTHER_PID);
      const before = stages.stages.length;
      stages.mode = 'succeed';

      const s2 = await env.restart();
      const failed = await waitFailed(s2);
      expect(failed.error, '错误信息里有占着锁的进程号').toContain(String(OTHER_PID));
      expect(stages.stages.length, '没有启动构建 VM').toBe(before);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 同一个镜像缓存同一时间只构建一次 / 锁是上次留下的',
    async () => {
      env = await startWithEmptyCache(() => false);
      const { stages, cacheDir } = env;
      writeLock(cacheDir, STALE_PID);
      const before = stages.stages.length;
      stages.mode = 'hold';

      const s2 = await env.restart();
      // 照常构建：stageRunner 又被调用了；这时锁里是管理端自己的进程号
      const held = await stages.stage(before + 1);
      expect(held.spec.kind).toBe('base');
      expect(existsSync(lockPath(cacheDir)), '构建期间有锁').toBe(true);
      expect(readFileSync(lockPath(cacheDir), 'utf8').trim()).toBe(String(process.pid));

      stages.releaseAll();
      await waitReady(s2);
      expect(existsSync(lockPath(cacheDir)), '构建结束后锁被删掉').toBe(false);
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
