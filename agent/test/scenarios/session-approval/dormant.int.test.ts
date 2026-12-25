// 场景测试：session-approval 里和休眠有关的场景：审批和提问请求合成为事件 / 同一会话的请求 ID 不重复；
// 请求结束时通知所有订阅者（会话因无人值守被回收时作废）
// 依据：openspec/changes/p1a-session-interaction/specs/session-approval/spec.md、specs/session-idle-reclaim/spec.md
// （「没人订阅满上限后休眠」）；design.md 决策 4（无人值守的回收先作废待回答的请求）、决策 6（请求 ID 由中转端生成，
// 一个会话的多个进程之间不重复；作废时先删登记再发事件，每个请求只结束一次）、决策 11。
// 第一条消息之前的空档：会话刚打开、还没发消息时按规格就是空闲的，满 idleMs 就会休眠。用空闲回收的测试 idleMs 取
// 1000 毫秒，比这段空档（几个本机 RPC）大得多，并显式断言第一个请求出现前没休眠过；无人值守的测试 idleMs 为 0。
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  answer,
  answersGiven,
  events,
  exited,
  expectNoReplayErrors,
  isControlRequest,
  isDormant,
  isDeepSea,
  isSettled,
  openSession,
  send,
  setup,
  subscribe,
  waitForControlRequest,
  waitForEvent,
  waitForResults,
  waitSession,
  waitUntil,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('session-approval / 审批和提问请求合成为事件 / 同一会话的请求 ID 不重复', () => {
  test('一个会话先后出现两个审批请求，其间会话休眠又被接上过一次：两个请求的 request_id 不同', async () => {
    // 两次启动都用 perm-allow：第一个进程里请求一次、允许、休眠；接上后的第二个进程里再请求一次
    const seq = createReplaySpawnSequence([loadRecording('perm-allow'), loadRecording('perm-allow')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: 1000 } });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);

    await send(client, sid, 'run the command');
    const first = await waitForControlRequest(client, sid);
    // 前提：第一个请求出现之前没有休眠过，只启动过一次 claude
    expect(events(client, sid).filter((e) => e.seq < first.seq).some(isDormant())).toBe(false);
    expect(seq.spawns).toHaveLength(1);
    expect((await answer(client, sid, first.msg.request_id, { behavior: 'allow' })).result).toEqual({});
    await waitForResults(client, sid, 1);
    await waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'first claude exit');

    const from = client.frames.length;
    await send(client, sid, 'run the command again');
    const second = await waitForControlRequest(client, sid, { from });
    // 前提：第二个请求来自接上之后的新进程
    expect(seq.spawns).toHaveLength(2);
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(second.msg.request_id).not.toBe(first.msg.request_id);

    expect((await answer(client, sid, second.msg.request_id, { behavior: 'allow' })).result).toEqual({});
    await waitForResults(client, sid, 1, { from });
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 请求结束时通知所有订阅者 / 会话因无人值守被回收', () => {
  test('待回答时最后一个订阅者断开、满等待上限后回收：这个请求恰好一条 settled（cancelled），在 dormant / unattended 之前；之后回答返回 NO_SUCH_REQUEST；claude 没有收到"允许"', async () => {
    const U = 200;
    // 作废时中转端给 SDK 一个 deny（design.md 决策 6），用 perm-deny 让回放核对得上
    const seq = createReplaySpawnSequence([loadRecording('perm-deny')]);
    const { gw, agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: 0, unattendedMs: U } });
    const watcher = await gw.connectClient(CLIENT);
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const requestId = req.msg.request_id as string;
    // 回收之前没有结束事件
    expect(events(client, sid).some(isSettled(requestId))).toBe(false);

    await client.close();
    await waitSession(watcher, sid, (s) => s.state === 'dormant', 3000);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');

    await subscribe(watcher, sid, 0);
    const dormant = await waitForEvent(watcher, sid, isDormant());
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'unattended' });
    const evs = events(watcher, sid);
    expect(evs.filter(isControlRequest).map((e) => e.msg.request_id)).toEqual([requestId]);
    const settled = evs.filter(isSettled());
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeGreaterThan(req.seq);
    expect(settled[0]!.seq).toBeLessThan(dormant.seq);
    // 中转端自己的事件只有这条作废和休眠事件
    expect(evs.filter(isDeepSea)).toEqual([settled[0], dormant]);

    const late = await answer(watcher, sid, requestId, { behavior: 'allow' });
    expect(late.result).toBeUndefined();
    expect(late.error?.code).toBe('NO_SUCH_REQUEST');
    for (const g of answersGiven(seq.spawns[0]!.proc)) expect(g.response.behavior).toBe('deny');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
