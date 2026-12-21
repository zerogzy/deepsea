// 测试子进程登记和按 PID 结束（CLAUDE.md：测试只结束自己启动的进程，不按进程名杀）。
//
// 测试启动的子进程都经 spawnTracked 启动或用 trackChild 登记；
// 每个测试文件结束时（setup-file.ts 的 afterAll）按登记的 PID 结束它们。
// Windows 上通过 Node 持有的进程句柄结束（TerminateProcess），只结束直接子进程。
// 不用 `taskkill /T`：它按"父 PID 等于此 PID"找子进程，孤儿进程记录的父 PID 不会更新，
// 如果那个 PID 恰好被我们的子进程复用，会连带结束不相干的进程（例如开发用的会话）。
// 所以测试启动的辅助进程要自己负责结束它启动的子进程。
// Linux 等平台上 spawnTracked 让子进程自成一个进程组（detached），结束时向整个进程组发信号，
// 子进程启动的孙进程（如 bash -c 里的命令）一并结束。只在组长还没退出时按组发，
// 组长的 PID 这时被 Node 持有、不会被复用，所以进程组号也只指向我们自己的进程组。
// 限制：组长退出后仍留着的孙进程（例如 bash -c 'cmd &' 立即退出）、忽略 SIGTERM 而组长已退出的孙进程，
// 不会被清理。测试启动的辅助进程不能把进程留在后台（design.md 决策 5）。
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

const tracked = new Set<ChildProcess>();
/** 自成进程组的子进程（非 Windows 上经 spawnTracked 启动的）。 */
const groupLeaders = new WeakSet<ChildProcess>();

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

export interface TrackOptions {
  /** 子进程是以 detached 启动、自成进程组的，结束时向整个进程组发信号。Windows 上忽略。 */
  processGroup?: boolean;
}

export function trackChild<T extends ChildProcess>(child: T, options: TrackOptions = {}): T {
  tracked.add(child);
  if (options.processGroup === true && process.platform !== 'win32') groupLeaders.add(child);
  child.once('exit', () => tracked.delete(child));
  // spawn 失败（如可执行文件不存在）时没有 exit，但有 close。
  // 这里不注册 error 监听：调用方没处理 spawn 错误时，应当照 Node 的默认行为当场报错，
  // 而不是被登记逻辑吞掉、让测试一直等到超时。
  child.once('close', () => tracked.delete(child));
  return child;
}

/**
 * 启动并登记一个子进程。不经 shell：命令和参数原样传给系统，不存在拼接注入的可能，
 * 传入 shell 选项直接报错。确实要跑 shell 命令时，显式启动 bash 并把命令作为单个参数传入。
 */
export function spawnTracked(command: string, args: readonly string[] = [], options: SpawnOptions = {}): ChildProcess {
  if (options.shell !== undefined && options.shell !== false) {
    throw new Error('spawnTracked 不允许 shell 选项');
  }
  const processGroup = process.platform !== 'win32';
  const child = spawn(command, args, processGroup ? { ...options, detached: true } : options);
  return trackChild(child, { processGroup });
}

export function trackedChildren(): ChildProcess[] {
  return [...tracked];
}

/** 向子进程发信号；自成进程组的发给整个进程组。只对还在运行的子进程发。 */
function signal(child: ChildProcess, sig: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined || !isRunning(child)) return;
  if (groupLeaders.has(child)) {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // 没有这个进程组：调用方用 processGroup 登记了一个并非 detached 启动的子进程。
      // 退回到只给子进程本身发信号，免得它一直结束不了。
    }
  }
  try {
    // Windows 上任何信号都等同于 TerminateProcess。
    child.kill(sig);
  } catch {
    // 已经退出。
  }
}

function forceKill(child: ChildProcess): void {
  signal(child, 'SIGKILL');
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
 * Windows 没有 SIGTERM 的语义，直接强制结束。
 */
export async function killTrackedChildren(graceMs = 2000): Promise<void> {
  const children = [...tracked].filter(isRunning);
  await Promise.all(
    children.map(async (child) => {
      if (process.platform !== 'win32') {
        signal(child, 'SIGTERM');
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
