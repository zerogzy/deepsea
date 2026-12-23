// 集成测试：runOp 的期限（manager/src/hyperv/powershell.ts，design.md 决策 2）。要启动 powershell.exe，所以在集成层。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { isProcessAlive, makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../src/hyperv/errors.ts';
import { defaultPowerShellPath, runOp } from '../../src/hyperv/powershell.ts';

const SLEEP_RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sleep-runner.ps1');

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

// runOp 的期限 10 秒：冷启动 powershell.exe 在负载重的 CI 机器上可能要好几秒，要在期限内跑到写 PID 那一步；
// 脚本睡 60 秒，远长于期限，结束它的只能是 runOp。用例期限 25 秒 = 10 秒期限 + 等进程消失 5 秒 + 余量。
test('超时后结束 PowerShell 进程，以 timeout 失败', { timeout: 25_000 }, async () => {
  const pidFile = path.join(makeTempDir('ps-timeout'), 'pid');
  const err = await runOp('sleepTest', { pidFile }, { runnerPath: SLEEP_RUNNER, timeoutMs: 10_000 }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HyperVOpError);
  expect((err as HyperVOpError).code).toBe('timeout');
  expect((err as HyperVOpError).exitCode).toBeNull();
  // 脚本已经跑到写 PID 那一步，说明确实是在运行中被结束的
  expect(existsSync(pidFile)).toBe(true);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await waitFor(() => !isProcessAlive(pid), 5000);
});

test('默认的 PowerShell 是 SystemRoot 下的绝对路径，文件存在', () => {
  const p = defaultPowerShellPath();
  expect(path.win32.isAbsolute(p)).toBe(true);
  expect(p.toLowerCase()).toBe(path.win32.join(process.env['SystemRoot']!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').toLowerCase());
  expect(existsSync(p)).toBe(true);
});

test('PowerShell 可执行文件不存在时以错误失败', async () => {
  const err = await runOp('x', {}, { powershell: 'C:\\no\\such\\powershell.exe', timeoutMs: 5000 }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(HyperVOpError);
  expect((err as HyperVOpError).message).toContain('cannot start powershell');
});
