// 场景测试：session-approval / 每个请求只结束一次、请求结束时通知所有订阅者、日志不记录请求的内容
// 依据：openspec/changes/p1a-session-interaction/specs/session-approval/spec.md；design.md 决策 6、11；
// 接口 @deepsea/protocol 的 RequestSettledEvent、SessionStateEvent。
// 「请求结束时通知所有订阅者」里"会话因无人值守被回收"的作废要等休眠实现，在第 6 组测。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  answer,
  answersGiven,
  events,
  expectNoReplayErrors,
  isDeepSea,
  isResult,
  isSettled,
  ok,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForAnswers,
  waitForControlRequest,
  waitForEvent,
  waitForResults,
} from '../session-helpers.ts';
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const COMMAND = 'mkdir moor-perm-dir && echo moor-perm-ok';
const isEnded = (e: Ev): boolean => e.msg?.type === 'deepsea_session_state' && e.msg?.state === 'ended';

describe('session-approval / 每个请求只结束一次 / 两个使用端先后回答', () => {
  test('先到的回答返回 {}，后到的返回 NO_SUCH_REQUEST；claude 只收到一次回答，即先到的那个', async () => {
    const { gw, agent, client: c1 } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const c2 = await gw.connectClient(CLIENT);
    const sid = await openSession(c1, { permissionMode: 'default' });
    await subscribe(c1, sid, 0);
    await subscribe(c2, sid, 0);
    await send(c1, sid, 'run the command');
    const req = await waitForControlRequest(c1, sid);
    // 两个使用端都看到了这个请求
    const req2 = await waitForControlRequest(c2, sid);
    expect(req2).toEqual(req);
    const requestId = req.msg.request_id;

    const first = await answer(c1, sid, requestId, { behavior: 'allow' });
    expect(first.error).toBeUndefined();
    expect(first.result).toEqual({});
    const second = await answer(c2, sid, requestId, { behavior: 'deny', message: 'too late' });
    expect(second.result).toBeUndefined();
    expect(second.error?.code).toBe('NO_SUCH_REQUEST');

    await waitForResults(c1, sid, 1);
    const proc = agent.claudes[0]!;
    await waitForAnswers(proc, 1);
    await sleep(200);
    const given = answersGiven(proc);
    expect(given).toHaveLength(1);
    expect(given[0]!.response.behavior).toBe('allow');
    expect(given[0]!.response.message).toBeUndefined();
    // 请求只结束一次
    expect(events(c1, sid).filter(isSettled(requestId))).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 请求结束时通知所有订阅者 / 回答后通知', () => {
  test('两个使用端订阅同一个会话，一个回答了请求：两个都收到这个请求的 deepsea_request_settled（answered），恰好一条', async () => {
    const { gw, agent, client: c1 } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const c2 = await gw.connectClient(CLIENT);
    const sid = await openSession(c1, { permissionMode: 'default' });
    await subscribe(c1, sid, 0);
    await subscribe(c2, sid, 0);
    await send(c1, sid, 'run the command');
    const req = await waitForControlRequest(c1, sid);
    const requestId = req.msg.request_id;
    // 回答之前没有结束事件
    expect(events(c1, sid).some(isSettled(requestId))).toBe(false);

    expect((await answer(c2, sid, requestId, { behavior: 'allow' })).result).toEqual({});
    const expected = { type: 'deepsea_request_settled', request_id: requestId, outcome: 'answered' };
    const s1 = await waitForEvent(c1, sid, isSettled(requestId));
    const s2 = await waitForEvent(c2, sid, isSettled(requestId));
    expect(s1.msg).toEqual(expected);
    expect(s2).toEqual(s1);
    expect(s1.seq).toBeGreaterThan(req.seq);

    await waitForResults(c1, sid, 1);
    await waitForResults(c2, sid, 1);
    expect(events(c1, sid).filter(isSettled())).toHaveLength(1);
    expect(events(c2, sid).filter(isSettled())).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 请求结束时通知所有订阅者 / 中断时作废', () => {
  test('待回答时 session.interrupt：出现这个请求的 settled（cancelled）；这一轮以 result 结束；之后回答返回 NO_SUCH_REQUEST', async () => {
    // perm-interrupt：中断后 claude 发 control_cancel_request 撤回请求，SDK 随后写一个 deny 的回答
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-interrupt') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const requestId = req.msg.request_id;

    const interrupted = await ok(client, 'session.interrupt', { sid });
    expect(interrupted).toEqual({});

    const settled = await waitForEvent(client, sid, isSettled(requestId));
    expect(settled.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled.seq).toBeGreaterThan(req.seq);
    await waitForResults(client, sid, 1);
    expect(events(client, sid).filter(isResult)).toHaveLength(1);

    // 已作废的请求不能再回答，也不会再有回答交给 claude（SDK 撤回后自己写的那一个 deny 之外）
    const late = await answer(client, sid, requestId, { behavior: 'allow' });
    expect(late.result).toBeUndefined();
    expect(late.error?.code).toBe('NO_SUCH_REQUEST');
    await sleep(200);
    const given = answersGiven(agent.claudes[0]!);
    expect(given.length).toBeLessThanOrEqual(1);
    for (const g of given) expect(g.response.behavior).toBe('deny');
    expect(events(client, sid).filter(isSettled(requestId))).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 请求结束时通知所有订阅者 / 关闭时作废', () => {
  test('待回答时 session.close：先出现这个请求的 settled（cancelled），再出现 ended / closed', async () => {
    const { client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const requestId = req.msg.request_id;

    expect(await ok(client, 'session.close', { sid })).toEqual({});
    const ended = await waitForEvent(client, sid, isEnded);
    expect(ended.msg).toEqual({ type: 'deepsea_session_state', state: 'ended', reason: 'closed' });

    const evs = events(client, sid);
    const settled = evs.filter(isSettled(requestId));
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeGreaterThan(req.seq);
    expect(settled[0]!.seq).toBeLessThan(ended.seq);
    // 结束事件之后没有别的事件
    await sleep(200);
    expect(events(client, sid).at(-1)).toEqual(ended);
  });
});

describe('session-approval / 请求结束时通知所有订阅者 / claude 进程退出时作废', () => {
  test('待回答时 claude 进程意外退出：先出现这个请求的 settled（cancelled），再出现 reason 为 claude_exited 的结束事件', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const requestId = req.msg.request_id;

    agent.claudes[0]!.kill('SIGKILL');
    const ended = await waitForEvent(client, sid, isEnded);
    expect(ended.msg).toEqual({ type: 'deepsea_session_state', state: 'ended', reason: 'claude_exited' });

    const evs = events(client, sid);
    const settled = evs.filter(isSettled(requestId));
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeGreaterThan(req.seq);
    expect(settled[0]!.seq).toBeLessThan(ended.seq);
    expect(evs.filter(isDeepSea).filter((e) => !isSettled()(e))).toEqual([ended]);
  });
});

describe('session-approval / 日志不记录请求的内容 / 审批请求的日志', () => {
  test('Bash 请求以含 deepsea-secret-marker 的 message 拒绝：日志里没有命令原文和标记，有请求 ID 和工具名 Bash', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-deny') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const requestId = req.msg.request_id;
    // 前提：请求里确实带着这条命令
    expect(req.msg.request.input.command).toBe(COMMAND);

    const res = await answer(client, sid, requestId, { behavior: 'deny', message: 'denied by user deepsea-secret-marker' });
    expect(res.result).toEqual({});
    await waitForResults(client, sid, 1);
    // 前提：带标记的 message 确实交给了 claude（否则日志里没有它不能说明什么）
    const proc = agent.claudes[0]!;
    await waitForAnswers(proc, 1);
    expect(answersGiven(proc)[0]!.response.message).toBe('denied by user deepsea-secret-marker');
    expect(await ok(client, 'session.close', { sid })).toEqual({});
    await waitForEvent(client, sid, isEnded);

    const all = JSON.stringify(agent.logs);
    expect(all).not.toContain(COMMAND);
    expect(all).not.toContain('deepsea-secret-marker');
    // 日志里有这个请求的记录，带工具名
    const mentioning = agent.logs.filter((l) => JSON.stringify(l).includes(requestId));
    expect(mentioning.length).toBeGreaterThan(0);
    expect(mentioning.some((l) => JSON.stringify(l).includes('Bash'))).toBe(true);
    expectNoReplayErrors(agent);
  });
});
