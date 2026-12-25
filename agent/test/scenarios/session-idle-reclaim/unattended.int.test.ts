// 场景测试：session-idle-reclaim / 只在等回答时的等待上限；回收时长可以配置（等待上限为 0）
// 依据：openspec/changes/p1a-session-interaction/specs/session-idle-reclaim/spec.md；design.md 决策 4（无人值守的截止时间
// = 没有订阅者的起始时刻 + 等待上限，已经过了的立即回收；回收先作废待回答的请求）、决策 6（作废）、决策 9、11。
//
// 做法：
// - 待回答状态用 perm-allow / perm-deny 停在 Bash 的审批请求上（开会话时 permissionMode 给 default，与录制一致）。
// - "最后一个订阅者断开"是关掉订阅着的那条使用端连接（网关随后通知中转端 client_gone）。
// - 断开以后不能再订阅（订阅会让计时停下），所以用另一条不订阅的连接轮询 session.list 等休眠，
//   休眠之后再从头订阅，看事件流里的顺序。
// - 中转端作废请求时给 SDK 一个 deny（design.md 决策 6），所以会被作废的测试用 perm-deny，回放核对得上；
//   断言 claude 没有收到"允许"，即中转端没有替用户回答。
// - 第一条消息之前的空档：会话刚打开、还没发消息时按规格是空闲的，满 idleMs 就会休眠。空闲规则不是被测对象的
//   测试把 idleMs 设成 0（永不按空闲回收）；「有人订阅时一直等」「等待上限为 0」要的正是"空闲时长也很短，
//   等回答时照样不回收"，idleMs 取 500 毫秒，比这段空档（几个本机 RPC）大得多，等回答时再等它的 3 倍，
//   并显式断言请求出现之前没有休眠过、只启动过一次 claude。
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording, withFaults } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  answer,
  answersGiven,
  events,
  exited,
  expectNoReplayErrors,
  getSession,
  initEvents,
  isControlRequest,
  isDormant,
  isResult,
  isSettled,
  listed,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitDormantListed,
  waitForControlRequest,
  waitForEvent,
  waitForResults,
  waitSession,
  waitUntil,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('session-idle-reclaim / 只在等回答时的等待上限 / 有人订阅时一直等', () => {
  test('空闲时长和等待上限都很短，有一个待回答的请求、一个使用端一直订阅着：超过两个时长后仍不休眠；这时回答，这一轮照常继续并结束', async () => {
    const seq = createReplaySpawnSequence([loadRecording('perm-allow')]);
    const SHORT = 500;
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: SHORT, unattendedMs: SHORT } });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    // 前提：请求出现之前没有休眠过，只启动过一次 claude
    expect(events(client, sid).filter((e) => e.seq < req.seq).some(isDormant())).toBe(false);
    expect(seq.spawns).toHaveLength(1);

    await sleep(3 * SHORT);
    expect(events(client, sid).some(isDormant())).toBe(false);
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect(await getSession(client, sid)).toMatchObject({ state: 'running', pending: 1 });

    const res = await answer(client, sid, req.msg.request_id, { behavior: 'allow' });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    await waitForResults(client, sid, 1);
    const evs = events(client, sid);
    const result = evs.find(isResult)!;
    expect(result.msg.subtype).toBe('success');
    expect(evs.filter((e) => e.seq < result.seq).some(isDormant())).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 只在等回答时的等待上限 / 没人订阅满上限后休眠', () => {
  test('有一个待回答的请求，最后一个订阅者断开：满 U 之后依次出现这个请求的 settled（cancelled）和 dormant / unattended，claude 进程退出；之后回答返回 NO_SUCH_REQUEST', async () => {
    const U = 300;
    const seq = createReplaySpawnSequence([loadRecording('perm-deny')]);
    const { gw, agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: 0, unattendedMs: U } });
    // 不订阅的旁观连接：只用来 session.list、回答和事后订阅
    const watcher = await gw.connectClient(CLIENT);
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const requestId = req.msg.request_id as string;

    const leftAt = Date.now(); // 中转端得知断开一定晚于这个时刻
    await client.close();
    // 断开后不到 U 时还在等
    await sleep(U / 3);
    expect(await getSession(watcher, sid)).toMatchObject({ state: 'running', pending: 1 });

    const seenAt = await waitDormantListed(watcher, sid, 3000);
    expect(seenAt).toBeGreaterThanOrEqual(leftAt + U);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');

    // 事后从头订阅：这个请求的 settled（cancelled）在前，dormant / unattended 在后，各恰好一条
    await subscribe(watcher, sid, 0);
    const dormant = await waitForEvent(watcher, sid, isDormant());
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'unattended' });
    const evs = events(watcher, sid);
    const settled = evs.filter(isSettled(requestId));
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeGreaterThan(req.seq);
    expect(settled[0]!.seq).toBeLessThan(dormant.seq);
    expect(evs.filter(isDormant())).toHaveLength(1);

    const late = await answer(watcher, sid, requestId, { behavior: 'allow' });
    expect(late.result).toBeUndefined();
    expect(late.error?.code).toBe('NO_SUCH_REQUEST');

    // 中转端没有替用户回答：claude 收到的回答（如果有）只有作废时的 deny
    for (const g of answersGiven(seq.spawns[0]!.proc)) expect(g.response.behavior).toBe('deny');
    expect(await getSession(watcher, sid)).toEqual(listed(sid, 'dormant', dormant.seq));
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 只在等回答时的等待上限 / 订阅者回来后不再计时', () => {
  test('最后一个订阅者断开后不到 U 又有使用端订阅：断开满 U 时不休眠，请求仍可回答', async () => {
    const U = 300;
    const seq = createReplaySpawnSequence([loadRecording('perm-allow')]);
    const { gw, agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: 0, unattendedMs: U } });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);

    const leftAt = Date.now();
    await client.close();
    await sleep(U / 3);
    const back = await gw.connectClient(CLIENT);
    await subscribe(back, sid, 0);
    // 前提：回来的订阅在断开后不到 U 时就已生效
    expect(Date.now()).toBeLessThan(leftAt + U);

    await sleep(leftAt + 2 * U - Date.now());
    expect(events(back, sid).some(isDormant())).toBe(false);
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect(await getSession(back, sid)).toMatchObject({ state: 'running', pending: 1 });

    const res = await answer(back, sid, req.msg.request_id, { behavior: 'allow' });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    await waitForResults(back, sid, 1);
    expect(events(back, sid).find(isResult)!.msg.subtype).toBe('success');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 只在等回答时的等待上限 / 离开时还没有请求', () => {
  test('最后一个订阅者离开时轮次在进行、还没有请求，离开超过 U 之后才出现请求：请求出现后立即按无人值守休眠，这个请求被作废', async () => {
    const U = 200;
    // 依据：模拟"claude 干了很久才要求批准"。在 perm-deny 的审批请求之前停 5U，
    // 测试在这之前（初始化消息到达后）断开唯一的订阅者，请求出现时离开已经超过 U。
    const base = loadRecording('perm-deny');
    const requestLine = base.lines.find((l) => {
      if (l.dir !== 'out') return false;
      const o = JSON.parse(l.line);
      return o.type === 'control_request' && o.request?.subtype === 'can_use_tool';
    })!.fileLine;
    const script = withFaults(base, [{ kind: 'delay', beforeLine: requestLine, ms: 5 * U }], 'perm-deny-late-request');
    const seq = createReplaySpawnSequence([script]);
    const { gw, agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: 0, unattendedMs: U } });
    const watcher = await gw.connectClient(CLIENT);
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    await waitUntil(() => initEvents(client, sid).length > 0, 3000, 'init event');
    // 前提：离开时还没有请求，轮次在进行
    expect(events(client, sid).some(isControlRequest)).toBe(false);
    const leftAt = Date.now();
    await client.close();

    // 离开超过 U 之后、请求出现之前：不休眠（没有待回答的请求，轮次进行中）
    await sleep(2 * U);
    expect(await getSession(watcher, sid)).toMatchObject({ state: 'running', pending: 0 });

    // 请求出现后立即按无人值守休眠
    await waitSession(watcher, sid, (s) => s.state === 'dormant', 3000);
    expect(Date.now()).toBeGreaterThanOrEqual(leftAt + U);
    await subscribe(watcher, sid, 0);
    const dormant = await waitForEvent(watcher, sid, isDormant());
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'unattended' });
    const evs = events(watcher, sid);
    const reqs = evs.filter(isControlRequest);
    expect(reqs).toHaveLength(1);
    const requestId = reqs[0]!.msg.request_id as string;
    const settled = evs.filter(isSettled(requestId));
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeLessThan(dormant.seq);
    expect((await answer(watcher, sid, requestId, { behavior: 'allow' })).error?.code).toBe('NO_SUCH_REQUEST');
    for (const g of answersGiven(seq.spawns[0]!.proc)) expect(g.response.behavior).toBe('deny');
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 回收时长可以配置 / 等待上限为 0', () => {
  test('等待上限配置为 0，有一个待回答的请求、从来没有订阅者：一直不休眠，请求一直可以回答', async () => {
    const seq = createReplaySpawnSequence([loadRecording('perm-allow')]);
    // 空闲时长也很短：等回答时不按空闲时长回收
    const SHORT = 500;
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: SHORT, unattendedMs: 0 } });
    const sid = await openSession(client, { permissionMode: 'default' });
    // 不订阅，只发消息
    await send(client, sid, 'run the command');
    await waitSession(client, sid, (s) => s.pending === 1, 3000);
    // 前提：请求出现时只启动过一次 claude（第一条消息之前没有休眠、再被唤醒过）
    expect(seq.spawns).toHaveLength(1);

    await sleep(3 * SHORT);
    expect(await getSession(client, sid)).toMatchObject({ state: 'running', pending: 1 });
    expect(exited(seq.spawns[0]!.proc)).toBe(false);

    await subscribe(client, sid, 0);
    const req = await waitForControlRequest(client, sid);
    // 前提：请求出现之前没有休眠过
    expect(events(client, sid).filter((e) => e.seq < req.seq).some(isDormant())).toBe(false);
    const res = await answer(client, sid, req.msg.request_id, { behavior: 'allow' });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    await waitForResults(client, sid, 1);
    const evs = events(client, sid);
    expect(evs.find(isResult)!.msg.subtype).toBe('success');
    expect(evs.filter((e) => e.seq < evs.find(isResult)!.seq).some(isDormant())).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
