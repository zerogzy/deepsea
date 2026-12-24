// claude 命令行（p2-manager design.md 决策 15）：退出登录、授权、查登录状态等用 `claude <子命令>`。
//
// - 命令是配置的 claudePath，没配就用 PATH 里的 `claude`；以参数数组启动，不经 shell（参数里的字符不会被 shell 解释）。
// - 环境变量由调用方显式传入（中转端的子进程环境），不改 process.env。
// - runClaudeCli：等进程退出，收集 stdout、stderr（各最多 CLI_OUTPUT_MAX_BYTES，超出的丢掉）；timeoutMs 内没退出就
//   结束进程（SIGKILL；processGroup 为 true 时以独立进程组启动、结束整个组），报 timedOut。启动失败（如找不到命令）报 code null。
// - 输出里可能有授权链接等，调用方不把它写进日志。
// - 测试时由 AgentOptions.spawnClaudeCli 注入回放（test-kit 的 createCliReplay）。
import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/** 一个 claude 命令行进程（node 的 ChildProcess 和 test-kit 的回放进程都满足）。 */
export interface CliProcess {
  /** 进程 ID；回放的假进程没有。 */
  readonly pid?: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
}

/** detached 为 true 时以独立进程组启动（授权进程，结束时整组结束，sign-in/claude-command-process.ts）。 */
export type SpawnClaudeCli = (args: readonly string[], options: { env: Record<string, string | undefined>; detached?: boolean }) => CliProcess;

export interface CliResult {
  /** 退出码；被信号结束或没能启动时为 null。 */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** stdout、stderr 各自最多留这么多字节。 */
export const CLI_OUTPUT_MAX_BYTES = 256 * 1024;

/** 真实的 spawnClaudeCli：command 为 claudePath，没给时用 PATH 里的 claude。 */
export function realSpawnClaudeCli(claudePath: string | undefined): SpawnClaudeCli {
  const command = claudePath ?? 'claude';
  return (args, options) =>
    spawn(command, [...args], { env: options.env, stdio: 'pipe', shell: false, windowsHide: true, detached: options.detached === true });
}

function collect(stream: Readable): () => string {
  const chunks: Buffer[] = [];
  let bytes = 0;
  stream.on('data', (chunk: Buffer | string) => {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (bytes >= CLI_OUTPUT_MAX_BYTES) return;
    const take = b.subarray(0, CLI_OUTPUT_MAX_BYTES - bytes);
    chunks.push(take);
    bytes += take.length;
  });
  stream.on('error', () => {});
  return () => Buffer.concat(chunks).toString('utf8');
}

export interface RunCliOptions {
  /** 写进 stdin 后关上；不给时直接关上 stdin。 */
  stdin?: string;
  timeoutMs: number;
  env: Record<string, string | undefined>;
  /** 进程启动后调一次（中转端据此在关闭时结束还在跑的命令）。 */
  onSpawn?: (proc: CliProcess) => void;
  /**
   * 为 true 时（Linux 等非 Windows 平台）以独立进程组启动，超时时对整个进程组发 SIGKILL（claude 起的子进程，
   * 如 `mcp list` 拉起的 MCP 服务器，一起结束）；发给进程组失败时退回只结束这个进程。
   */
  processGroup?: boolean;
}

/** SIGKILL 结束进程；group 为 true 且有 PID 时先对整个进程组（-pid）发，失败才只结束这个进程。只按 PID 和进程组。 */
function killProc(proc: CliProcess, group: boolean): void {
  if (group && proc.pid !== undefined) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
      return;
    } catch {
      // 进程组已经没了或发不了信号
    }
  }
  proc.kill('SIGKILL');
}

/** 跑一次 claude 命令行，等它退出（见文件头）。 */
export function runClaudeCli(spawnCli: SpawnClaudeCli, args: readonly string[], options: RunCliOptions): Promise<CliResult> {
  return new Promise<CliResult>((resolve) => {
    let proc: CliProcess;
    const group = options.processGroup === true && process.platform !== 'win32';
    try {
      proc = spawnCli(args, group ? { env: options.env, detached: true } : { env: options.env });
    } catch {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false });
      return;
    }
    options.onSpawn?.(proc);
    const out = collect(proc.stdout);
    const err = collect(proc.stderr);
    let done = false;
    let timedOut = false;
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: out(), stderr: err(), timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killProc(proc, group);
      // 被结束的进程照常发 exit；万一不发，也不让调用方一直等
      setTimeout(() => finish(null), 1000).unref();
    }, options.timeoutMs);
    timer.unref();
    proc.once('error', () => finish(null));
    proc.once('exit', (code) => finish(timedOut ? null : code));
    proc.stdin.on('error', () => {});
    if (options.stdin !== undefined) proc.stdin.end(options.stdin);
    else proc.stdin.end();
  });
}
