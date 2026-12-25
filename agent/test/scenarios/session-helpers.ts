// 会话和事件流场景测试共用的小工具（不是测试文件）。只依赖接口定义、测试脚手架和协议包，不依赖中转端实现。
//
// 测试拓扑：test-kit 的网关（真实 WSS）+ startTestAgent（真实中转端，claude 换成按录制回放的模拟进程）
// + gw.connectClient 开的使用端连接。使用端发的 RPC 和收到的事件都经过网关转发。
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { ID_PATTERN, MAX_ID_LENGTH, PERMISSION_MODES } from '@deepsea/protocol';
import type { Method, PermissionMode, SessionInfo } from '@deepsea/protocol';
import { startTestAgent, startTestGateway } from '../../../packages/test-kit/src/index.ts';
import type {
  ReceivedFrame,
  ReplayProcess,
  TestAgent,
  TestAgentOptions,
  TestConnection,
  TestGateway,
  TestGatewayOptions,
} from '../../../packages/test-kit/src/index.ts';
import { isEvent, isResponse, sendRpc } from '../../../manager/test/scenarios/helpers.ts';
// 只取类型（接口定义），不依赖实现。
import type { FindConversation, FindMessage } from '../../src/sessions.ts';
import { Cleanups, waitUntil } from './agent-connection/helpers.ts';

export { Cleanups, waitUntil };

/** 默认配置下 agent-a 对应的使用端名字（同一个名字可以开多条连接）。 */
export const CLIENT = 'client-agent-a';

export interface Env {
  gw: TestGateway;
  agent: TestAgent;
  client: TestConnection;
}

/** 启动网关、测试中转端和一条使用端连接，全部登记到清理列表（按相反顺序关闭）。 */
export async function setup(cleanups: Cleanups, agentOptions: TestAgentOptions, gwOptions?: TestGatewayOptions): Promise<Env> {
  const gw = await startTestGateway(gwOptions);
  cleanups.add(() => gw.close());
  const agent = await startTestAgent(gw, agentOptions);
  cleanups.add(() => agent.close());
  const client = await gw.connectClient(CLIENT);
  return { gw, agent, client };
}

let rpcCounter = 0;

/** 发一个 RPC，等这个 id 的响应。params 为 undefined 时不带 params 字段。 */
export async function call(client: TestConnection, method: Method, params?: unknown, timeoutMs = 5000): Promise<ReceivedFrame> {
  const id = `t${++rpcCounter}`;
  sendRpc(client, id, method, params);
  return client.next(isResponse(id), timeoutMs);
}

/** 发一个 RPC，断言成功，返回 result。 */
export async function ok(client: TestConnection, method: Method, params?: unknown, timeoutMs = 5000): Promise<any> {
  const res = await call(client, method, params, timeoutMs);
  expect(res.error, `${method} failed: ${JSON.stringify(res.error)}`).toBeUndefined();
  return res.result;
}

/** 发一个 RPC，断言以给定错误码失败，返回 error。 */
export async function fails(client: TestConnection, method: Method, params: unknown, code: string, timeoutMs = 5000): Promise<any> {
  const res = await call(client, method, params, timeoutMs);
  expect(res.result, `${method} unexpectedly succeeded`).toBeUndefined();
  expect(res.error?.code).toBe(code);
  return res.error;
}

/** 格式与 claude stream-json 输入相同的用户消息。正文不影响回放内容。 */
export function userMessage(text: string): Record<string, unknown> {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

/** UUID 的格式（规格 agent-session「开会话」：claudeSessionId 是 UUID）。 */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** openSession 开出的会话各自的 claudeSessionId，供之后和 session.list 的结果比对。 */
const claudeSessionIds = new Map<string, string>();

/**
 * 断言 session.open 的结果是新会话的形状：sid 是合法的 ID，claudeSessionId 是 UUID，attached 为 false
 * （规格 agent-session「开会话 / 开一个新会话」）。记下 claudeSessionId，返回 sid。
 */
export function expectNewSessionResult(result: unknown): string {
  expect(result).toEqual({ sid: expect.any(String), claudeSessionId: expect.stringMatching(UUID_PATTERN), attached: false });
  const { sid, claudeSessionId } = result as { sid: string; claudeSessionId: string };
  expect(sid).toMatch(ID_PATTERN);
  expect(sid.length).toBeLessThanOrEqual(MAX_ID_LENGTH);
  claudeSessionIds.set(sid, claudeSessionId);
  return sid;
}

/** 开一个新会话，断言结果形状（见 expectNewSessionResult），返回 sid。 */
export async function openSession(client: TestConnection, params?: Record<string, unknown>): Promise<string> {
  const sid = expectNewSessionResult(await ok(client, 'session.open', params));
  // 记下开会话时带的设置，listed() 默认按它给出 session.list 里的设置部分。权限模式不记：中转端按 claude
  // 报告的模式更新（p1a design.md 决策 5），回放时取的是录制里的模式
  const p = (params ?? {}) as { cwd?: string; model?: string; effort?: SessionInfo['effort'] };
  openedSettings.set(sid, {
    ...defaultListedSettings(),
    ...(p.cwd === undefined ? {} : { cwd: path.resolve(p.cwd) }),
    ...(p.model === undefined ? {} : { model: p.model }),
    ...(p.effort === undefined ? {} : { effort: p.effort }),
  });
  return sid;
}

/** openSession 开出的会话在开会话时的设置。 */
const openedSettings = new Map<string, ListedSettings>();

/** 经 openSession 或 expectNewSessionResult 开出的会话的 claudeSessionId。 */
export function claudeSessionIdOf(sid: string): string {
  const id = claudeSessionIds.get(sid);
  if (id === undefined) throw new Error(`session ${sid} was not opened through openSession`);
  return id;
}

/** session.list 每项的设置部分（p1c design.md 决策 7）。 */
export type ListedSettings = Pick<SessionInfo, 'cwd' | 'model' | 'effort' | 'permissionMode' | 'backgroundTasks'>;

/**
 * 不带参数开的会话在 session.list 里的设置部分，家目录是测试中转端的默认 os.homedir()。
 * permissionMode 只要求是合法取值：回放时它跟着录制里 claude 报告的模式走，各份录制不同；具体取值由
 * agent-session/stop-and-list.int.test.ts「列出会话的设置」和 P1a 的权限模式测试断言，要断言时用 settings 覆盖。
 */
export function defaultListedSettings(): ListedSettings {
  return {
    cwd: path.resolve(os.homedir()),
    model: null,
    effort: null,
    permissionMode: expect.stringMatching(new RegExp('^(' + PERMISSION_MODES.join('|') + ')$')) as unknown as PermissionMode,
    backgroundTasks: 0,
  };
}

/**
 * session.list 里这个会话应有的一项：claudeSessionId 取开会话时返回的，pending 默认 0；设置部分默认取经
 * openSession 开会话时带的设置（没经 openSession 的取 defaultListedSettings()），之后改过的用 settings 覆盖。
 */
export function listed(
  sid: string,
  state: SessionInfo['state'],
  lastSeq: number,
  pending = 0,
  settings: Partial<ListedSettings> = {},
): SessionInfo {
  return { sid, state, lastSeq, claudeSessionId: claudeSessionIdOf(sid), pending, ...(openedSettings.get(sid) ?? defaultListedSettings()), ...settings };
}

export async function subscribe(client: TestConnection, sid: string, afterSeq: number): Promise<void> {
  expect(await ok(client, 'session.subscribe', { sid, afterSeq })).toEqual({});
}

export async function send(client: TestConnection, sid: string, text = 'hello'): Promise<void> {
  expect(await ok(client, 'session.send', { sid, message: userMessage(text) })).toEqual({});
}

export type ListedSession = SessionInfo;

export async function listSessions(client: TestConnection): Promise<ListedSession[]> {
  const result = await ok(client, 'session.list', {});
  return result.sessions as ListedSession[];
}

export async function getSession(client: TestConnection, sid: string): Promise<ListedSession> {
  const s = (await listSessions(client)).find((x) => x.sid === sid);
  if (s === undefined) throw new Error(`session ${sid} not listed`);
  return s;
}

/** 轮询 session.list，等会话满足条件。 */
export async function waitSession(
  client: TestConnection,
  sid: string,
  cond: (s: ListedSession) => boolean,
  timeoutMs = 5000,
): Promise<ListedSession> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await getSession(client, sid);
    if (cond(s)) return s;
    if (Date.now() > deadline) throw new Error(`session ${sid} did not reach the expected state within ${timeoutMs} ms: ${JSON.stringify(s)}`);
    await sleep(20);
  }
}

export interface Ev {
  seq: number;
  msg: any;
}

/** 这条连接上收到的、属于 sid 的事件（conn.frames 下标 from 之后），按到达顺序。 */
export function events(conn: TestConnection, sid: string, from = 0): Ev[] {
  return conn.frames
    .slice(from)
    .filter(isEvent(sid))
    .map((f: ReceivedFrame) => ({ seq: f.seq as number, msg: f.msg }));
}

/** 等下标 from 之后出现满足条件的事件，返回它。 */
export async function waitForEvent(
  conn: TestConnection,
  sid: string,
  pred: (e: Ev) => boolean,
  options: { from?: number; timeoutMs?: number } = {},
): Promise<Ev> {
  const { from = 0, timeoutMs = 5000 } = options;
  let hit: Ev | undefined;
  await waitUntil(() => (hit = events(conn, sid, from).find(pred)) !== undefined, timeoutMs, `event for ${sid}`);
  return hit!;
}

/** 等下标 from 之后收到至少 n 条 result 事件。 */
export async function waitForResults(conn: TestConnection, sid: string, n: number, options: { from?: number; timeoutMs?: number } = {}): Promise<void> {
  const { from = 0, timeoutMs = 5000 } = options;
  await waitUntil(() => events(conn, sid, from).filter((e) => e.msg?.type === 'result').length >= n, timeoutMs, `${n} result events for ${sid}`);
}

export const isDelta = (e: Ev): boolean => e.msg?.type === 'stream_event' && e.msg?.event?.type === 'content_block_delta';
export const isResult = (e: Ev): boolean => e.msg?.type === 'result';
export const isDeepSea = (e: Ev): boolean => typeof e.msg?.type === 'string' && e.msg.type.startsWith('deepsea_');

/** 从 first 开始、长度为 n 的连续整数。 */
export function range(first: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => first + i);
}

/** 断言事件序号从 first 开始连续递增。 */
export function expectConsecutive(evs: Ev[], first: number): void {
  expect(evs.length).toBeGreaterThan(0);
  expect(evs.map((e) => e.seq)).toEqual(range(first, evs.length));
}

/**
 * 模拟 claude 吐出的、SDK 会交给中转端的消息（按顺序，解析成对象）。
 * SDK 0.3.330 自己消费 control_response 和带 sdk_host_only 的消息，不交给调用方
 * （用这份录制驱动真实的 SDK 核对过：其余每一行都按原样、按顺序交出）。
 */
export function claudeMessages(proc: ReplayProcess): any[] {
  return proc.outputs
    .map((line) => JSON.parse(line))
    .filter((o) => o.type !== 'control_response' && o.sdk_host_only !== true);
}

/** 断言模拟 claude 没有回放错误（输入都对得上录制）。 */
export function expectNoReplayErrors(agent: TestAgent): void {
  for (const p of agent.claudes) expect(p.errors).toEqual([]);
}

/** 这条连接上收到的、sid 的 claude 初始化消息（type 为 system、subtype 为 init）。 */
export function initEvents(conn: TestConnection, sid: string, from = 0): Ev[] {
  return events(conn, sid, from).filter((e) => e.msg?.type === 'system' && e.msg?.subtype === 'init');
}

/** 假的查会话记录：只认 known 里的对话 ID（不管 cwd），记下每次调用的参数。 */
export interface FakeFindConversation {
  find: FindConversation;
  /** 认得的对话 ID，测试可以随时往里加。 */
  known: Set<string>;
  calls: Array<{ claudeSessionId: string; cwd: string }>;
}

export function fakeFindConversation(known: Iterable<string> = []): FakeFindConversation {
  const fake: FakeFindConversation = {
    known: new Set(known),
    calls: [],
    find: async (claudeSessionId, cwd) => {
      fake.calls.push({ claudeSessionId, cwd });
      return fake.known.has(claudeSessionId);
    },
  };
  return fake;
}

/** 假的查分叉点消息（p1c design.md 决策 6「分叉」）：只认 known 里的（对话 ID, 消息 uuid）对（不管 cwd），记下每次调用的参数。 */
export interface FakeFindMessage {
  find: FindMessage;
  /** 认得的消息，键为 `${claudeSessionId}/${messageUuid}`；用 add 往里加。 */
  known: Set<string>;
  add(claudeSessionId: string, messageUuid: string): void;
  calls: Array<{ claudeSessionId: string; messageUuid: string; cwd: string }>;
}

export function fakeFindMessage(): FakeFindMessage {
  const fake: FakeFindMessage = {
    known: new Set(),
    calls: [],
    add: (claudeSessionId, messageUuid) => {
      fake.known.add(`${claudeSessionId}/${messageUuid}`);
    },
    find: async (claudeSessionId, messageUuid, cwd) => {
      fake.calls.push({ claudeSessionId, messageUuid, cwd });
      return fake.known.has(`${claudeSessionId}/${messageUuid}`);
    },
  };
  return fake;
}

/** SDK 写给模拟 claude 的 initialize 控制请求的 request（inputMessages 里第一条 subtype 为 initialize 的）。没有时报错。 */
export function initializeRequest(proc: ReplayProcess): Record<string, any> {
  const m = proc.inputMessages.find((x) => x?.type === 'control_request' && x?.request?.subtype === 'initialize');
  if (m === undefined) throw new Error('claude received no initialize request');
  return m.request as Record<string, any>;
}

/**
 * 启动参数里 --disallowedTools 的全部值。SDK 0.3.330 写成一个参数 `--disallowedTools=<值1>,<值2>,...`
 * （sdk.mjs：`et("--disallowedTools", F.join(","))`，et 拼成 `${name}=${value}`）；这里也认 `--disallowedTools <值>` 的写法
 * 和出现多次的情况。Skill 名和规范化后的 MCP 名都不含逗号，按逗号拆开不会拆错。
 */
export function disallowedToolsArg(args: readonly string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--disallowedTools=')) values.push(a.slice('--disallowedTools='.length));
    else if (a === '--disallowedTools' && i + 1 < args.length) values.push(args[++i]!);
  }
  return values.flatMap((v) => v.split(',')).filter((v) => v !== '');
}

/** 进程是否已退出（有退出码或信号）。 */
export function exited(proc: ReplayProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- 审批和提问（规格 session-approval；接口 @deepsea/protocol 的 ControlRequestEvent、RequestSettledEvent、PermissionAnswer） ----

/** 中转端合成的审批请求事件。 */
export const isControlRequest = (e: Ev): boolean => e.msg?.type === 'control_request' && e.msg?.request?.subtype === 'can_use_tool';

/** 请求结束事件；给了 requestId 时只认这个请求的。 */
export function isSettled(requestId?: string): (e: Ev) => boolean {
  return (e) => e.msg?.type === 'deepsea_request_settled' && (requestId === undefined || e.msg?.request_id === requestId);
}

/** 等下标 from 之后出现一条审批请求事件，返回它。默认只等 3 秒，比 vitest 的单个测试超时短，没等到时报出是哪一步。 */
export async function waitForControlRequest(conn: TestConnection, sid: string, options: { from?: number; timeoutMs?: number } = {}): Promise<Ev> {
  return waitForEvent(conn, sid, isControlRequest, { timeoutMs: 3000, ...options });
}

/** 调用 session.answer，返回原始响应（由调用方断言成功或错误码）。 */
export async function answer(client: TestConnection, sid: string, requestId: string, response: unknown): Promise<ReceivedFrame> {
  return call(client, 'session.answer', { sid, requestId, response });
}

/**
 * SDK 交给模拟 claude 的审批回答（inputMessages 里 type 为 control_response 的行），按写入顺序。
 * 每项是 { requestId: 线上的 request_id, response: 回答本身（behavior、updatedInput、updatedPermissions、message、interrupt…） }。
 */
export function answersGiven(proc: ReplayProcess): Array<{ requestId: unknown; response: any }> {
  return proc.inputMessages
    .filter((m) => m?.type === 'control_response')
    .map((m) => ({ requestId: m!.response?.request_id, response: m!.response?.response }));
}

/** 等模拟 claude 收到至少 n 条审批回答。 */
export async function waitForAnswers(proc: ReplayProcess, n: number, timeoutMs = 5000): Promise<void> {
  await waitUntil(() => answersGiven(proc).length >= n, timeoutMs, `${n} answers delivered to claude`);
}

/** claude 的工具结果消息（type 为 user、content 里有这个工具调用 ID 的 tool_result）。 */
export function isToolResult(toolUseId: string): (e: Ev) => boolean {
  return (e) =>
    e.msg?.type === 'user' &&
    Array.isArray(e.msg?.message?.content) &&
    e.msg.message.content.some((c: any) => c?.type === 'tool_result' && c?.tool_use_id === toolUseId);
}

/** 录制里 claude 发出的第一条 can_use_tool 审批请求（线上格式，解析成对象）。 */
export function recordedPermissionRequest(script: { lines: Array<{ dir: string; line: string }> }): any {
  for (const l of script.lines) {
    if (l.dir !== 'out') continue;
    let o: any;
    try {
      o = JSON.parse(l.line);
    } catch {
      continue;
    }
    if (o?.type === 'control_request' && o?.request?.subtype === 'can_use_tool') return o;
  }
  throw new Error('recording has no can_use_tool request');
}

// ---- 空闲回收（规格 session-idle-reclaim；接口 @deepsea/protocol 的 SessionStateEvent、AgentOptions.reclaim） ----

/** 休眠事件；给了 reason 时只认这个原因的。 */
export function isDormant(reason?: 'idle' | 'unattended'): (e: Ev) => boolean {
  return (e) => e.msg?.type === 'deepsea_session_state' && e.msg?.state === 'dormant' && (reason === undefined || e.msg?.reason === reason);
}

/** 这条连接上每一帧的到达时刻（Date.now()），下标和 conn.frames 一一对应。 */
export interface Arrivals {
  /** 第一条属于 sid、满足条件的事件的到达时刻；没有这样的事件，或它在开始记录之前就到了，报错。 */
  timeOf(sid: string, pred: (e: Ev) => boolean): number;
}

/**
 * 开始记录这条连接上每一帧的到达时刻。要在事件到达之前调用（连接建好后立即调用）。
 * TestConnection 在构造时就注册了自己的 message 监听，这里注册得晚，回调时这一帧已经进了 conn.frames。
 */
export function trackArrivals(conn: TestConnection): Arrivals {
  const times: number[] = [];
  conn.ws.on('message', () => {
    times[conn.frames.length - 1] = Date.now();
  });
  return {
    timeOf(sid, pred) {
      for (let i = 0; i < conn.frames.length; i++) {
        const f = conn.frames[i];
        if (!isEvent(sid)(f) || !pred({ seq: f.seq as number, msg: f.msg })) continue;
        const t = times[i];
        if (t === undefined) throw new Error(`event of ${sid} arrived before trackArrivals was called`);
        return t;
      }
      throw new Error(`no matching event of ${sid}`);
    },
  };
}

/**
 * 轮询 session.list（不订阅），等会话变成 dormant，返回看到 dormant 的那次 session.list 响应之后的时刻。
 * 休眠一定发生在这个时刻之前，所以拿它和"不早于"的下限比较是可靠的。
 */
export async function waitDormantListed(client: TestConnection, sid: string, timeoutMs = 5000): Promise<number> {
  await waitSession(client, sid, (s) => s.state === 'dormant', timeoutMs);
  return Date.now();
}

/**
 * 前提断言：会话在第一轮结束之前没有休眠过，claude 只启动过一次。
 * 会话刚打开、还没发第一条消息时按规格就是空闲的，idleMs 很短时可能在第一条消息之前就休眠，
 * 之后的断言就失去前提。用了较短 idleMs 的测试在第一轮结束后调用它，让这种情况明确报出来。
 */
export function expectAwakeThroughFirstTurn(conn: TestConnection, sid: string, sequence: { readonly spawns: readonly unknown[] }): void {
  const evs = events(conn, sid);
  const first = evs.find(isResult);
  expect(first, 'first turn has not ended').toBeDefined();
  expect(evs.filter((e) => e.seq < first!.seq).some(isDormant()), 'session went dormant before its first turn ended').toBe(false);
  expect(sequence.spawns, 'claude was spawned more than once before the first turn ended').toHaveLength(1);
}

// ---- 控制指令（规格 session-control；接口 @deepsea/protocol 的 session.setModel / setEffort / setPermissionMode / stopTask、ControlFailedData） ----

/**
 * SDK 交给模拟 claude 的控制请求（inputMessages 里 type 为 control_request 的行的 request），按写入顺序。
 * 给了 subtype 时只取这一种（如 'set_model'、'apply_flag_settings'、'set_permission_mode'、'stop_task'）。
 */
export function controlRequestsGiven(proc: ReplayProcess, subtype?: string): any[] {
  return proc.inputMessages
    .filter((m) => m?.type === 'control_request' && (subtype === undefined || m?.request?.subtype === subtype))
    .map((m) => m!.request);
}

/**
 * 发一个控制指令，断言以 CONTROL_FAILED 失败，返回 error。给了 step 时 data 正好是 {reason, step}
 * （只有 session.interrupt 带 step，p2-manager design.md 决策 15「停止」），没给时正好是 {reason}。
 */
export async function controlFails(
  client: TestConnection,
  method: Method,
  params: unknown,
  reason: 'timeout' | 'rejected' | 'no_process',
  timeoutMs = 5000,
  step?: 'interrupt' | 'stop_task',
): Promise<any> {
  const error = await fails(client, method, params, 'CONTROL_FAILED', timeoutMs);
  expect(error.data).toEqual(step === undefined ? { reason } : { reason, step });
  return error;
}

/** claude 报告的后台任务集合（system / background_tasks_changed）。 */
export const isBackgroundTasks = (e: Ev): boolean => e.msg?.type === 'system' && e.msg?.subtype === 'background_tasks_changed';

/** claude 的任务结束通知（system / task_notification）；给了 taskId 时只认这个任务的。 */
export function isTaskNotification(taskId?: string): (e: Ev) => boolean {
  return (e) => e.msg?.type === 'system' && e.msg?.subtype === 'task_notification' && (taskId === undefined || e.msg?.task_id === taskId);
}
