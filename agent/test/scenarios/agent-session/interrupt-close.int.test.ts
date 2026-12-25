// 场景测试：agent-session / 中断当前轮次、关闭会话、claude 进程意外退出时会话结束
// 依据：specs/agent-session/spec.md 和 p1a-session-interaction 的 delta spec（「休眠时中断」「关闭休眠的会话」在第 6 组测）；
// design.md 决策 8；接口 agent/src/agent.ts（结束事件的 reason：
// 关闭为 'closed'，进程意外退出为 'claude_exited'）。
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadFaultScript, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  events,
  exited,
  expectConsecutive,
  expectNoReplayErrors,
  fails,
  getSession,
  isDelta,
  isDeepSea,
  isResult,
  listSessions,
  listed,
  ok,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForEvent,
  waitForResults,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-session / 中断当前轮次 / 回复进行中中断', () => {
  test('claude 输出回复时中断：RPC 成功，这一轮停止并结束；再发一条消息能正常得到回复', async () => {
    // interrupt 录制：回复停在第一段增量之后，直到真的发来中断。多出来的启动会以 1 退出并记进 seq.errors
    const seq = createReplaySpawnSequence([loadRecording('interrupt')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'count to 300');

    await waitForEvent(client, sid, isDelta);
    // 前提：这一轮确实还在进行
    expect(events(client, sid).filter(isResult)).toHaveLength(0);
    expect((await getSession(client, sid)).state).toBe('running');

    expect(await ok(client, 'session.interrupt', { sid })).toEqual({});
    // 这一轮结束：出现这一轮的 result，会话回到空闲
    await waitForResults(client, sid, 1);
    const first = events(client, sid).filter(isResult)[0]!;
    expect(first.msg.subtype).not.toBe('success');
    expect((await getSession(client, sid)).state).toBe('idle');

    // 会话保持可用
    await send(client, sid, 'again');
    await waitForResults(client, sid, 2);
    expect(events(client, sid).filter(isResult)[1]!.msg.subtype).toBe('success');
    expect(events(client, sid).some(isDeepSea)).toBe(false);
    expectConsecutive(events(client, sid), 1);
    expect(agent.claudes).toHaveLength(1);
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 中断当前轮次 / 空闲时中断', () => {
  test('没有进行中的轮次：RPC 成功，会话状态不变', async () => {
    // single 录制里没有中断请求：中转端要是把中断转给了 claude，回放会报错、会话会结束
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);

    // 还没发过消息
    expect(await ok(client, 'session.interrupt', { sid })).toEqual({});
    expect(await getSession(client, sid)).toEqual(listed(sid, 'idle', 0));

    // 一轮结束之后
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);
    const before = await getSession(client, sid);
    expect(before.state).toBe('idle');
    const mark = client.frames.length;
    expect(await ok(client, 'session.interrupt', { sid })).toEqual({});
    await sleep(300);
    expect(events(client, sid, mark)).toEqual([]);
    expect(await getSession(client, sid)).toEqual(before);
    expect(agent.claudes[0]!.inputs.map((l) => JSON.parse(l)).some((o) => o.request?.subtype === 'interrupt')).toBe(false);
    // 中断没有让中转端另起 claude
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 关闭会话 / 关闭后再发消息', () => {
  test('关闭后发消息返回 SESSION_ENDED；claude 进程已经退出；事件流追加结束事件', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);
    const lastBefore = events(client, sid).at(-1)!.seq;

    expect(await ok(client, 'session.close', { sid })).toEqual({});
    await fails(client, 'session.send', { sid, message: { type: 'user', message: { role: 'user', content: 'x' } } }, 'SESSION_ENDED');
    expect(agent.claudes).toHaveLength(1);
    expect(exited(agent.claudes[0]!)).toBe(true);

    // 事件流追加一条结束事件，序号接着之前的
    const ended = await waitForEvent(client, sid, isDeepSea);
    expect(ended).toEqual({ seq: lastBefore + 1, msg: { type: 'deepsea_session_state', state: 'ended', reason: 'closed' } });

    // 中断同样返回 SESSION_ENDED；再关一次回成功；列表里是已结束
    await fails(client, 'session.interrupt', { sid }, 'SESSION_ENDED');
    expect(await ok(client, 'session.close', { sid })).toEqual({});
    expect(await getSession(client, sid)).toEqual(listed(sid, 'ended', lastBefore + 1));
    expect(events(client, sid).filter(isDeepSea)).toHaveLength(1);
    expectNoReplayErrors(agent);
  });

  test('没发过消息就关闭：同样结束 claude 进程，之后发消息返回 SESSION_ENDED', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    expect(await ok(client, 'session.close', { sid })).toEqual({});
    await fails(client, 'session.send', { sid, message: { type: 'user', message: { role: 'user', content: 'x' } } }, 'SESSION_ENDED');
    // claude 在开会话时启动（接口：session.open 启动一次 query()）
    expect(agent.claudes).toHaveLength(1);
    expect(exited(agent.claudes[0]!)).toBe(true);
    const ended = await waitForEvent(client, sid, isDeepSea);
    expect(ended.msg).toEqual({ type: 'deepsea_session_state', state: 'ended', reason: 'closed' });
  });
});

describe('agent-session / claude 进程意外退出时会话结束 / claude 进程崩溃', () => {
  test('回复过程中进程退出：事件流出现结束事件，再发消息返回 SESSION_ENDED，其他会话照常工作', async () => {
    // 第一个会话用 crash-mid-reply（流式增量之后、完整回复之前以退出码 1 退出），第二个用 single
    const { agent, client } = await setup(cleanups, { claude: [loadFaultScript('crash-mid-reply'), loadRecording('single')] });
    const a = await openSession(client);
    const b = await openSession(client);
    await subscribe(client, a, 0);
    await subscribe(client, b, 0);

    await send(client, a, 'ping');
    const ended = await waitForEvent(client, a, isDeepSea);
    expect(ended.msg).toEqual({ type: 'deepsea_session_state', state: 'ended', reason: expect.any(String) });
    expect(ended.msg.reason).toBe('claude_exited');
    // 崩溃发生在回复过程中：之前已经有流式增量，没有 result；结束事件是最后一条，序号连续
    const evA = events(client, a);
    expect(evA.some(isDelta)).toBe(true);
    expect(evA.some(isResult)).toBe(false);
    expect(evA.at(-1)).toEqual(ended);
    expectConsecutive(evA, 1);
    expect(agent.claudes[0]!.exitCode).toBe(1);

    await fails(client, 'session.send', { sid: a, message: { type: 'user', message: { role: 'user', content: 'x' } } }, 'SESSION_ENDED');

    // 中转端本身和同一中转端上的其他会话不受影响
    expect(agent.agent.connection.connected).toBe(true);
    expect(agent.logs.filter((l) => l.event === 'disconnected')).toEqual([]);
    await send(client, b, 'ping');
    await waitForResults(client, b, 1);
    expect(events(client, b).filter(isResult)[0]!.msg.subtype).toBe('success');
    expect(events(client, b).some(isDeepSea)).toBe(false);
    expect(agent.claudes[1]!.errors).toEqual([]);

    const listed = await listSessions(client);
    expect(listed.find((s) => s.sid === a)!.state).toBe('ended');
    expect(listed.find((s) => s.sid === b)!.state).toBe('idle');
  });
});
