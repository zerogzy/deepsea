import { spawn } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { killTrackedChildren, spawnTracked, trackChild, trackedChildren } from '../src/processes.ts';
import { isProcessAlive } from '../src/temp.ts';

const LONG_RUNNING = ['-e', 'setInterval(() => {}, 1000)'];

function exited(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

describe('子进程登记', () => {
  test('登记的子进程被按 PID 结束，结束后从登记表移除', async () => {
    const a = spawnTracked(process.execPath, LONG_RUNNING, { stdio: 'ignore' });
    const b = trackChild(spawn(process.execPath, LONG_RUNNING, { stdio: 'ignore' }));
    expect(trackedChildren()).toEqual(expect.arrayContaining([a, b]));

    await killTrackedChildren();
    await Promise.all([exited(a), exited(b)]);

    expect(isProcessAlive(a.pid!)).toBe(false);
    expect(isProcessAlive(b.pid!)).toBe(false);
    expect(trackedChildren()).not.toContain(a);
    expect(trackedChildren()).not.toContain(b);
  });

  test('没有登记的进程不会被结束', async () => {
    const untracked = spawn(process.execPath, LONG_RUNNING, { stdio: 'ignore' });
    try {
      spawnTracked(process.execPath, LONG_RUNNING, { stdio: 'ignore' });
      await killTrackedChildren();
      expect(isProcessAlive(untracked.pid!)).toBe(true);
    } finally {
      untracked.kill();
      await exited(untracked);
    }
  });

  test('自己正常退出的子进程从登记表移除', async () => {
    const child = spawnTracked(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await exited(child);
    expect(trackedChildren()).not.toContain(child);
  });

  test('不允许经 shell 启动，避免拼接命令的注入', () => {
    expect(() => spawnTracked('echo', ['hi'], { shell: true })).toThrow();
    expect(() => spawnTracked('echo', ['hi'], { shell: '/bin/sh' })).toThrow();
    expect(trackedChildren()).toEqual([]);
  });

  test('启动失败的子进程从登记表移除', async () => {
    const child = spawnTracked('deepsea-test-no-such-command', [], { stdio: 'ignore' });
    const closed = new Promise((resolve) => child.once('close', resolve));
    await new Promise((resolve) => child.once('error', resolve));
    await closed;
    expect(trackedChildren()).not.toContain(child);
  });

  test('登记不会吞掉 spawn 错误：不注册 error 监听，调用方没处理时照常报错', () => {
    const child = spawnTracked(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    expect(child.listenerCount('error')).toBe(0);
  });
});
