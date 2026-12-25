// 命令行客户端场景测试共用的小工具（不是测试文件）。只依赖接口定义（packages/cli/src/main.ts 文件头的
// 用法和输出约定）、测试脚手架和录制，不依赖客户端实现。
//
// 测试拓扑：test-kit 的网关（真实 WSS）+ startTestAgent（真实中转端，claude 换成按录制回放的模拟进程）
// + 以子进程方式运行的 CLI（process.execPath + packages/cli/src/main.ts，经 spawnTracked 启动，按 PID 清理）。
// 测试自己另开一条使用端连接（gw.connectClient）用来准备会话、核对 session.list 和订阅结果。
import type { ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import {
  makeTempDir,
  spawnTracked,
  startTcpProxy,
  startTestAgent,
  startTestGateway,
} from '../../../../test-kit/src/index.ts';
import type {
  ReceivedFrame,
  ReplayProcess,
  ReplayScript,
  TcpProxy,
  TestAgent,
  TestAgentOptions,
  TestConnection,
  TestGateway,
} from '../../../../test-kit/src/index.ts';

/** CLI 入口。 */
export const CLI_MAIN = fileURLToPath(new URL('../../../src/main.ts', import.meta.url));

/** 默认配置下 agent-a 对应的使用端名字。 */
export const CLIENT = 'client-agent-a';

/** 假凭据：格式像 token，但不对任何网关有效。 */
export const FAKE_WRONG_TOKEN = 'deepsea-fake-wrong-token-3b8e1d7c9f2a4e6b0c1d2e3f4a5b6c7d';

/** 结束标记行（main.ts 输出约定）。 */
export const END_MARK = '[end]';

/** 会话提示（design.md 决策 10）：sid、Claude 对话 ID、接上已有会话时的 " (attached)"。 */
export const SESSION_PROMPT = /^deepsea: session (\S+) conversation (\S+?)( \(attached\))?$/;

export interface SessionPrompt {
  sid: string;
  claudeSessionId: string;
  attached: boolean;
}

/** 控制指令成功时的确认行（design.md 决策 10）。 */
export const OK_LINE = 'deepsea: ok';

export class Cleanups {
  private readonly fns: Array<() => Promise<void> | void> = [];
  add(fn: () => Promise<void> | void): void {
    this.fns.push(fn);
  }
  async run(): Promise<void> {
    for (const fn of this.fns.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // 清理失败不掩盖测试本身的结果
      }
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await sleep(10);
  }
}

// ---------------------------------------------------------------------------
// CLI 子进程

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * 继承当前环境，但去掉 DEEPSEA_URL、DEEPSEA_CA、DEEPSEA_TOKEN（免得开发机上设过的值混进来），再加上 extra。
 * extra 里值为 undefined 的键表示不设置。
 */
export function cliEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['DEEPSEA_URL', 'DEEPSEA_CA', 'DEEPSEA_TOKEN']) delete env[k];
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export interface CliOptions {
  /** 子进程的当前目录（download 不给本地路径时存到这里），默认继承测试进程的。 */
  cwd?: string;
}

/** 一个运行中的 CLI 子进程：收集标准输出和标准错误，提供等待工具。 */
export class Cli {
  readonly child: ChildProcess;
  stdout = '';
  stderr = '';
  exit: ExitInfo | undefined;
  private readonly waiters = new Set<() => void>();
  private readonly closed: Promise<ExitInfo>;

  constructor(args: string[], env: NodeJS.ProcessEnv, options: CliOptions = {}) {
    this.child = spawnTracked(process.execPath, [CLI_MAIN, ...args], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    this.child.stdout!.setEncoding('utf8');
    this.child.stderr!.setEncoding('utf8');
    this.child.stdout!.on('data', (d: string) => {
      this.stdout += d;
      this.notify();
    });
    this.child.stderr!.on('data', (d: string) => {
      this.stderr += d;
      this.notify();
    });
    // 子进程退出后再写标准输入会 EPIPE，这里吞掉，由断言去发现进程提前退出
    this.child.stdin!.on('error', () => {});
    // 管道都是本测试自己的，没有转交给别的进程，'close' 一定会来
    this.closed = new Promise((resolve) => {
      this.child.once('close', (code, signal) => {
        this.exit = { code, signal };
        resolve(this.exit);
        this.notify();
      });
    });
  }

  get running(): boolean {
    return this.exit === undefined;
  }

  /** 标准错误的每一行（不含空行）。 */
  stderrLines(): string[] {
    return this.stderr.split(/\r?\n/).filter((l) => l !== '');
  }

  /** 等条件成立；条件成立前进程退出也报错（带上输出，便于定位）。 */
  waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        if (cond()) {
          done();
          resolve();
          return true;
        }
        if (this.exit !== undefined) {
          done();
          reject(new Error(`CLI exited (${JSON.stringify(this.exit)}) before: ${what}\n${this.describe()}`));
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`${what} did not happen within ${timeoutMs} ms\n${this.describe()}`));
      }, timeoutMs);
      const waiter = (): void => void check();
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
      };
      if (!check()) this.waiters.add(waiter);
    });
  }

  waitStdout(cond: (stdout: string) => boolean, timeoutMs: number, what: string): Promise<void> {
    return this.waitFor(() => cond(this.stdout), timeoutMs, what);
  }

  /** 等标准错误出现完全等于 line 的一行。 */
  waitStderrLine(line: string | RegExp, timeoutMs: number): Promise<void> {
    const match = (l: string): boolean => (typeof line === 'string' ? l === line : line.test(l));
    return this.waitFor(() => this.stderrLines().some(match), timeoutMs, `stderr line ${String(line)}`);
  }

  /**
   * chat 开了新会话或接上会话后在标准错误打印的 sid。
   * 只用来取 sid（断线、Ctrl+C 等不以会话提示为被测对象的测试用）：P0 的 "deepsea: session <sid>" 和
   * P1a 的 "deepsea: session <sid> conversation <claudeSessionId>[ (attached)]" 都认。
   * 会话提示本身的格式由 sessionPrompt() 严格判断（规格 cli-client「交互式对话」，design.md 决策 10）。
   */
  async sessionId(timeoutMs = 10_000): Promise<string> {
    const re = /^deepsea: session (\S+)(?: conversation \S+(?: \(attached\))?)?$/;
    await this.waitStderrLine(re, timeoutMs);
    return re.exec(this.stderrLines().find((l) => re.test(l))!)![1]!;
  }

  /** 严格按 design.md 决策 10 的会话提示：deepsea: session <sid> conversation <claudeSessionId>，接上已有会话时末尾加 " (attached)"。 */
  async sessionPrompt(timeoutMs = 10_000): Promise<SessionPrompt> {
    await this.waitStderrLine(SESSION_PROMPT, timeoutMs);
    const lines = this.stderrLines().filter((l) => SESSION_PROMPT.test(l));
    expect(lines, 'session prompt printed more than once').toHaveLength(1);
    const m = SESSION_PROMPT.exec(lines[0]!)!;
    return { sid: m[1]!, claudeSessionId: m[2]!, attached: m[3] !== undefined };
  }

  /** 标准错误里完全等于 line 的行数。 */
  countStderr(line: string): number {
    return this.stderrLines().filter((l) => l === line).length;
  }

  /** 等标准错误里完全等于 line 的行达到 n 行。 */
  waitStderrCount(line: string, n: number, timeoutMs: number): Promise<void> {
    return this.waitFor(() => this.countStderr(line) >= n, timeoutMs, `${n} stderr line(s) ${JSON.stringify(line)}`);
  }

  /** 标准输出里结束标记的个数。 */
  endMarks(): number {
    return this.stdout.split(END_MARK).length - 1;
  }

  /** 等标准输出里出现 n 个结束标记。 */
  waitEndMarks(n: number, timeoutMs: number): Promise<void> {
    return this.waitFor(() => this.endMarks() >= n, timeoutMs, `${n} end mark(s)`);
  }

  writeLine(text: string): void {
    this.child.stdin!.write(`${text}\n`);
  }

  endInput(): void {
    this.child.stdin!.end();
  }

  /** 等进程结束（含输出读完），超时报错。 */
  async waitExit(timeoutMs: number): Promise<ExitInfo> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.closed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`CLI did not exit within ${timeoutMs} ms\n${this.describe()}`)), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  describe(): string {
    return `--- stdout ---\n${this.stdout}\n--- stderr ---\n${this.stderr}`;
  }

  private notify(): void {
    for (const w of [...this.waiters]) w();
  }
}

/** 启动 CLI。 */
export function runCli(args: string[], env: NodeJS.ProcessEnv, cleanups: Cleanups, options: CliOptions = {}): Cli {
  const cli = new Cli(args, env, options);
  cleanups.add(async () => {
    if (cli.running) {
      cli.child.kill('SIGKILL');
      await cli.waitExit(5000).catch(() => {});
    }
  });
  return cli;
}

// ---------------------------------------------------------------------------
// 测试环境

/** 把 CA 证书写进本次运行的临时目录，返回文件路径（CLI 的 --ca / DEEPSEA_CA 要的是文件）。 */
export function writeCaFile(ca: string): string {
  const file = path.join(makeTempDir('cli-ca'), 'ca.pem');
  writeFileSync(file, ca);
  return file;
}

/** 把 token 写进本次运行的临时目录，返回文件路径（--token-file 用）。 */
export function writeTokenFile(token: string): string {
  const file = path.join(makeTempDir('cli-token'), 'token');
  writeFileSync(file, token);
  return file;
}

export interface Env {
  gw: TestGateway;
  agent: TestAgent;
  /** 测试自己的使用端连接（准备会话、核对结果用）。 */
  client: TestConnection;
  caFile: string;
  /** agent-a 的使用端 token（假凭据，只对本测试网关有效）。 */
  token: string;
  /** 中转端经它连网关；没要求 viaProxy 时为 undefined。 */
  proxy: TcpProxy | undefined;
  /** CLI 的连接选项：--url、--ca。 */
  connArgs: string[];
  /** 带 DEEPSEA_TOKEN 的 CLI 环境。 */
  env: NodeJS.ProcessEnv;
}

/** 启动网关、测试中转端（可经 TCP 代理）和一条测试用的使用端连接，全部登记到清理列表。 */
export async function setup(
  cleanups: Cleanups,
  agentOptions: TestAgentOptions,
  options: { viaProxy?: boolean } = {},
): Promise<Env> {
  const gw = await startTestGateway();
  cleanups.add(() => gw.close());
  let proxy: TcpProxy | undefined;
  if (options.viaProxy === true) {
    proxy = await startTcpProxy(gw.port);
    const p = proxy;
    cleanups.add(() => p.close());
  }
  const agent = await startTestAgent(gw, { ...agentOptions, ...(proxy === undefined ? {} : { via: proxy }) });
  cleanups.add(() => agent.close());
  const client = await gw.connectClient(CLIENT);
  const caFile = writeCaFile(gw.ca);
  const token = gw.clientToken(CLIENT);
  return {
    gw,
    agent,
    client,
    caFile,
    token,
    proxy,
    connArgs: ['--url', `${gw.url}/client`, '--ca', caFile],
    env: cliEnv({ DEEPSEA_TOKEN: token }),
  };
}

/** 一个只记连接次数、立即断开的 TCP 监听（用来断言 CLI 没有发起连接）。端口由系统分配。 */
export interface ConnectionCounter {
  readonly port: number;
  count(): number;
  close(): Promise<void>;
}

export async function startConnectionCounter(): Promise<ConnectionCounter> {
  let n = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    n++;
    sockets.add(sock);
    sock.on('error', () => {});
    sock.on('close', () => sockets.delete(sock));
    sock.destroy();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    count: () => n,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

// ---------------------------------------------------------------------------
// 测试自己的使用端连接上的 RPC

let rpcCounter = 0;

export async function call(conn: TestConnection, method: string, params?: unknown, timeoutMs = 5000): Promise<ReceivedFrame> {
  const id = `cli-test-${++rpcCounter}`;
  conn.send(params === undefined ? { ch: 'rpc', id, method } : { ch: 'rpc', id, method, params });
  return conn.next((f) => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc' && f.method === undefined && f.id === id, timeoutMs);
}

export async function ok(conn: TestConnection, method: string, params?: unknown, timeoutMs = 5000): Promise<any> {
  const res = await call(conn, method, params, timeoutMs);
  expect(res.error, `${method} failed: ${JSON.stringify(res.error)}`).toBeUndefined();
  return res.result;
}

/** 格式与 claude stream-json 输入相同的用户消息。正文不影响回放内容。 */
export function userMessage(text: string): Record<string, unknown> {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

export interface ListedSession {
  sid: string;
  state: string;
  lastSeq: number;
  claudeSessionId: string;
  pending: number;
}

export async function listSessions(conn: TestConnection): Promise<ListedSession[]> {
  return (await ok(conn, 'session.list', {})).sessions as ListedSession[];
}

/** 这条连接上收到的、属于 sid 的事件。 */
export function events(conn: TestConnection, sid: string): Array<{ seq: number; msg: any }> {
  return conn.frames
    .filter((f: ReceivedFrame) => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid)
    .map((f: ReceivedFrame) => ({ seq: f.seq as number, msg: f.msg }));
}

// ---------------------------------------------------------------------------
// 录制

function parseLine(line: string): any {
  return JSON.parse(line);
}

/**
 * 录制里模拟 claude 吐出、SDK 会交给中转端（从而成为会话事件）的消息，按顺序，带录制文件行号。
 * SDK 0.3.330 自己消费 control_response 和带 sdk_host_only 的消息，不交给调用方
 * （与 agent/test/scenarios/session-helpers.ts 的 claudeMessages 同一规则）。
 */
export function eventMessages(script: ReplayScript): Array<{ fileLine: number; msg: any }> {
  return script.lines
    .filter((l) => l.dir === 'out')
    .map((l) => ({ fileLine: l.fileLine, msg: parseLine(l.line) }))
    .filter((e) => e.msg.type !== 'control_response' && e.msg.sdk_host_only !== true);
}

/** 录制里每一轮（以 result 结束）流式增量 text_delta 的文字拼起来，按轮次。 */
export function turnTexts(script: ReplayScript): string[] {
  const turns: string[] = [];
  let cur = '';
  for (const { msg } of eventMessages(script)) {
    if (msg.type === 'stream_event' && msg.event?.type === 'content_block_delta' && msg.event.delta?.type === 'text_delta') {
      cur += msg.event.delta.text as string;
    }
    if (msg.type === 'result') {
      turns.push(cur);
      cur = '';
    }
  }
  return turns;
}

/** 一轮在 CLI 标准输出上的样子：回复文字，必要时换行，再一行结束标记。 */
export function turnOutput(text: string): string {
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  return `${text}${sep}${END_MARK}\n`;
}

/** 录制里第一条满足条件的 out 行的行号。 */
export function outLine(script: ReplayScript, pred: (msg: any) => boolean): number {
  const hit = script.lines.find((l) => l.dir === 'out' && pred(parseLine(l.line)));
  if (hit === undefined) throw new Error(`${script.name}: no matching out line`);
  return hit.fileLine;
}

export const isTextDelta = (m: any): boolean =>
  m.type === 'stream_event' && m.event?.type === 'content_block_delta' && m.event.delta?.type === 'text_delta';

/** 模拟 claude 是否已经吐出满足条件的消息。 */
export function emitted(proc: ReplayProcess, pred: (msg: any) => boolean): boolean {
  return proc.outputs.some((l) => pred(parseLine(l)));
}

/** 模拟 claude 是否已经收到满足条件的输入。 */
export function received(proc: ReplayProcess, pred: (msg: any) => boolean): boolean {
  return proc.inputs.some((l) => {
    try {
      return pred(JSON.parse(l));
    } catch {
      return false;
    }
  });
}

/** 断言模拟 claude 没有回放错误（输入都对得上录制）。 */
export function expectNoReplayErrors(agent: TestAgent): void {
  for (const p of agent.claudes) expect(p.errors).toEqual([]);
}

// ---------------------------------------------------------------------------
// P1a：审批、控制指令、resume（接口 @deepsea/protocol 的 ControlRequestEvent、RequestSettledEvent、PermissionAnswer；
// 回放 ReplayProcess.inputMessages，见 test-kit/src/replay.ts 文件头）

/** 用户消息 content 里的文字：字符串原样，数组时拼起所有 text 块。 */
function contentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text as string);
    return parts.length === 0 ? undefined : parts.join('');
  }
  return undefined;
}

/** SDK 交给模拟 claude 的用户消息的文字，按写入顺序。 */
export function userTexts(proc: ReplayProcess): Array<string | undefined> {
  return proc.inputMessages.filter((m) => m?.type === 'user').map((m) => contentText(m!.message?.content));
}

/** SDK 交给模拟 claude 的审批回答（control_response 的 response.response），按写入顺序。 */
export function answersGiven(proc: ReplayProcess): any[] {
  return proc.inputMessages.filter((m) => m?.type === 'control_response').map((m) => m!.response?.response);
}

/** SDK 交给模拟 claude 的控制请求（control_request 的 request），给了 subtype 时只取这一种。 */
export function controlRequestsGiven(proc: ReplayProcess, subtype?: string): any[] {
  return proc.inputMessages
    .filter((m) => m?.type === 'control_request' && (subtype === undefined || m?.request?.subtype === subtype))
    .map((m) => m!.request);
}

/** 录制里 claude 发出的第一条 can_use_tool 审批请求（解析成对象）。 */
export function recordedPermissionRequest(script: ReplayScript): any {
  for (const l of script.lines) {
    if (l.dir !== 'out') continue;
    const o = parseLine(l.line);
    if (o?.type === 'control_request' && o?.request?.subtype === 'can_use_tool') return o;
  }
  throw new Error(`${script.name}: recording has no can_use_tool request`);
}

/** 中转端合成的审批请求事件。 */
export const isControlRequest = (m: any): boolean => m?.type === 'control_request' && m?.request?.subtype === 'can_use_tool';

/** 等测试自己的连接上出现 sid 的一条满足条件的事件，返回它。 */
export async function waitEvent(conn: TestConnection, sid: string, pred: (msg: any) => boolean, timeoutMs = 5000): Promise<{ seq: number; msg: any }> {
  await waitUntil(() => events(conn, sid).some((e) => pred(e.msg)), timeoutMs, `event of ${sid}`);
  return events(conn, sid).find((e) => pred(e.msg))!;
}

/** 假的查会话记录（design.md 决策 3）：只认 known 里的对话 ID（不管 cwd），记下每次调用。 */
export type FindConversationFn = NonNullable<TestAgentOptions['findConversation']>;

export interface FakeFindConversation {
  find: FindConversationFn;
  known: Set<string>;
  calls: Array<{ claudeSessionId: string; cwd: string }>;
}

export function fakeFindConversation(known: Iterable<string> = []): FakeFindConversation {
  const fake: FakeFindConversation = {
    known: new Set(known),
    calls: [],
    find: async (claudeSessionId: string, cwd: string) => {
      fake.calls.push({ claudeSessionId, cwd });
      return fake.known.has(claudeSessionId);
    },
  };
  return fake;
}
