// 测试子进程登记和按 PID 结束（CLAUDE.md：测试只结束自己启动的进程，不按进程名杀）。
//
// 测试启动的子进程都经 spawnTracked 启动或用 trackChild 登记；
// 每个测试文件结束时（setup-file.ts 的 afterAll）按登记的 PID 结束它们。
// Windows 上用 `taskkill /PID <pid> /T /F` 连同它启动的子进程一起结束，仍然只按 PID 定位。
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

const tracked = new Set<ChildProcess>();

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export function trackChild<T extends ChildProcess>(child: T): T {
  tracked.add(child);
  child.once('exit', () => tracked.delete(child));
  // spawn 失败（如可执行文件不存在）时不会有 exit 事件。
  child.once('error', () => {
    if (child.pid === undefined) tracked.delete(child);
  });
  return child;
}

export function spawnTracked(command: string, args: readonly string[] = [], options: SpawnOptions = {}): ChildProcess {
  return trackChild(spawn(command, args, options));
}

export function trackedChildren(): ChildProcess[] {
  return [...tracked];
}

function forceKill(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || !isRunning(child)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      child.kill('SIGKILL');
    } catch {
      // 已经退出。
    }
  }
}

function waitExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (!isRunning(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

/**
 * 结束所有登记过、还在运行的子进程：先 SIGTERM 给它们机会清理，超时后强制结束。
 * Windows 没有 SIGTERM 的语义，直接按 PID 结束整棵进程树。
 */
export async function killTrackedChildren(graceMs = 2000): Promise<void> {
  const children = [...tracked].filter(isRunning);
  await Promise.all(
    children.map(async (child) => {
      if (process.platform !== 'win32') {
        try {
          child.kill('SIGTERM');
        } catch {
          // 已经退出。
        }
        if (await waitExit(child, graceMs)) return;
      }
      forceKill(child);
      await waitExit(child, graceMs);
    }),
  );
}

/** 同步版本，供进程退出时的兜底：不等待，只发强制结束。 */
export function killTrackedChildrenSync(): void {
  for (const child of tracked) forceKill(child);
}
