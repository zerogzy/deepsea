// 会话和事件流场景测试共用的小工具（不是测试文件）。只依赖接口定义、测试脚手架和协议包，不依赖中转端实现。
//
// 测试拓扑：test-kit 的网关（真实 WSS）+ startTestAgent（真实中转端，claude 换成按录制回放的模拟进程）
// + gw.connectClient 开的使用端连接。使用端发的 RPC 和收到的事件都经过网关转发。
import { expect } from 'vitest';
import { ID_PATTERN, MAX_ID_LENGTH } from '@moor/protocol';
import type { Method, SessionInfo } from '@moor/protocol';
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
import type { FindConversation } from '../../src/sessions.ts';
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
  return expectNewSessionResult(await ok(client, 'session.open', params));
}

/** 经 openSession 或 expectNewSessionResult 开出的会话的 claudeSessionId。 */
export function claudeSessionIdOf(sid: string): string {
  const id = claudeSessionIds.get(sid);
  if (id === undefined) throw new Error(`session ${sid} was not opened through openSession`);
  return id;
}

/** session.list 里这个会话应有的一项：claudeSessionId 取开会话时返回的，pending 默认 0。 */
export function listed(sid: string, state: SessionInfo['state'], lastSeq: number, pending = 0): SessionInfo {
  return { sid, state, lastSeq, claudeSessionId: claudeSessionIdOf(sid), pending };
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
export const isMoor = (e: Ev): boolean => typeof e.msg?.type === 'string' && e.msg.type.startsWith('moor_');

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

/** 进程是否已退出（有退出码或信号）。 */
export function exited(proc: ReplayProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- 审批和提问（规格 session-approval；接口 @moor/protocol 的 ControlRequestEvent、RequestSettledEvent、PermissionAnswer） ----

/** 中转端合成的审批请求事件。 */
export const isControlRequest = (e: Ev): boolean => e.msg?.type === 'control_request' && e.msg?.request?.subtype === 'can_use_tool';

/** 请求结束事件；给了 requestId 时只认这个请求的。 */
export function isSettled(requestId?: string): (e: Ev) => boolean {
  return (e) => e.msg?.type === 'moor_request_settled' && (requestId === undefined || e.msg?.request_id === requestId);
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
