// 场景测试：session-event-stream / 会话事件连续编号、事件原样转发（含占位事件）
// 依据：specs/session-event-stream/spec.md；design.md 决策 7、9；接口 agent/src/agent.ts。
// 占位事件用 recordings/faults 下的故障脚本（依据见脚本里的 basis）。
import { afterEach, describe, expect, test } from 'vitest';
import { loadFaultScript, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  claudeMessages,
  events,
  expectConsecutive,
  expectNoReplayErrors,
  getSession,
  isDelta,
  isDeepSea,
  isResult,
  openSession,
  send,
  setup,
  subscribe,
  waitForResults,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('session-event-stream / 会话事件连续编号 / 一轮回复的事件', () => {
  test('订阅后发一条消息：序号从 1 连续递增；先流式增量，然后完整回复，最后 result', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);

    const evs = events(client, sid);
    expectConsecutive(evs, 1);
    const firstDelta = evs.findIndex(isDelta);
    const assistant = evs.findIndex((e) => e.msg.type === 'assistant');
    const result = evs.findIndex(isResult);
    expect(firstDelta).toBeGreaterThanOrEqual(0);
    expect(assistant).toBeGreaterThan(firstDelta);
    expect(result).toBe(evs.length - 1);
    expect((await getSession(client, sid)).lastSeq).toBe(evs.at(-1)!.seq);
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 事件原样转发 / 转发 claude 的消息', () => {
  test('客户端收到的事件 msg 与 claude 产生的消息 JSON 内容相同', async () => {
    // bash 录制的消息种类最多（流式增量、工具调用、工具结果、限流事件）
    const { agent, client } = await setup(cleanups, { claude: loadRecording('bash') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'run');
    await waitForResults(client, sid, 1);

    const evs = events(client, sid);
    expectConsecutive(evs, 1);
    expect(evs.some(isDeepSea)).toBe(false);
    expect(evs.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));
    expectNoReplayErrors(agent);
  });
});

describe('session-event-stream / 事件原样转发 / 超过上限的消息换成占位事件', () => {
  test('超过帧上限的消息：这个序号收到 too_large 占位事件，bytes 为原消息字节数；连接不断开，之后的事件照常送达', async () => {
    const { gw, agent, client } = await setup(cleanups, { claude: loadFaultScript('too-large-message') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1, { timeoutMs: 15_000 });

    // 原消息：模拟 claude 吐出的那一行（加了 deepsea_test_padding 的 assistant 消息），解析后重新编码
    const proc = agent.claudes[0]!;
    const bigLine = proc.outputs.find((l) => l.includes('"deepsea_test_padding"'));
    expect(bigLine).toBeDefined();
    const bytes = Buffer.byteLength(JSON.stringify(JSON.parse(bigLine!)), 'utf8');

    const evs = events(client, sid);
    expectConsecutive(evs, 1);
    const omitted = evs.filter(isDeepSea);
    expect(omitted).toHaveLength(1);
    expect(omitted[0]!.msg).toStrictEqual({ type: 'deepsea_event_omitted', reason: 'too_large', bytes });
    // 除了被换掉的那条，其余照常原样送达，包括之后的 result
    const expected = claudeMessages(proc).map((m) => (m.deepsea_test_padding === undefined ? m : omitted[0]!.msg));
    expect(evs.map((e) => e.msg)).toEqual(expected);
    expect(evs.findIndex(isDeepSea)).toBeLessThan(evs.findIndex(isResult));

    // 中转端和管理端的连接没有断开
    expect(agent.agent.connection.connected).toBe(true);
    expect(agent.logs.filter((l) => l.event === 'disconnected')).toEqual([]);
    expect(agent.logs.filter((l) => l.event === 'connected')).toHaveLength(1);
    expect(gw.logs().filter((e) => e.event === 'agent_offline')).toEqual([]);
    expect(client.isOpen).toBe(true);

    // 补发时也发占位事件
    const c2 = await gw.connectClient('client-agent-a');
    await subscribe(c2, sid, 0);
    await waitForResults(c2, sid, 1);
    expect(events(c2, sid)).toEqual(evs);
    expectNoReplayErrors(agent);
  }, 30_000);
});

describe('session-event-stream / 事件原样转发 / 嵌套过深的消息换成占位事件', () => {
  test('嵌套超过协议深度的消息：这个序号收到 too_deep 占位事件，不带 bytes，序号不跳号', async () => {
    const { gw, agent, client } = await setup(cleanups, { claude: loadFaultScript('too-deep-message') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);

    const evs = events(client, sid);
    expectConsecutive(evs, 1);
    const omitted = evs.filter(isDeepSea);
    expect(omitted).toHaveLength(1);
    expect(omitted[0]!.msg).toStrictEqual({ type: 'deepsea_event_omitted', reason: 'too_deep' });
    expect(Object.keys(omitted[0]!.msg)).not.toContain('bytes');
    const expected = claudeMessages(agent.claudes[0]!).map((m) => (m.deepsea_test_nested === undefined ? m : omitted[0]!.msg));
    expect(evs.map((e) => e.msg)).toEqual(expected);

    expect(agent.agent.connection.connected).toBe(true);
    expect(agent.logs.filter((l) => l.event === 'disconnected')).toEqual([]);

    // 补发时也发占位事件
    const c2 = await gw.connectClient('client-agent-a');
    await subscribe(c2, sid, 0);
    await waitForResults(c2, sid, 1);
    expect(events(c2, sid)).toEqual(evs);
    expectNoReplayErrors(agent);
  });
});
