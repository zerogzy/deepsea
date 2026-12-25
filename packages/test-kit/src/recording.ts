// 录制旁路（design.md 决策 15）：包装真实的 claude 子进程，把 SDK 和 claude 之间的 stdio 逐行记成 JSONL。
//
// 用作 SDK 的 spawnClaudeCodeProcess：只由录制脚本 scripts/sdk-spike.ts 注入，正式的中转端入口不支持录制。
// 录制只在开发 VM 里、经用户同意后进行；录下的原始文件放在 VM 的 ~/deepsea-recordings-raw（见 docs/dev-vm.md），
// 不要放在 ~/deepsea-vm/<slug>/work 下面（test:vm 每次同步都会清掉），也不进仓库；
// 必须先经 scripts/redact-recording.ts 脱敏，才能放进 test-kit 的录制目录提交。
//
// 文件格式，每行一个 JSON：
//   {"kind":"meta","format":1,"args":[...]}             第一行，claude 的命令行参数（不记环境变量，里面可能有凭据）
//   {"t":12,"dir":"in","line":"..."}                      t 是相对启动的毫秒数；in 是 SDK 写给 claude 的，
//   {"t":30,"dir":"out","line":"..."}                     out 是 claude 的标准输出，err 是标准错误
//   {"t":900,"kind":"exit","code":0,"signal":null}       最后一行；启动失败时是 {"kind":"spawn_error","code":"ENOENT"}
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';

/** SDK 调用 spawnClaudeCodeProcess 时传入的参数。 */
export type ClaudeSpawnOptions = SpawnOptions;

export type RecordDirection = 'in' | 'out' | 'err';

export interface RecordingSpawnOptions {
  /** 录制文件放在这个目录下，每次启动一个文件。 */
  dir: string;
  /** 文件名前缀，默认 `claude`。 */
  name?: string;
  /** 录完一个文件后回调，参数是文件路径。 */
  onFinished?: (file: string) => void;
}

/** 把字节流切成行（去掉行尾的 \n 和 \r\n），按 UTF-8 解码，跨块的多字节字符不会被切坏。 */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8');
  private buf = '';
  private readonly onLine: (line: string) => void;

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }

  push(chunk: Buffer | string): void {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
  }

  /** 流结束时调用，把没有换行结尾的最后一段也交出去。 */
  end(): void {
    this.buf += this.decoder.end();
    if (this.buf !== '') this.onLine(this.buf);
    this.buf = '';
  }
}

let fileCounter = 0;

function recordFileName(name: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fileCounter += 1;
  return `${name}-${stamp}-${process.pid}-${fileCounter}.jsonl`;
}

/**
 * 返回一个 spawnClaudeCodeProcess 实现：照 SDK 默认的方式启动真实的 claude，
 * 把它的 stdin、stdout 换成中间的 PassThrough，经过时逐行记录。返回的仍是 ChildProcess，
 * pid、kill、exit 事件这些行为不变。
 */
export function createRecordingSpawn(
  options: RecordingSpawnOptions,
): (spawnOptions: ClaudeSpawnOptions) => ChildProcessWithoutNullStreams {
  return (spawnOptions) => {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    // mkdir 的 mode 只对新建的目录生效；目录已存在时也收紧，原始录制未脱敏。Windows 上没有这套权限位。
    if (process.platform !== 'win32') chmodSync(options.dir, 0o700);
    const file = path.join(options.dir, recordFileName(options.name ?? 'claude'));
    const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
    const start = performance.now();
    const write = (rec: Record<string, unknown>): void => {
      out.write(`${JSON.stringify(rec)}\n`);
    };
    const record = (dir: RecordDirection) => (line: string) =>
      write({ t: Math.round(performance.now() - start), dir, line });

    write({ kind: 'meta', format: 1, args: spawnOptions.args });

    const child = spawn(spawnOptions.command, spawnOptions.args, {
      cwd: spawnOptions.cwd,
      env: spawnOptions.env as NodeJS.ProcessEnv,
      signal: spawnOptions.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    let finished = false;
    const finish = (rec: Record<string, unknown>): void => {
      if (finished) return;
      finished = true;
      write({ t: Math.round(performance.now() - start), ...rec });
      out.end(() => options.onFinished?.(file));
    };

    const realStdin = child.stdin;
    const realStdout = child.stdout;
    const sdkStdin = new PassThrough();
    const sdkStdout = new PassThrough();

    const inLines = new LineSplitter(record('in'));
    sdkStdin.on('data', (chunk: Buffer) => inLines.push(chunk));
    sdkStdin.on('end', () => inLines.end());
    sdkStdin.pipe(realStdin);
    // claude 已经退出时写 stdin 会 EPIPE，交给 SDK 那一侧的流，由 SDK 照常处理。
    realStdin.on('error', (err) => sdkStdin.destroy(err));

    const outLines = new LineSplitter(record('out'));
    realStdout.on('data', (chunk: Buffer) => outLines.push(chunk));
    realStdout.on('end', () => outLines.end());
    realStdout.pipe(sdkStdout);

    // SDK 不读 stderr，只记录。
    const errLines = new LineSplitter(record('err'));
    child.stderr.on('data', (chunk: Buffer) => errLines.push(chunk));
    child.stderr.on('end', () => errLines.end());

    child.stdin = sdkStdin;
    child.stdout = sdkStdout;

    child.once('error', (err: NodeJS.ErrnoException) => {
      // 只记错误码，不记 message：message 里可能带命令路径和参数。
      if (child.pid === undefined) finish({ kind: 'spawn_error', code: err.code ?? 'UNKNOWN' });
    });
    child.once('close', (code, signal) => finish({ kind: 'exit', code, signal }));
    return child;
  };
}
