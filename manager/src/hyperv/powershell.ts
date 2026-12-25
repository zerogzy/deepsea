// 启动 PowerShell 跑 runner.ps1 的一个操作（p3a-vm-infra design.md 决策 2；
// vm-provisioning「参数经结构化数据传给 PowerShell」「凭据不进命令行和日志」）。
//
// - 命令行固定：powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <runner.ps1> [-ModulePath <psm1>]。
//   不用 -Command、-EncodedCommand，参数一个也不进命令行。
// - stdin 是一个 UTF-8 JSON：{"op": "<操作名>", "params": {...}}，写完就关。
// - stdout 的最后一个非空行是结果：{"ok":true,"result":...} 或 {"ok":false,"error":{"code","message","param"?}}。
// - stderr 只给人看：不解析，也不带进错误信息。
// - 每个操作都有期限，到期结束 PowerShell 进程（runner.ps1 自己不启动子进程，所以结束它就是结束整棵树），
//   以 timeout 失败。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HYPERV_ERROR_CODES, HyperVOpError } from './errors.ts';
import type { HyperVErrorCode } from './errors.ts';

/** manager/hyperv/runner.ps1 的绝对路径。 */
export const DEFAULT_RUNNER_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../hyperv/runner.ps1');

/**
 * Windows PowerShell 5.1 的绝对路径：`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`。
 * 不写裸的 `powershell.exe`：Windows 上按名字找可执行文件会先找当前目录，当前目录里放一个同名程序就会被执行。
 */
export function defaultPowerShellPath(): string {
  const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export interface RunOpOptions {
  /** 到期就结束进程，以 timeout 失败。 */
  timeoutMs: number;
  /** 换掉 runner.ps1（测试用回显脚本）。 */
  runnerPath?: string;
  /** 交给 runner.ps1 的 -ModulePath，换掉 DeepSeaHyperV.psm1（测试用只记录调用的模块）。 */
  modulePath?: string;
  /** PowerShell 可执行文件，默认 defaultPowerShellPath()（Windows PowerShell 5.1）。 */
  powershell?: string;
  /** 日志，一次一行。只会写操作名、耗时、退出码，不写参数。 */
  log?: (line: string) => void;
}

/**
 * 跑一个操作，返回 runner 回报的 result。失败抛 HyperVOpError：
 * - runner 回报 ok:false：用它的 code、param；
 * - 进程非 0 退出且没有合法的结果行，或者 stdout 最后一行不是合法的结果 JSON：code 'hyperv'，带退出码；
 * - 超时：code 'timeout'，exitCode 为 null。
 * 错误信息里有操作名和退出码，不含 stdin 的内容。
 */
export async function runOp(op: string, params: Record<string, unknown>, options: RunOpOptions): Promise<unknown> {
  const runnerPath = options.runnerPath ?? DEFAULT_RUNNER_PATH;
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runnerPath];
  if (options.modulePath !== undefined) args.push('-ModulePath', options.modulePath);
  const started = Date.now();
  const child = spawn(options.powershell ?? defaultPowerShellPath(), args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

  const out: Buffer[] = [];
  let outBytes = 0;
  let overflow = false;
  child.stdout.on('data', (b: Buffer) => {
    outBytes += b.length;
    if (outBytes > MAX_STDOUT_BYTES) {
      overflow = true;
      return;
    }
    out.push(b);
  });
  const stdoutDone = new Promise<void>((resolve) => child.stdout.once('close', () => resolve()));
  // stderr 只给人看：读掉免得管道写满卡住 PowerShell，不保存内容
  child.stderr.resume();
  // 进程提前退出时写 stdin 会 EPIPE，这时以退出码和输出为准
  child.stdin.on('error', () => undefined);
  child.stdin.end(JSON.stringify({ op, params }), 'utf8');

  let timedOut = false;
  const exit = await new Promise<{ code: number | null; spawnError?: Error }>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, spawnError: err });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
  });
  // 退出之后 stdout 可能还有没读完的数据；runner 不启动子进程，管道很快就会关，最多再等一会儿
  await Promise.race([stdoutDone, new Promise((r) => setTimeout(r, STDOUT_DRAIN_MS))]);
  child.stdout.destroy();
  child.stderr.destroy();

  const ms = Date.now() - started;
  if (exit.spawnError !== undefined) {
    options.log?.(`hyperv ${op}: cannot start powershell`);
    throw new HyperVOpError(op, 'hyperv', 'cannot start powershell');
  }
  if (timedOut) {
    options.log?.(`hyperv ${op}: timed out after ${ms} ms`);
    throw new HyperVOpError(op, 'timeout', `no result within ${options.timeoutMs} ms`, { exitCode: null });
  }
  options.log?.(`hyperv ${op}: exit ${exit.code} in ${ms} ms`);
  if (overflow) throw new HyperVOpError(op, 'hyperv', 'runner output is too large', { exitCode: exit.code });
  return parseRunnerOutput(op, Buffer.concat(out).toString('utf8'), exit.code);
}

/** stdout 的上限：结果都很小，超过就当作出错。 */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const STDOUT_DRAIN_MS = 2000;

function isErrorCode(v: unknown): v is HyperVErrorCode {
  return typeof v === 'string' && (HYPERV_ERROR_CODES as readonly string[]).includes(v);
}

/**
 * 解析 runner 的 stdout（纯函数，单元测试用）：取最后一个非空行解析成结果。
 * exitCode 是进程的退出码。返回 result，或抛 HyperVOpError。
 */
export function parseRunnerOutput(op: string, stdout: string, exitCode: number | null): unknown {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim() !== '');
  const last = lines.at(-1);
  let parsed: unknown;
  try {
    parsed = last === undefined ? undefined : JSON.parse(last);
  } catch {
    parsed = undefined;
  }
  const bad = (): HyperVOpError => new HyperVOpError(op, 'hyperv', 'runner did not print a valid result line', { exitCode });
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw bad();
  const r = parsed as { ok?: unknown; result?: unknown; error?: unknown };
  if (r.ok === true) {
    if (exitCode !== 0) throw bad();
    return r.result ?? null;
  }
  if (r.ok !== false || typeof r.error !== 'object' || r.error === null) throw bad();
  const e = r.error as { code?: unknown; message?: unknown; param?: unknown };
  if (!isErrorCode(e.code)) throw bad();
  const message = typeof e.message === 'string' ? e.message.slice(0, 2000) : 'no message';
  const param = typeof e.param === 'string' && /^[A-Za-z0-9_.]{1,64}$/.test(e.param) ? e.param : undefined;
  throw new HyperVOpError(op, e.code, message, param === undefined ? { exitCode } : { exitCode, param });
}
