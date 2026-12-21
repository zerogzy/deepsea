// 场景测试：session-event-stream / 按序号订阅并补发、超出保留范围时报告缺口、多个客户端可以同时订阅、
// 客户端断开后取消其订阅（经真实网关的部分；中转端这一侧的取消见 client-gone.int.test.ts）
// 依据：specs/session-event-stream/spec.md；design.md 决策 9；接口 agent/src/agent.ts。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  claudeMessages,
  events,
  expectConsecutive,
  expectNoReplayErrors,
  fails,
  getSession,
  isResult,
  openSession,
  range,
  send,
  setup,
  sleep,
  subscribe,
  waitForResults,
  waitSession,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('session-event-stream / 按序号订阅并补发 / 从头订阅', () => {
  test('afterSeq 为 0 订阅已有事件的会话：从序号 1 按顺序收到全部事件，之后继续收到新事件', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('two-turn') });
    const sid = await openSession(client);
    // 先不订阅，跑完第一轮
    await send(client, sid, 'first');
    const after1 = await waitSession(client, sid, (s) => s.state === 'idle' && s.lastSeq > 0);
    expect(events(client, sid)).toEqual([]);

    await subscribe(client, sid, 0);
    await waitForResults(client, sid, 1);
    const replayed = events(client, sid);
    expectConsecutive(replayed, 1);
    expect(replayed.at(-1)!.seq).toBe(after1.lastSeq);
    expect(replayed.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));

    // 之后的新事件接着推送，不重复、不缺
    await send(client, sid, 'second');
    await waitForResults(client, sid, 2);
    const all = events(client, sid);
    expectConsecutive(all, 1);
    expect(all.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 按序号订阅并补发 / 断线重连后接着订阅', () => {
  test('收到序号 n 后断线，期间会话又产生事件；重连后以 afterSeq = n 订阅，从 n+1 起不重复、不缺失', async () => {
    const { gw, agent, client: c1 } = await setup(cleanups, { claude: loadRecording('two-turn') });
    const sid = await openSession(c1);
    await subscribe(c1, sid, 0);
    await send(c1, sid, 'first');
    await waitForResults(c1, sid, 1);
    const before = events(c1, sid);
    expectConsecutive(before, 1);
    const n = before.at(-1)!.seq;

    // 客户端断线
    c1.terminate();
    await c1.closed;

    // 断线期间会话又产生了事件（由另一条连接发消息，它不订阅）
    const other = await gw.connectClient(CLIENT);
    await send(other, sid, 'second');
    const after = await waitSession(other, sid, (s) => s.state === 'idle' && s.lastSeq > n);

    // 重连，以 afterSeq = n 订阅
    const c2 = await gw.connectClient(CLIENT);
    await subscribe(c2, sid, n);
    await waitForResults(c2, sid, 1);
    await sleep(200);
    const resumed = events(c2, sid);
    expectConsecutive(resumed, n + 1);
    expect(resumed.at(-1)!.seq).toBe(after.lastSeq);
    expect([...before, ...resumed].map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));
    expect(events(other, sid)).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 按序号订阅并补发 / 同一连接重复订阅', () => {
  test('同一连接再次订阅：从新的 afterSeq 之后补发，之后的实时事件不重复', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('two-turn') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'first');
    await waitForResults(client, sid, 1);
    const n = events(client, sid).at(-1)!.seq;
    expect(n).toBeGreaterThan(3);

    // 第二次订阅，afterSeq 比已收到的小：以这次为准，从 k+1 补发
    const k = n - 3;
    const mark = client.frames.length;
    await subscribe(client, sid, k);
    await send(client, sid, 'second');
    await waitForResults(client, sid, 1, { from: mark });
    await sleep(200);

    const evs = events(client, sid, mark);
    const last = (await getSession(client, sid)).lastSeq;
    // k+1..n 补发一次，n+1..last 实时推送一次，每个序号只出现一次
    expect(evs.map((e) => e.seq)).toEqual(range(k + 1, last - k));
    const all = claudeMessages(agent.claudes[0]!);
    expect(evs.map((e) => e.msg)).toEqual(all.slice(k));
    expectNoReplayErrors(agent);
  });

  test('以相同的 afterSeq 再次订阅：之后的实时事件同样只收到一次', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('two-turn') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'first');
    await waitForResults(client, sid, 1);
    const n = events(client, sid).at(-1)!.seq;

    const mark = client.frames.length;
    await subscribe(client, sid, n);
    await subscribe(client, sid, n);
    await send(client, sid, 'second');
    await waitForResults(client, sid, 1, { from: mark });
    await sleep(200);

    const evs = events(client, sid, mark);
    expectConsecutive(evs, n + 1);
    expect(evs.at(-1)!.seq).toBe((await getSession(client, sid)).lastSeq);
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 按序号订阅并补发 / afterSeq 超过最新序号', () => {
  test('afterSeq 大于最新序号：返回 BAD_REQUEST', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const sid = await openSession(client);
    // 还没有事件（最新序号 0）
    await fails(client, 'session.subscribe', { sid, afterSeq: 1 }, 'BAD_REQUEST');

    await send(client, sid, 'ping');
    const s = await waitSession(client, sid, (x) => x.state === 'idle' && x.lastSeq > 0);
    await fails(client, 'session.subscribe', { sid, afterSeq: s.lastSeq + 1 }, 'BAD_REQUEST');
    await fails(client, 'session.subscribe', { sid, afterSeq: 1_000_000_000 }, 'BAD_REQUEST');
    // 失败的订阅没有登记：之前没订阅过，现在也收不到任何事件
    await sleep(200);
    expect(events(client, sid)).toEqual([]);

    // 边界：afterSeq 等于最新序号是合法的，不补发任何事件
    await subscribe(client, sid, s.lastSeq);
    await sleep(200);
    expect(events(client, sid)).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 超出保留范围时报告缺口 / 请求的事件太旧', () => {
  test('事件超过保留上限后以早于保留范围的 afterSeq 订阅：返回 STREAM_GAP，data.oldestSeq 为当前保留的最早序号', async () => {
    const bufferSize = 5;
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single'), eventBufferSize: bufferSize });
    const sid = await openSession(client);
    await send(client, sid, 'ping');
    const s = await waitSession(client, sid, (x) => x.state === 'idle' && x.lastSeq > 0);
    // 前提：事件数确实超过了保留上限
    expect(s.lastSeq).toBeGreaterThan(bufferSize + 1);
    const oldest = s.lastSeq - bufferSize + 1;

    for (const afterSeq of [0, 1, oldest - 2]) {
      const err = await fails(client, 'session.subscribe', { sid, afterSeq }, 'STREAM_GAP');
      expect(err.data).toEqual({ oldestSeq: oldest });
    }
    // 不得只补发剩下的部分而不告知：失败的订阅不补发任何事件
    await sleep(200);
    expect(events(client, sid)).toEqual([]);

    // 边界：afterSeq = 最早序号 - 1 时补发保留的全部事件
    await subscribe(client, sid, oldest - 1);
    await waitForResults(client, sid, 1);
    const evs = events(client, sid);
    expectConsecutive(evs, oldest);
    expect(evs.at(-1)!.seq).toBe(s.lastSeq);
    expect(evs.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!).slice(oldest - 1));
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 多个客户端可以同时订阅 / 两个客户端同时订阅', () => {
  test('两个连接都订阅同一个会话：都收到每条新事件，序号相同', async () => {
    const { gw, agent, client: c1 } = await setup(cleanups, { claude: loadRecording('single') });
    const c2 = await gw.connectClient(CLIENT);
    const sid = await openSession(c1);
    await subscribe(c1, sid, 0);
    await subscribe(c2, sid, 0);

    await send(c1, sid, 'ping');
    await waitForResults(c1, sid, 1);
    await waitForResults(c2, sid, 1);
    await sleep(200);

    const e1 = events(c1, sid);
    const e2 = events(c2, sid);
    expectConsecutive(e1, 1);
    expect(e2).toEqual(e1);
    expect(e1.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 客户端断开后取消其订阅 / 客户端断开', () => {
  test('一个订阅者断开后，其他订阅照常收到会话之后的事件', async () => {
    const { gw, agent, client: c1 } = await setup(cleanups, { claude: loadRecording('two-turn') });
    const c2 = await gw.connectClient(CLIENT);
    const sid = await openSession(c1);
    await subscribe(c1, sid, 0);
    await subscribe(c2, sid, 0);
    await send(c2, sid, 'first');
    await waitForResults(c1, sid, 1);
    await waitForResults(c2, sid, 1);
    const n = events(c2, sid).at(-1)!.seq;

    await c1.close();
    await send(c2, sid, 'second');
    await waitForResults(c2, sid, 2);
    const evs = events(c2, sid);
    expectConsecutive(evs, 1);
    expect(evs.filter((e) => e.seq > n).length).toBeGreaterThan(0);
    expect(evs.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));
    // 中转端和会话不受影响
    expect(agent.agent.connection.connected).toBe(true);
    expect(events(c2, sid).filter(isResult).map((e) => e.msg.subtype)).toEqual(['success', 'success']);
    expectNoReplayErrors(agent);
  });
});
