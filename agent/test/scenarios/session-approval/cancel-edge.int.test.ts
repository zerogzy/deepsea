// 场景测试：session-approval / 请求结束时通知所有订阅者（请求事件超过上限时作废、关闭途中的新请求直接拒绝）
// 依据：openspec/changes/p1a-session-interaction/specs/session-approval/spec.md（「请求结束时通知所有订阅者」的
// 两个场景）；design.md 决策 6（作废时交给 claude 的 deny 带 interrupt: true，让这一轮立即停下；合成的 control_request
// 被换成 deepsea_event_omitted 时立即作废；关闭中 claude 又发来的审批请求不登记、不发事件，直接带 interrupt: true 拒绝）、
// 决策 11（回放核对审批回答的 behavior，inputMessages 记下 SDK 写入的每一行）；
// 接口 @deepsea/protocol 的 EventOmittedEvent、RequestSettledEvent、SessionStateEvent、MAX_JSON_DEPTH。
//
// 两条测试都在真实录制 perm-deny 的基础上修改（属于"在真实录制基础上修改"），只在测试里构造，不另存故障脚本：
//
// 「请求事件超过上限时作废」：把 perm-deny 里 claude 发出的审批请求（can_use_tool 的 control_request）那一行的
//   request.input 加一个嵌套 MAX_JSON_DEPTH + 4 层的字段 deepsea_test_nested，其余不变。中转端合成的 control_request
//   把 input 原样放进事件，必然超过事件的深度上限（MAX_JSON_DEPTH），被换成 deepsea_event_omitted。
//   test-kit 现成的 too_deep 故障把嵌套字段加在消息顶层，不进合成事件的 input，所以这里自己改 input。
//   中转端作废时交给 claude 的是 deny，和录制的回答 behavior 相同，回放之后照录制吐出这一轮剩下的输出并以 result 结束；
//   "这一轮停下"在回放里体现为 deny 带 interrupt: true（真实 claude 据此停下这一轮）。
//
// 「关闭途中的新请求直接拒绝」：在 perm-deny 里第一个审批请求的回答（in 行）之后，插入
//   (1) 一条 out 行：第二个审批请求，复制第一个请求那一行，换成新的 request_id 和 tool_use_id；
//   (2) 一条 in 行：对它的回答，复制第一个回答那一行，换成新的 request_id 和 toolUseID（behavior 仍是 deny）。
//   回放里每条 out 行由它之前最近的 in 行触发，所以第二个请求只在第一个回答写入之后才吐出；录制其余的输出由第二个
//   回答触发。第一个请求没人回答，它的回答只能来自 session.close 作废时中转端交给 claude 的 deny，因此第二个请求
//   一定是在关闭途中发出的（下面另有前提断言）。
//   SDK 带 canUseTool 时要等到第一个 result 才结束 claude 的标准输入，回放在标准输入结束后才退出；
//   closeTimeoutMs 设成 10 秒，远长于这几步所需，保证第二个请求在进程退出前到达。
import { afterEach, describe, expect, test } from 'vitest';
import { ID_PATTERN, MAX_JSON_DEPTH } from '@deepsea/protocol';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import type { RecordLine, ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  answersGiven,
  events,
  exited,
  expectNoReplayErrors,
  getSession,
  isControlRequest,
  isResult,
  isSettled,
  ok,
  openSession,
  recordedPermissionRequest,
  send,
  setup,
  sleep,
  subscribe,
  waitForAnswers,
  waitForControlRequest,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const isOmitted = (e: Ev): boolean => e.msg?.type === 'deepsea_event_omitted';
const isEnded = (e: Ev): boolean => e.msg?.type === 'deepsea_session_state' && e.msg?.state === 'ended';

/** 嵌套 depth 层的对象。 */
function nested(depth: number): unknown {
  let v: unknown = {};
  for (let i = 1; i < depth; i++) v = { n: v };
  return v;
}

function parsed(line: RecordLine): any {
  return JSON.parse(line.line);
}

/** 录制里 claude 发出的第一条 can_use_tool 请求那一行，和 SDK 对它的回答那一行。 */
function permissionLines(script: ReplayScript): { request: RecordLine; answer: RecordLine } {
  const request = script.lines.find((l) => {
    if (l.dir !== 'out') return false;
    const o = parsed(l);
    return o?.type === 'control_request' && o?.request?.subtype === 'can_use_tool';
  });
  if (request === undefined) throw new Error(`${script.name} has no can_use_tool request`);
  const rid = parsed(request).request_id;
  const answer = script.lines.find((l) => l.dir === 'in' && parsed(l)?.type === 'control_response' && parsed(l)?.response?.request_id === rid);
  if (answer === undefined) throw new Error(`${script.name} has no answer to the can_use_tool request`);
  return { request, answer };
}

/** perm-deny，审批请求的 input 加一个嵌套超过事件深度上限的字段（见文件头）。 */
function deepInputScript(): ReplayScript {
  const base = loadRecording('perm-deny');
  const { request } = permissionLines(base);
  const lines = base.lines.map((l) => {
    if (l !== request) return l;
    const o = parsed(l);
    o.request.input = { ...o.request.input, deepsea_test_nested: nested(MAX_JSON_DEPTH + 4) };
    return { ...l, line: JSON.stringify(o) };
  });
  return { ...base, name: 'perm-deny+deep-input', lines };
}

const SECOND_REQUEST_ID = '00000000-0000-4000-8000-0000000000f1';
const SECOND_TOOL_USE_ID = 'toolu_REDACTED_deepsea_second';

/** perm-deny，第一个回答之后插入第二个审批请求和对它的回答（见文件头）。行号按插入后的顺序重新编排。 */
function secondRequestScript(): ReplayScript {
  const base = loadRecording('perm-deny');
  const { request, answer } = permissionLines(base);
  const req2 = parsed(request);
  req2.request_id = SECOND_REQUEST_ID;
  req2.request.tool_use_id = SECOND_TOOL_USE_ID;
  const ans2 = parsed(answer);
  ans2.response.request_id = SECOND_REQUEST_ID;
  if (ans2.response.response?.toolUseID !== undefined) ans2.response.response.toolUseID = SECOND_TOOL_USE_ID;
  const lines: RecordLine[] = [];
  for (const l of base.lines) {
    lines.push(l);
    if (l === answer) {
      lines.push({ ...request, line: JSON.stringify(req2) });
      lines.push({ ...answer, line: JSON.stringify(ans2) });
    }
  }
  return { ...base, name: 'perm-deny+second-request', lines: lines.map((l, i) => ({ ...l, fileLine: i + 2 })) };
}

describe('session-approval / 请求结束时通知所有订阅者 / 请求事件超过上限时作废', () => {
  test('审批请求的参数嵌套超过事件深度上限：出现 deepsea_event_omitted 而没有 control_request，接着是 cancelled 的 settled；pending 为 0；claude 收到带 interrupt 的拒绝', async () => {
    const script = deepInputScript();
    const recorded = recordedPermissionRequest(script);
    // 前提：改过的请求 input 确实超过深度上限
    expect(JSON.stringify(recorded.request.input).split('{').length - 1).toBeGreaterThan(MAX_JSON_DEPTH);
    const { agent, client } = await setup(cleanups, { claude: script });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');

    const settled = await waitForEvent(client, sid, isSettled());
    expect(settled.msg).toEqual({ type: 'deepsea_request_settled', request_id: expect.any(String), outcome: 'cancelled' });
    expect(settled.msg.request_id).toMatch(ID_PATTERN);
    const evs = events(client, sid);
    // 合成的请求事件被换成占位事件，事件流里没有 control_request；占位事件在 settled 之前
    const omitted = evs.filter(isOmitted);
    expect(omitted).toHaveLength(1);
    expect(omitted[0]!.msg).toStrictEqual({ type: 'deepsea_event_omitted', reason: 'too_deep' });
    expect(omitted[0]!.seq).toBeLessThan(settled.seq);
    expect(evs.filter(isControlRequest)).toEqual([]);
    expect(evs.filter(isSettled())).toHaveLength(1);

    // 请求不再待回答
    expect((await getSession(client, sid)).pending).toBe(0);

    // claude 收到拒绝，带 interrupt: true，让这一轮停下；回答的是录制里的那个请求
    const proc = agent.claudes[0]!;
    await waitForAnswers(proc, 1);
    const given = answersGiven(proc);
    expect(given).toHaveLength(1);
    expect(given[0]!.requestId).toBe(recorded.request_id);
    expect(given[0]!.response.behavior).toBe('deny');
    expect(given[0]!.response.interrupt).toBe(true);

    // 回放之后照录制以 result 结束这一轮；没有别的请求事件
    await waitForResults(client, sid, 1);
    await sleep(200);
    expect(answersGiven(proc)).toHaveLength(1);
    expect(events(client, sid).filter(isControlRequest)).toEqual([]);
    expect(events(client, sid).filter(isSettled())).toHaveLength(1);
    expect((await getSession(client, sid)).pending).toBe(0);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 请求结束时通知所有订阅者 / 关闭途中的新请求直接拒绝', () => {
  test('待回答时 session.close，进程退出前 claude 又请求批准：第一个请求 cancelled；没有第二个请求的 control_request；claude 收到的两次回答都是带 interrupt 的拒绝', async () => {
    const script = secondRequestScript();
    const { agent, client } = await setup(cleanups, { claude: script, closeTimeoutMs: 10_000 });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const requestId = req.msg.request_id;
    const proc = agent.claudes[0]!;
    // 前提：关闭之前 claude 只发出了第一个请求，还没有任何回答
    const secondEmitted = (): boolean => proc.outputs.some((o) => JSON.parse(o)?.request_id === SECOND_REQUEST_ID);
    expect(secondEmitted()).toBe(false);
    expect(answersGiven(proc)).toEqual([]);

    expect(await ok(client, 'session.close', { sid })).toEqual({});
    const ended = await waitForEvent(client, sid, isEnded);
    expect(ended.msg).toEqual({ type: 'deepsea_session_state', state: 'ended', reason: 'closed' });

    // 前提：第二个请求确实在关闭途中由 claude 发出，并且被回答过（claude 收到两次回答），进程随后退出
    await waitForAnswers(proc, 2, 8000);
    await waitUntil(() => exited(proc), 8000, 'claude process exited');
    expect(secondEmitted()).toBe(true);
    const given = answersGiven(proc);
    expect(given.map((g) => g.requestId)).toEqual([recordedPermissionRequest(script).request_id, SECOND_REQUEST_ID]);
    // 两次回答都是拒绝，带 interrupt: true，这一轮停下
    for (const g of given) {
      expect(g.response.behavior).toBe('deny');
      expect(g.response.interrupt).toBe(true);
    }

    // 第一个请求以 cancelled 作废，在结束事件之前；事件流里只有第一个请求的 control_request，也没有第二个请求的 settled
    await sleep(200);
    const evs = events(client, sid);
    const settled = evs.filter(isSettled());
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeLessThan(ended.seq);
    expect(evs.filter(isControlRequest)).toEqual([req]);
    // 结束事件之后没有别的事件
    expect(evs.at(-1)).toEqual(ended);
    expect(evs.filter(isResult).every((e) => e.seq < ended.seq)).toBe(true);
    expectNoReplayErrors(agent);
  }, 20_000);
});
