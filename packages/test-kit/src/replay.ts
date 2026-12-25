// 模拟 claude：按录制回放（design.md 决策 15，tasks 7.1）。
//
// createReplaySpawn(script) 返回一个 spawnClaudeCodeProcess 实现，交给 SDK 的 query()。它不启动任何进程，
// 返回一个假的子进程对象：
// - SDK 每写入一行，按顺序和录制里的下一条 in 行比对（只比 type，control_request 再比 request.subtype；
//   用户消息的正文不比，测试可以发任何内容）；对不上，或者录制里已经没有 in 行了，记进 errors 并以退出码 1 退出，
//   让测试明确失败。
// - 每条 out 行有一个"触发它的输入"：control_response 由 request_id 相同的那条 control_request 触发，
//   其余由它之前最近的一条 in 行触发。触发它的输入到了，才按录制顺序吐出；前面的 out 行还没吐出时后面的也等着。
//   所以中断录制里，回复会停在中断请求之前，直到 SDK 真的发来 interrupt。
// - 动态字段：control_response 里的 request_id 换成 SDK 实际发来的。
// - 会话 ID（p1a design.md 决策 11）：录制里的 Claude 对话 ID 取 meta 行启动参数里的 --session-id 或 --resume
//   （没有时取第一条带 session_id 的 out 行），吐出时换成这次启动参数里 --session-id 或 --resume 的值。
//   参数可以写成 --session-id=<ID> 或 --session-id <ID>，SDK 0.3.330 用前一种。
// - 审批回答核对（p1a design.md 决策 11）：SDK 写入的 control_response 回答的是录制里的审批请求时
//   （录制里那一行带 response.response.behavior），比对 behavior 是否相同，不同就记进 errors、以 1 退出。
// - 多次启动：createReplaySpawnSequence(scripts) 第 n 次启动用第 n 份录制，spawns 记下每次的启动参数；
//   启动次数超出时记错误，这个假进程以 1 退出。
// - stdin 结束后，吐完已触发的输出，按录制的退出码退出。kill() 立即以该信号退出。
// - 时间：timeScale 为 0（默认）时不按录制的时间间隔等待，只在行之间让出事件循环；
//   设成 1 按录制的节奏回放。
//
// 故障注入（属于"在真实录制基础上修改"，脚本文件头必须注明依据，见 recordings/faults/README.md）：
//   { kind: 'exit', beforeLine, code, signal? }  吐出录制文件第 beforeLine 行之前，以 code / signal 退出
//   { kind: 'delay', beforeLine, ms }            吐出第 beforeLine 行之前等 ms 毫秒
//   { kind: 'hold', beforeLine, until }          吐出第 beforeLine 行之前等 until（Promise）完成：测试自己决定什么时候放行，
//                                                不靠时间赛跑；只能在代码里构造，故障脚本文件里写不了（没有 until 的拒绝加载）。
//                                                until 完成后，同一份脚本之后的启动不再停；until 不要 reject（没人接）
//   { kind: 'replace', line, with: 'too_large' } 把第 line 行的消息加一个大字段，编码后超过帧上限
//   { kind: 'replace', line, with: 'too_deep' }  把第 line 行的消息加一个嵌套超过协议深度的字段
//   { kind: 'replace', line, with: 'control_error', error, error_code? }
//                                                把第 line 行的 control_response 换成 claude 拒绝的格式
//                                                {"type":"control_response","response":{"subtype":"error","request_id":..,"error":..}}
//                                                （格式取自录制 controls-reject，request_id 照常换成 SDK 发来的）
//   { kind: 'replace', line, with: 'rate_limit_rejected', resetsAt }
//                                                把第 line 行的 rate_limit_event 的 rate_limit_info.status 改成
//                                                rejected、resetsAt 改成给定值，其余字段不变（p1c design.md 决策 14）
// 行号是录制文件里的行号（从 1 数，第 1 行是 meta）。
//
// claude 命令行的回放（p2-manager design.md 决策 18「claude 命令行的回放」）：createCliReplay(scripts) 按启动参数
// 选录制（第一份 meta.args 和启动参数完全相同的），录制格式同上。和 SDK 回放的不同：
// - 录制里 err 的行写到 stderr（SDK 回放不吐 err 行）；
// - 录制里的输入都收到、输出都吐完后，录制以退出码结束的，不等 stdin 关上就按退出码退出（claude 命令行自己会退出）；
//   录制时由录制脚本结束进程的（退出记录带 killed: true），一直等到被 kill，stdin 关上也不退出
//   （中转端跑不需要输入的命令时会马上关上 stdin，真的 claude 照样运行，p2-manager review.md 第 69 条）；
// - 每次启动记下参数和环境变量（ReplaySpawnRecord.env）；参数对不上任何录制时记错误，假进程以 1 退出；
// - 写进 stdin 的内容不和录制比较：命令行的输入（如授权 code）不是 JSON，只按"第几行输入"推进回放，写错了也照样往下放。
//   要断言写进去的是什么，测试自己看 proc.inputs（每一行原文）。
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { MAX_FRAME_BYTES, MAX_JSON_DEPTH } from '../../protocol/src/index.ts';
import { LineSplitter } from './recording.ts';

export const RECORDINGS_DIR = fileURLToPath(new URL('../recordings/', import.meta.url));

export interface RecordLine {
  /** 录制文件里的行号（从 1 数）。 */
  fileLine: number;
  t: number;
  dir: 'in' | 'out' | 'err';
  line: string;
}

export type ReplayFault =
  | { kind: 'exit'; beforeLine: number; code: number | null; signal?: NodeJS.Signals }
  | { kind: 'delay'; beforeLine: number; ms: number }
  | { kind: 'hold'; beforeLine: number; until: Promise<void> }
  | { kind: 'replace'; line: number; with: 'too_large' | 'too_deep' }
  | { kind: 'replace'; line: number; with: 'control_error'; error: string; error_code?: string }
  | { kind: 'replace'; line: number; with: 'rate_limit_rejected'; resetsAt: number };

export interface ReplayScript {
  name: string;
  /** 录制时 claude 的启动参数（meta 行）。 */
  args: string[];
  lines: RecordLine[];
  /** killed：录制时这个进程是被录制脚本结束的，不是自己退出的。 */
  exit: { code: number | null; signal: NodeJS.Signals | null; killed?: boolean };
  faults: ReplayFault[];
}

/** 解析录制文件的文本。 */
export function parseRecording(text: string, name: string): ReplayScript {
  const lines: RecordLine[] = [];
  let exit: ReplayScript['exit'] | undefined;
  let args: string[] = [];
  text.split('\n').forEach((raw, i) => {
    if (raw.trim() === '') return;
    const rec = JSON.parse(raw) as Record<string, unknown>;
    if (rec.kind === 'meta') {
      if (Array.isArray(rec.args)) args = rec.args.map(String);
      return;
    }
    if (rec.kind === 'exit') {
      exit = { code: (rec.code as number | null) ?? null, signal: (rec.signal as NodeJS.Signals | null) ?? null };
      if (rec.killed === true) exit.killed = true;
      return;
    }
    if (rec.dir === 'in' || rec.dir === 'out' || rec.dir === 'err') {
      lines.push({ fileLine: i + 1, t: Number(rec.t) || 0, dir: rec.dir, line: String(rec.line) });
      return;
    }
    throw new Error(`${name}: unrecognized record at line ${i + 1}`);
  });
  if (exit === undefined) throw new Error(`${name}: recording has no exit record`);
  return { name, args, lines, exit, faults: [] };
}

/** 读 test-kit/recordings 下的录制，name 不带扩展名，如 'single'。 */
export function loadRecording(name: string): ReplayScript {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('invalid recording name');
  return parseRecording(readFileSync(path.join(RECORDINGS_DIR, `${name}.jsonl`), 'utf8'), name);
}

/**
 * 读 test-kit/recordings/faults 下的故障脚本：{"recording":"single","basis":"<依据>","faults":[...]}。
 * 没写 basis 的拒绝加载。
 */
export function loadFaultScript(name: string): ReplayScript {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('invalid fault script name');
  const spec = JSON.parse(readFileSync(path.join(RECORDINGS_DIR, 'faults', `${name}.json`), 'utf8')) as {
    recording: string;
    basis: string;
    faults: ReplayFault[];
  };
  if (typeof spec.basis !== 'string' || spec.basis.trim() === '') throw new Error(`${name}: fault script must state its basis`);
  return withFaults(loadRecording(spec.recording), spec.faults, name);
}

/** 给录制加上故障，返回新的脚本。 */
export function withFaults(script: ReplayScript, faults: ReplayFault[], name = script.name): ReplayScript {
  const outLines = new Set(script.lines.filter((l) => l.dir === 'out').map((l) => l.fileLine));
  for (const f of faults) {
    const at = f.kind === 'replace' ? f.line : f.beforeLine;
    if (!outLines.has(at)) throw new Error(`${name}: fault refers to line ${at}, which is not an out line`);
    if (f.kind === 'hold' && typeof (f.until as unknown as { then?: unknown } | undefined)?.then !== 'function') throw new Error(`${name}: hold fault needs an until promise`);
    if (f.kind === 'replace' && f.with === 'control_error') {
      const obj = parse(script.lines.find((l) => l.fileLine === at)!.line);
      if (obj?.type !== 'control_response') throw new Error(`${name}: control_error fault refers to line ${at}, which is not a control_response`);
      if (typeof f.error !== 'string' || f.error === '') throw new Error(`${name}: control_error fault needs an error text`);
    }
    if (f.kind === 'replace' && f.with === 'rate_limit_rejected') {
      const obj = parse(script.lines.find((l) => l.fileLine === at)!.line);
      if (obj?.type !== 'rate_limit_event') throw new Error(`${name}: rate_limit_rejected fault refers to line ${at}, which is not a rate_limit_event`);
      if (!Number.isInteger(f.resetsAt)) throw new Error(`${name}: rate_limit_rejected fault needs an integer resetsAt`);
    }
  }
  return { ...script, name, faults: [...script.faults, ...faults] };
}

function parse(line: string): Record<string, any> | undefined {
  try {
    const v = JSON.parse(line);
    return typeof v === 'object' && v !== null ? v : undefined;
  } catch {
    return undefined;
  }
}

/** 启动参数里某个选项的值：--name=<值> 或 --name <值>。 */
export function argValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    if (a === name && i + 1 < args.length) return args[i + 1];
  }
  return undefined;
}

/** 启动参数里的 Claude 对话 ID（--session-id 或 --resume）。 */
export function sessionIdArg(args: readonly string[]): string | undefined {
  return argValue(args, '--session-id') ?? argValue(args, '--resume');
}

/** 录制里的 Claude 对话 ID：启动参数里的，没有时取第一条带 session_id 的 out 行。 */
function recordedSessionId(script: ReplayScript): string | undefined {
  const fromArgs = sessionIdArg(script.args);
  if (fromArgs !== undefined) return fromArgs;
  for (const l of script.lines) {
    if (l.dir !== 'out') continue;
    const id = parse(l.line)?.session_id;
    if (typeof id === 'string' && id !== '') return id;
  }
  return undefined;
}

function approvalBehavior(obj: Record<string, any> | undefined): string | undefined {
  if (obj?.type !== 'control_response') return undefined;
  const b = obj.response?.response?.behavior;
  return typeof b === 'string' ? b : undefined;
}

function inputKey(obj: Record<string, any> | undefined): string {
  if (obj === undefined) return '(not json)';
  return obj.type === 'control_request' ? `control_request:${obj.request?.subtype}` : String(obj.type);
}

/** 嵌套 depth 层的对象。 */
function nested(depth: number): unknown {
  let v: unknown = {};
  for (let i = 1; i < depth; i++) v = { n: v };
  return v;
}

export interface ReplayOptions {
  /** 按录制时间间隔回放的比例，默认 0（不等待）。 */
  timeScale?: number;
  /** 每次 SDK 启动"claude"时回调，可以拿到假进程做断言（收到的输入、错误）。 */
  onSpawn?: (proc: ReplayProcess) => void;
}

/** 假的 claude 子进程。 */
export class ReplayProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  /** 命令行回放时吐录制里 err 的行；SDK 回放时不写。 */
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  /** SDK 写进来的每一行。 */
  readonly inputs: string[] = [];
  /** SDK 写进来的每一行，解析成对象（不是 JSON 对象的行为 undefined），和 inputs 一一对应。 */
  readonly inputMessages: Array<Record<string, any> | undefined> = [];
  /** 这次启动的参数（SDK 传给 spawnClaudeCodeProcess 的 args）。 */
  readonly args: string[];
  /** 吐给 SDK 的每一行（替换动态字段、注入故障之后的）。 */
  readonly outputs: string[] = [];
  /** 回放出错的说明（输入对不上等）。测试应当断言它为空。 */
  readonly errors: string[] = [];
  readonly spawnOptions: SpawnOptions;

  private readonly script: ReplayScript;
  private readonly timeScale: number;
  /** 命令行回放：吐 err 行，输入收齐、输出吐完就按录制的退出码退出。 */
  private readonly cli: boolean;
  private readonly expectedInputs: Array<{ line: RecordLine; obj: Record<string, any> | undefined }>;
  private readonly outs: Array<{ line: RecordLine; trigger: number }>;
  private received = 0;
  private next = 0;
  private pumping = false;
  private stdinEnded = false;
  private exited = false;
  private lastT = 0;
  private readonly requestIds = new Map<string, string>();
  /** 录制里的 Claude 对话 ID 和这次启动的，不需要替换时为 undefined。 */
  private readonly sessionSwap: { from: string; to: string } | undefined;

  constructor(script: ReplayScript, spawnOptions: SpawnOptions, timeScale: number, cli = false) {
    super();
    this.script = script;
    this.spawnOptions = spawnOptions;
    this.args = [...(spawnOptions.args ?? [])];
    this.timeScale = timeScale;
    this.cli = cli;
    const from = recordedSessionId(script);
    const to = sessionIdArg(this.args);
    this.sessionSwap = from !== undefined && to !== undefined && from !== to ? { from, to } : undefined;
    this.expectedInputs = script.lines.filter((l) => l.dir === 'in').map((line) => ({ line, obj: parse(line.line) }));
    // 每条 out 行的触发输入
    const controlIndex = new Map<string, number>();
    this.expectedInputs.forEach((e, i) => {
      if (e.obj?.type === 'control_request' && typeof e.obj.request_id === 'string') controlIndex.set(e.obj.request_id, i);
    });
    this.outs = [];
    let lastIn = -1;
    for (const line of script.lines) {
      if (line.dir === 'in') lastIn++;
      if (line.dir !== 'out' && !(cli && line.dir === 'err')) continue;
      const obj = parse(line.line);
      const rid = obj?.type === 'control_response' ? obj.response?.request_id : undefined;
      const trigger = typeof rid === 'string' && controlIndex.has(rid) ? controlIndex.get(rid)! : lastIn;
      this.outs.push({ line, trigger });
    }

    const splitter = new LineSplitter((l) => this.onInput(l));
    this.stdin.on('data', (chunk: Buffer) => splitter.push(chunk));
    this.stdin.on('end', () => {
      splitter.end();
      this.stdinEnded = true;
      this.pump();
    });
    this.stdout.on('error', () => {});
    this.stderr.on('error', () => {});
    setImmediate(() => this.pump());
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exited) return false;
    this.killed = true;
    setImmediate(() => this.exit(null, signal));
    return true;
  }

  /** 让这个假进程以 1 退出，并记下原因（多次启动超出录制份数时用）。 */
  abort(message: string): void {
    this.fail(message);
  }

  private onInput(line: string): void {
    if (this.exited) return;
    this.inputs.push(line);
    const obj = parse(line);
    this.inputMessages.push(obj);
    const expected = this.expectedInputs[this.received];
    if (expected === undefined) {
      this.fail(`unexpected input after the end of ${this.script.name}: ${inputKey(obj)}`);
      return;
    }
    if (inputKey(obj) !== inputKey(expected.obj)) {
      this.fail(`input mismatch in ${this.script.name} at line ${expected.line.fileLine}: expected ${inputKey(expected.obj)}, got ${inputKey(obj)}`);
      return;
    }
    const recordedAnswer = approvalBehavior(expected.obj);
    if (recordedAnswer !== undefined && approvalBehavior(obj) !== recordedAnswer) {
      this.fail(`approval answer mismatch in ${this.script.name} at line ${expected.line.fileLine}: expected ${recordedAnswer}, got ${approvalBehavior(obj) ?? '(none)'}`);
      return;
    }
    if (obj?.type === 'control_request' && typeof expected.obj?.request_id === 'string' && typeof obj.request_id === 'string') {
      this.requestIds.set(expected.obj.request_id, obj.request_id);
    }
    this.received++;
    this.pump();
  }

  private fail(message: string): void {
    this.errors.push(message);
    this.exit(1, null);
  }

  private faultsAt(fileLine: number): ReplayFault[] {
    return this.script.faults.filter((f) => (f.kind === 'replace' ? f.line : f.beforeLine) === fileLine);
  }

  private render(entry: RecordLine): string {
    let text = entry.line;
    if (this.sessionSwap !== undefined) text = text.split(this.sessionSwap.from).join(this.sessionSwap.to);
    const replace = this.faultsAt(entry.fileLine).find((f) => f.kind === 'replace');
    const obj = parse(text);
    if (obj !== undefined && obj.type === 'control_response' && this.requestIds.has(obj.response?.request_id)) {
      obj.response.request_id = this.requestIds.get(obj.response.request_id);
      text = JSON.stringify(obj);
    }
    if (replace !== undefined && replace.kind === 'replace' && replace.with === 'control_error') {
      const requestId = parse(text)?.response?.request_id;
      const response: Record<string, unknown> = { subtype: 'error', request_id: requestId, error: replace.error };
      if (replace.error_code !== undefined) response.error_code = replace.error_code;
      return JSON.stringify({ type: 'control_response', response });
    }
    if (replace !== undefined && replace.kind === 'replace' && replace.with === 'rate_limit_rejected') {
      const o = parse(text) ?? {};
      o.rate_limit_info = { ...(o.rate_limit_info ?? {}), status: 'rejected', resetsAt: replace.resetsAt };
      return JSON.stringify(o);
    }
    if (replace !== undefined && replace.kind === 'replace') {
      const o = parse(text) ?? {};
      if (replace.with === 'too_large') o.deepsea_test_padding = 'x'.repeat(MAX_FRAME_BYTES);
      else o.deepsea_test_nested = nested(MAX_JSON_DEPTH + 4);
      text = JSON.stringify(o);
    }
    return text;
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.exited) return;
    this.pumping = true;
    try {
      while (!this.exited && this.next < this.outs.length && this.outs[this.next]!.trigger < this.received) {
        const { line } = this.outs[this.next]!;
        const wait = this.timeScale > 0 ? Math.max(0, (line.t - this.lastT) * this.timeScale) : 0;
        this.lastT = line.t;
        for (const f of this.faultsAt(line.fileLine)) {
          if (f.kind === 'delay') await new Promise((r) => setTimeout(r, f.ms));
          if (f.kind === 'hold') await f.until;
          if (f.kind === 'exit') {
            this.exit(f.code, f.signal ?? null);
            return;
          }
        }
        await new Promise((r) => (wait > 0 ? setTimeout(r, wait) : setImmediate(r)));
        if (this.exited) return;
        const rendered = this.render(line);
        this.outputs.push(rendered);
        (line.dir === 'err' ? this.stderr : this.stdout).write(`${rendered}\n`);
        this.next++;
      }
      const selfExit =
        this.cli &&
        this.script.exit.killed !== true &&
        this.received >= this.expectedInputs.length &&
        this.next >= this.outs.length;
      // 命令行回放里录制时被结束的（killed）：真的进程 stdin 关上也不退出（如 auth-logout-hang），只等 kill
      const stdinEnds = this.stdinEnded && !(this.cli && this.script.exit.killed === true);
      if ((stdinEnds || selfExit) && !this.exited) this.exit(this.script.exit.code, this.script.exit.signal);
    } finally {
      this.pumping = false;
    }
  }

  private exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
  }
}

/** 返回一个按脚本回放的 spawnClaudeCodeProcess。每次调用（每个会话）都从脚本开头回放。 */
export function createReplaySpawn(script: ReplayScript, options: ReplayOptions = {}): (spawnOptions: SpawnOptions) => SpawnedProcess {
  return (spawnOptions) => {
    const proc = new ReplayProcess(script, spawnOptions, options.timeScale ?? 0);
    options.onSpawn?.(proc);
    return proc;
  };
}

/** 一次启动的记录。 */
export interface ReplaySpawnRecord {
  /** SDK 传给 spawnClaudeCodeProcess 的参数。 */
  args: string[];
  /** 启动时传入的环境变量（没传时为 undefined）。 */
  env: Record<string, string | undefined> | undefined;
  proc: ReplayProcess;
}

export interface ReplaySpawnSequence {
  /** 交给 SDK（或中转端）的 spawnClaudeCodeProcess。 */
  spawn: (spawnOptions: SpawnOptions) => SpawnedProcess;
  /** 每次启动的记录，按启动顺序；超出录制份数的那次也在里面。 */
  readonly spawns: ReplaySpawnRecord[];
  /** 启动次数超出录制份数等错误。各假进程自己的错误在 spawns[i].proc.errors。 */
  readonly errors: string[];
}

/** 空的录制：超出录制份数的启动用它，进程立即以 1 退出。 */
const BEYOND_SEQUENCE: ReplayScript = { name: '(beyond sequence)', args: [], lines: [], exit: { code: 1, signal: null }, faults: [] };

/**
 * 按顺序给多次启动各配一份录制（p1a design.md 决策 11）：第 n 次启动用 scripts[n-1]。
 * 启动次数超出时把错误记进 errors 和那个假进程的 errors，并让它以 1 退出。
 */
export function createReplaySpawnSequence(scripts: ReplayScript[], options: ReplayOptions = {}): ReplaySpawnSequence {
  if (scripts.length === 0) throw new Error('at least one script is required');
  const spawns: ReplaySpawnRecord[] = [];
  const errors: string[] = [];
  const spawn = (spawnOptions: SpawnOptions): SpawnedProcess => {
    const n = spawns.length;
    const script = scripts[n] ?? BEYOND_SEQUENCE;
    const proc = new ReplayProcess(script, spawnOptions, options.timeScale ?? 0);
    spawns.push({ args: proc.args, env: spawnOptions.env, proc });
    options.onSpawn?.(proc);
    if (n >= scripts.length) {
      const message = `spawn #${n + 1} exceeds the ${scripts.length} recording(s) of the sequence`;
      errors.push(message);
      // 等 SDK 接好监听再退出。
      setImmediate(() => proc.abort(message));
    }
    return proc;
  };
  return { spawn, spawns, errors };
}

/**
 * test-kit/fixtures/claude-cli/manager 下的 claude 命令行录制（p2-manager 决策 18），给管理端和中转端的测试用。
 * 和上一层给使用端假 claude 的录制分开放：那边按参数取排序后第一个匹配的录制，
 * 同参数的 mcp-list-vm、mcp-list-connectors 放在一起会抢掉 mcp-list。
 */
export const MANAGER_CLI_FIXTURES_DIR = fileURLToPath(new URL('../fixtures/claude-cli/manager/', import.meta.url));

/** 读 test-kit/fixtures/claude-cli/manager 下的命令行录制，name 不带扩展名，如 'auth-status'。 */
export function loadCliRecording(name: string): ReplayScript {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('invalid recording name');
  return parseRecording(readFileSync(path.join(MANAGER_CLI_FIXTURES_DIR, `${name}.jsonl`), 'utf8'), name);
}

export interface CliReplay {
  /** 启动一次"claude <args>"。交给中转端的 spawnClaudeCli。 */
  spawn: (args: readonly string[], options?: { env?: Record<string, string | undefined>; cwd?: string }) => ReplayProcess;
  /** 每次启动的记录，按启动顺序。 */
  readonly spawns: ReplaySpawnRecord[];
  /** 参数对不上任何录制等错误。各假进程自己的错误在 spawns[i].proc.errors。 */
  readonly errors: string[];
}

/**
 * claude 命令行的回放（见文件头）：每次启动按参数选第一份 meta.args 完全相同的录制。
 * 一份录制可以被选中多次，每次都从头回放。不比较写进 stdin 的内容，要断言它用 spawns[i].proc.inputs。
 */
export function createCliReplay(scripts: ReplayScript[], options: ReplayOptions = {}): CliReplay {
  const spawns: ReplaySpawnRecord[] = [];
  const errors: string[] = [];
  const spawn: CliReplay['spawn'] = (args, opts = {}) => {
    const script = scripts.find((s) => s.args.length === args.length && s.args.every((a, i) => a === args[i]));
    const spawnOptions = {
      command: 'claude',
      args: [...args],
      cwd: opts.cwd ?? process.cwd(),
      env: opts.env ?? {},
      signal: new AbortController().signal,
    } as SpawnOptions;
    const proc = new ReplayProcess(script ?? BEYOND_SEQUENCE, spawnOptions, options.timeScale ?? 0, true);
    spawns.push({ args: proc.args, env: opts.env, proc });
    options.onSpawn?.(proc);
    if (script === undefined) {
      const message = `no recording for claude ${args.join(' ')}`;
      errors.push(message);
      setImmediate(() => proc.abort(message));
    }
    return proc;
  };
  return { spawn, spawns, errors };
}
