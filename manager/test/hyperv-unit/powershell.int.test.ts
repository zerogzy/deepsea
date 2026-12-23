// 集成测试：runOp 的期限（manager/src/hyperv/powershell.ts，design.md 决策 2）。要启动 powershell.exe，所以在集成层。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { isProcessAlive, makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../src/hyperv/errors.ts';
import { runOp } from '../../src/hyperv/powershell.ts';

const SLEEP_RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sleep-runner.ps1');

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

// 期限 15 秒：冷启动 powershell.exe 要一两秒，期限本身给 3 秒，再等进程消失
test('超时后结束 PowerShell 进程，以 timeout 失败', { timeout: 15_000 }, async () => {
  const pidFile = path.join(makeTempDir('ps-timeout'), 'pid');
  const err = await runOp('sleepTest', { pidFile }, { runnerPath: SLEEP_RUNNER, timeoutMs: 3000 }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HyperVOpError);
  expect((err as HyperVOpError).code).toBe('timeout');
  expect((err as HyperVOpError).exitCode).toBeNull();
  // 脚本已经跑到写 PID 那一步，说明确实是在运行中被结束的
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await waitFor(() => !isProcessAlive(pid), 5000);
});

test('PowerShell 可执行文件不存在时以错误失败', async () => {
  const err = await runOp('x', {}, { powershell: 'C:\\no\\such\\powershell.exe', timeoutMs: 5000 }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HyperVOpError);
  expect((err as HyperVOpError).message).toContain('cannot start powershell');
});
