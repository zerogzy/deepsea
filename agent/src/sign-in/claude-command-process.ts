// 摘自 orca src/main/claude-accounts/sign-in/claude-command-process.ts @ cb8c17e9（MIT），
// 以及同目录 claude-login-process-termination.ts 的 POSIX 分支
// 改动：只留 Linux 分支：以管道启动 `claude auth login --claudeai`，stdin 保持打开，独立进程组（detached），
// 结束时向整个进程组发信号，失败才只结束这个子进程。spawn 可以注入（SpawnClaudeCli，测试用回放），
// 环境由调用方传入（中转端的子进程环境加 BROWSER）。去掉 Windows、WSL、代理、命令查找和 orca 的崩溃记录。
// 输出不在这里收集：SignInManager 逐行扫，不留原文（里面有授权链接）。
import type { CliProcess, SpawnClaudeCli } from '../claude-cli.ts';

export const LOGIN_ARGS: readonly string[] = ['auth', 'login', '--claudeai'];

/** 启动 `claude auth login --claudeai`。在 Linux 上以独立进程组启动，结束时能连它的子进程一起结束。 */
export function spawnLoginProcess(spawnCli: SpawnClaudeCli, env: Record<string, string | undefined>): CliProcess {
  return spawnCli(LOGIN_ARGS, { env, detached: process.platform !== 'win32' });
}

/**
 * 结束授权进程：有 PID 且不在 Windows 上时向整个进程组（-pid）发 SIGKILL；没有 PID（回放）或发给进程组失败时，
 * 只结束这个子进程。只按 PID 和进程组结束，不按名字找进程。
 */
export function terminateLoginProcess(proc: CliProcess): void {
  if (proc.pid !== undefined && process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, 'SIGKILL');
      return;
    } catch {
      // 进程组已经没了或发不了信号：退回只结束这个子进程
    }
  }
  proc.kill('SIGKILL');
}

/**
 * claude 自己退出之后，结束它留在进程组里的后台子进程：有 PID 且不在 Windows 上时向进程组发一次 SIGKILL，
 * 组里已经没有进程（ESRCH）等失败都忽略。没有 PID（回放）时什么都不做。
 */
export function killLeftoverLoginGroup(proc: CliProcess): void {
  if (proc.pid === undefined || process.platform === 'win32') return;
  try {
    process.kill(-proc.pid, 'SIGKILL');
  } catch {
    // 组里已经没有进程
  }
}
