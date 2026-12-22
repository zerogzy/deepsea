// 场景测试（Linux 专有）：cli-client / 流式执行命令 / 按 Ctrl+C
// 依据：specs/cli-client/spec.md「流式执行命令」；design.md 决策 14（SIGINT 时取消流，等 ERROR 到达（最多 5 秒）后以 130 退出）、
// 决策 5（取消时向整个进程组发 SIGKILL）。
// Linux 专有：要向 CLI 发真实的 SIGINT（Windows 上 child.kill('SIGINT') 直接结束进程），并在 /proc 里按 PID 查远端的 sleep。
// 由 pnpm test:vm 在开发 VM 里跑。
//
// 找进程的方法沿用 agent/test/scenarios/proc-helpers.ts：命令前面 export 一个只属于本测试的标记环境变量，
// sleep 继承它，测试扫描 /proc/<pid>/environ 只认带这个标记的进程，不碰别人的进程。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import {
  killMarked,
  liveMarked,
  markPrefix,
  newMarker,
  waitMarkedCount,
  waitMarkedGone,
} from '../../../../../agent/test/scenarios/proc-helpers.ts';
import { Cleanups, runCli, setup, sleep } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(async () => {
  await cleanups.run();
  killMarked();
});

describe('cli-client / 流式执行命令 / 按 Ctrl+C', () => {
  test('cli-client / 流式执行命令 / 按 Ctrl+C：sleep 100 & sleep 100; wait 运行中按 Ctrl+C，客户端以 130 退出，远端两个 sleep 都已结束', async () => {
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single') });
    const marker = newMarker();

    const cli = runCli(['exec', '--stream', ...connArgs, '--', `${markPrefix(marker)}sleep 100 & sleep 100; wait`], env, cleanups);
    // 前提：两个 sleep 都已启动，CLI 还在等命令结束
    const pids = await waitMarkedCount(marker, 'sleep', 2, 15_000);
    expect(pids).toHaveLength(2);
    expect(cli.running).toBe(true);

    cli.child.kill('SIGINT');
    const exit = await cli.waitExit(10_000);

    expect(exit, cli.describe()).toEqual({ code: 130, signal: null });
    await waitMarkedGone(marker, 'sleep', 3000);
    // 之后也不会再冒出来
    await sleep(300);
    expect(liveMarked(marker, 'sleep')).toEqual([]);
  }, 40_000);
});
