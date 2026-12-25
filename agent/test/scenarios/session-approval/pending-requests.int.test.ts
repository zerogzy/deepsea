// 场景测试：session-approval「列出待回答的请求」（有一个待回答的请求、没订阅过的使用端拿到请求并回答、回答之后、
// 会话已休眠、会话不存在）。
// 依据：openspec/changes/p1c-desktop-client/specs/session-approval/spec.md 的这条需求；
// design.md 决策 6「pendingRequests」（存下发布时的 ControlRequestEvent，按出现顺序；休眠和已结束的会话返回空数组）、
// 决策 7（MethodSpec['session.pendingRequests']：params {sid}，result {requests: ControlRequestEvent[]}）。
// 接口：@deepsea/protocol 的 MethodSpec['session.pendingRequests']、ControlRequestEvent。
// sid 参数本身的校验在 packages/protocol/test/scenarios/agent-session/interrupt-params.test.ts。
//
// 录制 perm-allow：initialize → user → answer:allow（packages/test-kit/recordings/README.md），claude 请求批准一条 Bash。
// 回放核对回答的 behavior，所以这里的回答都是 allow。
// 第二个使用端用同一个使用端名字 CLIENT 再开一条连接（同一子账号、分配了同一台中转端），和 settle.int.test.ts 相同。
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  answer,
  answersGiven,
  events,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  fails,
  getSession,
  isControlRequest,
  isDormant,
  isSettled,
  ok,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForControlRequest,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const IDLE_MS = 1000;

describe('session-approval / 列出待回答的请求 / 有一个待回答的请求', () => {
  test('claude 正在等一次 Bash 调用的批准，调用 session.pendingRequests：requests 只有一项，和事件流里的 control_request 逐字段相同；之后请求仍待回答，pending 仍为 1', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    // 前提：是 Bash 的审批请求
    expect(req.msg.request.tool_name).toBe('Bash');

    const result = await ok(client, 'session.pendingRequests', { sid });
    expect(result).toEqual({ requests: [req.msg] });

    // 只读：请求仍待回答
    await sleep(200);
    const s = await getSession(client, sid);
    expect(s.state).toBe('running');
    expect(s.pending).toBe(1);
    expect(events(client, sid).some(isSettled())).toBe(false);
    expect(answersGiven(agent.claudes[0]!)).toEqual([]);
    // 仍能照常回答
    expect((await answer(client, sid, req.msg.request_id, { behavior: 'allow' })).result).toEqual({});
    await waitForResults(client, sid, 1);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 列出待回答的请求 / 没订阅过的使用端拿到请求并回答', () => {
  test('A 订阅时出现审批请求；B 之后才连上、不订阅就调用 session.pendingRequests，再用返回的 request_id 回答：B 拿到的和 A 收到的 control_request 相同；回答返回 {}，A 收到 outcome 为 answered 的 deepsea_request_settled', async () => {
    const { gw, agent, client: a } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(a, { permissionMode: 'default' });
    await subscribe(a, sid, 0);
    await send(a, sid, 'run the command');
    const req = await waitForControlRequest(a, sid);

    const b = await gw.connectClient(CLIENT);
    const { requests } = await ok(b, 'session.pendingRequests', { sid });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toEqual(req.msg);
    // 前提：B 没有订阅，没有收到这个会话的事件
    expect(events(b, sid)).toEqual([]);

    const res = await answer(b, sid, requests[0].request_id, { behavior: 'allow' });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    const settled = await waitForEvent(a, sid, isSettled(req.msg.request_id));
    expect(settled.msg).toEqual({ type: 'deepsea_request_settled', request_id: req.msg.request_id, outcome: 'answered' });
    await waitForResults(a, sid, 1);
    expect(answersGiven(agent.claudes[0]!).map((g) => g.response.behavior)).toEqual(['allow']);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 列出待回答的请求 / 回答之后', () => {
  test('一个审批请求被回答之后调用 session.pendingRequests：requests 为空数组', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    // 前提：回答之前列表里有它
    expect((await ok(client, 'session.pendingRequests', { sid })).requests).toHaveLength(1);

    expect((await answer(client, sid, req.msg.request_id, { behavior: 'allow' })).result).toEqual({});
    await waitForEvent(client, sid, isSettled(req.msg.request_id));

    expect(await ok(client, 'session.pendingRequests', { sid })).toEqual({ requests: [] });
    await waitForResults(client, sid, 1);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 列出待回答的请求 / 会话已休眠', () => {
  test('对一个已休眠的会话调用 session.pendingRequests：返回 {"requests":[]}，没有启动 claude 进程', async () => {
    // idleMs 取 1000 毫秒的理由见 agent-session/dormant.int.test.ts 文件头
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'remember 42');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    await waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    // 前提：这个会话没出现过审批请求
    expect(events(client, sid).some(isControlRequest)).toBe(false);

    expect(await ok(client, 'session.pendingRequests', { sid })).toEqual({ requests: [] });
    await sleep(200);
    expect((await getSession(client, sid)).state).toBe('dormant');
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
  });
});

describe('session-approval / 列出待回答的请求 / 会话不存在', () => {
  test('对一个不存在的 sid 调用 session.pendingRequests：返回 NO_SUCH_SESSION', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    await fails(client, 'session.pendingRequests', { sid: 'deepsea-test-no-such-session' }, 'NO_SUCH_SESSION');
    expect(agent.claudes).toHaveLength(0);
  });
});
