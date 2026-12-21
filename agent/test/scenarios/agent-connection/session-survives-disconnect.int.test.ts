// 场景测试：agent-connection / 断线不影响会话运行 / 回复过程中断线
// 依据：specs/agent-connection/spec.md、specs/session-event-stream/spec.md（断线后按序号接着订阅）；
// 接口 agent/src/agent.ts（与管理端的连接断开时取消全部订阅，所以重连后使用端要重新订阅）。
//
// 中转端经 TCP 代理连网关，回复中途 dropAll() 断开。
// 故障注入（在真实录制基础上修改）：single 录制第 11 行（完整的 assistant 消息）之前加 500 ms 延迟。
// 依据：真实 claude 在流式增量和完整消息之间本来就有间隔（录制里第 10、11 行相差 7 ms，第 11 行到 result 又有约 40 ms），
// 回放默认不等待，断线来不及落在回复中途；放大这段间隔只改时间，不改任何消息内容。
// 重连退避设成 1500 ms，保证这一轮的剩余输出全部产生在断线期间。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, startTcpProxy, startTestAgent, startTestGateway, withFaults } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  claudeMessages,
  events,
  expectConsecutive,
  expectNoReplayErrors,
  getSession,
  isDelta,
  isResult,
  CLIENT,
  openSession,
  send,
  subscribe,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const RECONNECT_DELAY_MS = 1500;

describe('agent-connection / 断线不影响会话运行 / 回复过程中断线', () => {
  test('claude 输出回复时中转端与管理端断开：claude 继续完成这一轮，重连后订阅能拿到断线期间的事件', async () => {
    const base = loadRecording('single');
    const assistantLine = base.lines.find((l) => l.dir === 'out' && JSON.parse(l.line).type === 'assistant')!.fileLine;
    expect(assistantLine).toBe(11);
    const script = withFaults(base, [{ kind: 'delay', beforeLine: assistantLine, ms: 500 }]);

    // 中转端经 TCP 代理连网关；使用端直连网关，断线只发生在中转端和管理端之间
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const proxy = await startTcpProxy(gw.port);
    cleanups.add(() => proxy.close());
    const agent = await startTestAgent(gw, {
      claude: script,
      via: proxy,
      backoff: { initialMs: RECONNECT_DELAY_MS, maxMs: RECONNECT_DELAY_MS, jitter: 0 },
    });
    cleanups.add(() => agent.close());
    const client = await gw.connectClient(CLIENT);

    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');

    // 回复进行中：收到了流式增量，完整回复还没产生
    await waitForEvent(client, sid, isDelta);
    const proc = agent.claudes[0]!;
    expect(proc.outputs.some((l) => JSON.parse(l).type === 'assistant')).toBe(false);

    // 断线
    proxy.dropAll();
    await waitUntil(() => !agent.agent.connection.connected, 2000, 'agent notices the disconnect');

    // claude 继续完成这一轮：result 产生的时候中转端还没有重连
    await waitUntil(() => proc.outputs.some((l) => JSON.parse(l).type === 'result'), 3000, 'claude finishes the turn');
    expect(agent.agent.connection.connected).toBe(false);

    // 中转端按退避重连，管理端重新登记它上线
    await agent.waitConnected(RECONNECT_DELAY_MS + 3000);
    await waitUntil(() => gw.logs().filter((e) => e.event === 'agent_online').length >= 2, 3000, 'agent back online');

    // 使用端以断线前收到的最后序号订阅
    const before = events(client, sid);
    expect(before.some(isResult)).toBe(false);
    expectConsecutive(before, 1);
    const n = before.at(-1)!.seq;
    const mark = client.frames.length;
    await subscribe(client, sid, n);
    await waitForResults(client, sid, 1, { from: mark });

    const resumed = events(client, sid, mark);
    expectConsecutive(resumed, n + 1);
    expect(resumed.at(-1)!.msg.type).toBe('result');
    expect(resumed.at(-1)!.msg.subtype).toBe('success');
    // 断线前后拼起来正好是这一轮 claude 的全部输出，不缺不重
    expect([...before, ...resumed].map((e) => e.msg)).toEqual(claudeMessages(proc));
    expect(await getSession(client, sid)).toEqual({ sid, state: 'idle', lastSeq: resumed.at(-1)!.seq });
    expect(agent.claudes).toHaveLength(1);
    expectNoReplayErrors(agent);
  }, 20_000);
});

