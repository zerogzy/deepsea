// exec RPC（规格 agent-exec，design.md 决策 10）。
//
// - 用配置的 shell 执行：默认 `<shell> -lc <command>`，命令作为单个参数传给 shell，不经过拼接。
//   以中转端进程自己的系统用户身份运行。
// - 先检查 cwd：不存在或不是目录时抛 RpcFailure(EXEC_FAILED)；shell 本身启动失败也是 EXEC_FAILED。
//   未给 cwd 时用中转端进程的 HOME 目录。
// - stdin 给出时写入后关闭；没给时 stdin 立即关闭（命令读到 EOF）。
// - timeoutMs 默认 EXEC_DEFAULT_TIMEOUT_MS（参数范围由协议层校验，超出回 BAD_REQUEST）。
//   超时：Linux 上命令以独立进程组启动，向整个进程组发 SIGKILL，命令启动的子进程一并结束；
//   Windows 只在测试时用，只结束 shell 进程本身。超时返回 timedOut 为 true 和此前已产生的输出。
// - 输出：stdout、stderr 各按字节累计，超过 maxOutputBytes（默认 EXEC_MAX_OUTPUT_BYTES）的部分丢弃，
//   truncated 为 true，命令照常运行到结束或超时。结束时按 UTF-8 解码，无法解码的字节换成替换字符；
//   解码后按 UTF-8 编码超过上限的，在字符边界上截短到上限以内，truncated 为 true。
// - 整条响应编码后（{"ch":"rpc","id":<最长 ID>,"result":...}）超过 MAX_FRAME_BYTES 时，继续截短较长的那一路输出，
//   直到放得下，truncated 为 true。
// - 命令以非 0 退出是正常结果；被信号结束时 exitCode 为 null，signal 是信号名。
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import {
  EXEC_DEFAULT_TIMEOUT_MS,
  EXEC_MAX_OUTPUT_BYTES,
  MAX_FRAME_BYTES,
  MAX_ID_LENGTH,
  encodeFrame,
  resultFrame,
  rpcError,
} from '@deepsea/protocol';
import type { ExecResult, ParamsOf } from '@deepsea/protocol';
import { RpcFailure } from './connection.ts';

export interface ExecOptions {
  /** shell 可执行文件的绝对路径。 */
  shell: string;
  /** 放在命令前面的 shell 参数，默认 ['-lc']。 */
  shellArgs?: string[];
  /** 子进程的环境（p2-manager 决策 15 的 childEnv）；不给时继承中转端进程的。 */
  env?: Record<string, string | undefined>;
  /** 每一路输出的上限（字节），默认 EXEC_MAX_OUTPUT_BYTES。测试里可以调小。 */
  maxOutputBytes?: number;
  /** 整条响应帧的上限（字节），默认 MAX_FRAME_BYTES。测试里可以调小。 */
  maxResponseBytes?: number;
}

/** 按字节累计一路输出，超过上限的部分丢弃。 */
class Collector {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  truncated = false;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  push(chunk: Buffer): void {
    const room = this.max - this.bytes;
    if (room <= 0) {
      if (chunk.length > 0) this.truncated = true;
      return;
    }
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part.length < chunk.length) this.truncated = true;
    this.chunks.push(part);
    this.bytes += part.length;
  }
  buffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/** 把文本截到按 UTF-8 编码不超过 maxBytes，在字符边界上截。 */
function cutUtf8(text: string, maxBytes: number): string {
  const enc = Buffer.from(text, 'utf8');
  if (enc.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (enc[end]! & 0xc0) === 0x80) end--; // 退到一个字符的开头
  return enc.subarray(0, end).toString('utf8');
}

/** 解码一路输出：无法解码的字节换成替换字符；替换字符让结果超过上限时再截短。 */
function decode(c: Collector, max: number): { text: string; truncated: boolean } {
  const text = utf8Decoder.decode(c.buffer());
  const cut = cutUtf8(text, max);
  return { text: cut, truncated: c.truncated || cut.length !== text.length };
}

/** 按最长的请求 ID 估算响应帧编码后的字节数（管理端会换回使用端的原 ID，最长 MAX_ID_LENGTH）。 */
function responseBytes(result: ExecResult): number {
  return Buffer.byteLength(encodeFrame(resultFrame('x'.repeat(MAX_ID_LENGTH), result)), 'utf8');
}

/** 字符串编码成 JSON 字符串字面量后按 UTF-8 的字节数（含两边引号和转义）。 */
function jsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), 'utf8');
}

/** text 的最长前缀，编码成 JSON 后不超过 budget 字节；不切开代理对。二分查找，编码长度随前缀单调增长。 */
function longestFittingPrefix(text: string, budget: number): string {
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  // 落在代理对中间时退一位
  const c = text.charCodeAt(lo - 1);
  if (lo > 0 && c >= 0xd800 && c <= 0xdbff) lo--;
  return text.slice(0, lo);
}

/**
 * 整条响应超过上限时，截短较长的那一路输出，直到放得下；在放得下的前提下保留尽量多的内容。
 * 控制字符转义后一个字节会变成 6 个字节，所以按编码后的大小算，不按原文字节数估。
 */
function fitResponse(result: ExecResult, maxResponseBytes: number): ExecResult {
  let r = result;
  for (let round = 0; round < 2; round++) {
    const size = responseBytes(r);
    if (size <= maxResponseBytes) return r;
    const key = Buffer.byteLength(r.stdout) >= Buffer.byteLength(r.stderr) ? 'stdout' : 'stderr';
    const current = r[key];
    const budget = jsonBytes(current) - (size - maxResponseBytes);
    r = { ...r, [key]: longestFittingPrefix(current, budget), truncated: true };
  }
  // 两路都截过仍放不下（上限小得不合理）：原样交给连接层，由它回 INTERNAL
  return r;
}

/** 执行一条命令。cwd 不存在或 shell 启动失败时抛 RpcFailure(EXEC_FAILED)。 */
export async function runExec(params: ParamsOf<'exec'>, options: ExecOptions): Promise<ExecResult> {
  const cwd = params.cwd ?? os.homedir();
  try {
    if (!(await stat(cwd)).isDirectory()) throw new Error('not a directory');
  } catch {
    // 不回显路径
    throw new RpcFailure(rpcError('EXEC_FAILED', 'cwd does not exist or is not a directory'));
  }
  const maxOutput = options.maxOutputBytes ?? EXEC_MAX_OUTPUT_BYTES;
  const maxResponse = options.maxResponseBytes ?? MAX_FRAME_BYTES;
  const timeoutMs = params.timeoutMs ?? EXEC_DEFAULT_TIMEOUT_MS;
  const useGroup = process.platform !== 'win32';

  return new Promise<ExecResult>((resolve, reject) => {
    // 命令作为单个参数交给 shell，不经过任何拼接；Linux 上自成进程组，超时时整组结束
    const child = spawn(options.shell, [...(options.shellArgs ?? ['-lc']), params.command], {
      cwd,
      ...(options.env === undefined ? {} : { env: options.env }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: useGroup,
      windowsHide: true,
    });
    const out = new Collector(maxOutput);
    const err = new Collector(maxOutput);
    let timedOut = false;
    let settled = false;
    let fallback: NodeJS.Timeout | undefined;

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (fallback !== undefined) clearTimeout(fallback);
      const o = decode(out, maxOutput);
      const e = decode(err, maxOutput);
      resolve(
        fitResponse(
          {
            exitCode: code,
            signal: code === null ? (signal ?? null) : null,
            stdout: o.text,
            stderr: e.text,
            timedOut,
            truncated: o.truncated || e.truncated,
          },
          maxResponse,
        ),
      );
    };

    const kill = (): void => {
      try {
        if (useGroup && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // 进程（组）已经不在了
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      // Windows 上只结束了 shell，留下的子进程可能还拿着输出管道，close 迟迟不来；
      // 等一会儿后直接断开管道，用已有的输出返回
      fallback = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(child.exitCode, child.signalCode);
      }, 1000);
    }, timeoutMs);

    child.on('error', () => {
      if (child.pid === undefined && !settled) {
        settled = true;
        clearTimeout(timer);
        reject(new RpcFailure(rpcError('EXEC_FAILED', 'failed to start shell')));
      }
    });
    child.stdout!.on('data', (d: Buffer) => out.push(d));
    child.stderr!.on('data', (d: Buffer) => err.push(d));
    child.stdin!.on('error', () => {
      // 命令不读 stdin 就退出时写入会 EPIPE，忽略
    });
    child.stdin!.end(params.stdin ?? '');
    child.on('close', (code, signal) => finish(code, signal));
  });
}
