// 场景测试（Linux 专有）：agent-exec / 流式执行的超时 / 命令超时（含"两个 sleep 都已结束"）。
// 依据：specs/agent-exec/spec.md「流式执行的超时」；design.md 决策 5（超时向整个进程组发 SIGKILL）。
// 在开发 VM 里跑（pnpm test:vm）。找进程的方法见 ../proc-helpers.ts。
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { killMarked, liveMarked, markPrefix, newMarker } from '../proc-helpers.ts';
import { Cleanups, setup } from '../session-helpers.ts';
import { expectEnd, minimalClaude, openExecStream, readStream } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(async () => {
  await cleanups.run();
  killMarked();
});

describe('agent-exec / 流式执行的超时（Linux）', () => {
  test('agent-exec / 流式执行的超时 / 命令超时：收到 started，约 0.5 秒后 END timedOut 为 true，两个 sleep 都已结束', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const marker = newMarker();
    const command = `${markPrefix(marker)}echo started; sleep 100 & sleep 100; wait`;

    const start = Date.now();
    await openExecStream(client, { streamId: 1, command, cwd: makeTempDir('execstream'), timeoutMs: 500 });

    // 读流期间记下看到的 sleep，确认两个 sleep 确实启动过，免得"根本没启动"也算通过
    const seen = new Set<number>();
    let done = false;
    const reading = readStream(client, 1).finally(() => {
      done = true;
    });
    while (!done) {
      for (const pid of liveMarked(marker, 'sleep')) seen.add(pid);
      await Promise.race([reading.catch(() => {}), new Promise((r) => setTimeout(r, 20))]);
    }
    const o = await reading;
    const elapsed = Date.now() - start;

    expect(o.stdout.toString('utf8')).toBe('started\n');
    expect(expectEnd(o).timedOut).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(3000);
    expect(seen.size).toBe(2);
    // 收到 END 时两个 sleep 都已结束（END 在进程退出、两路管道读完之后才发）
    expect(liveMarked(marker, 'sleep')).toEqual([]);
  }, 20_000);
});
