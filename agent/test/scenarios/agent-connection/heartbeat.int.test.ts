// 场景测试：agent-connection / 用心跳发现失效的连接
// 依据：specs/agent-connection/spec.md；design.md 决策 13。
// 心跳调小：两端都每 200 ms 发 ping、600 ms 没收到任何数据判定失效（规格默认 15 秒 / 30 秒）。
// 中转端经 TCP 代理连管理端，代理 blackhole() 后两个方向都不转发，也不关闭任何一端。
import { afterEach, describe, expect, test } from 'vitest';
import { startTcpProxy, startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isResponse, isStatus, sendRpc, waitFrameAfter } from '../../../../manager/test/scenarios/helpers.ts';
import { Cleanups, FakeSessions, LogCollector, startAgent, TIMING_SLACK_MS, waitUntil } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const HB = { intervalMs: 200, timeoutMs: 600 };
/** 失效判定的时间窗：最后一次收到数据最早在断网前一个心跳间隔，检查最晚晚一个心跳间隔。 */
const DETECT_MIN = HB.timeoutMs - HB.intervalMs - 50;
const DETECT_MAX = HB.timeoutMs + HB.intervalMs + TIMING_SLACK_MS;

describe('agent-connection / 用心跳发现失效的连接 / 网络中断但连接没有收到关闭', () => {
  test('两端都在超时时间左右判定失效：中转端重连，管理端标为离线并通知使用端', async () => {
    const gw = await startTestGateway({ heartbeat: HB });
    cleanups.add(() => gw.close());
    const proxy = await startTcpProxy(gw.port);
    cleanups.add(() => proxy.close());
    const log = new LogCollector();
    const sessions = new FakeSessions();
    sessions.sessions.set('sess-hb', { state: 'idle', lastSeq: 0 });
    // 重连的第一次等待取 1 秒：让测试在两端都判定失效之后、中转端发起重连之前恢复代理，
    // 否则重连的握手会落进黑洞
    const backoff = { initialMs: 1000, maxMs: 1000, jitter: 0 };
    const conn = startAgent(cleanups, {
      url: `wss://localhost:${proxy.port}/agent`,
      ca: gw.ca,
      token: gw.agentToken('agent-a'),
      handlers: sessions.handlers(),
      heartbeat: HB,
      backoff,
      logger: log.logger,
    });
    const client = await gw.connectClient('client-agent-a');
    await gw.waitForLog('agent_online', (e) => e.agentId === 'agent-a', 3000);
    await log.waitForCount('connected', 1, { timeoutMs: 3000 });

    // 先确认健康的连接经过几个超时周期都不会被误判
    await new Promise((r) => setTimeout(r, HB.timeoutMs * 3));
    expect(log.all('heartbeat_timeout')).toHaveLength(0);
    expect(gw.logs().some((e) => e.event === 'agent_offline')).toBe(false);
    expect(conn.connected).toBe(true);

    const markLog = log.entries.length;
    const markFrames = client.frames.length;
    proxy.blackhole();
    const t0 = Date.now();

    const [agentTimeout, managerOffline, status] = await Promise.all([
      log.waitFor('heartbeat_timeout', { from: markLog, timeoutMs: 3000 }),
      gw.waitForLog('agent_offline', (e) => e.agentId === 'agent-a', 3000).then((e) => ({ e, at: Date.now() })),
      waitFrameAfter(client, markFrames, isStatus(false), 3000).then((f) => ({ f, at: Date.now() })),
    ]);
    proxy.restore();

    // 中转端：在超时时间左右判定失效，断开并安排重连
    expect(agentTimeout.at - t0).toBeGreaterThanOrEqual(DETECT_MIN);
    expect(agentTimeout.at - t0).toBeLessThanOrEqual(DETECT_MAX);
    expect(conn.connected).toBe(false);
    await log.waitFor('disconnected', { from: markLog, timeoutMs: 500 });
    await log.waitFor('reconnect_scheduled', { from: markLog, timeoutMs: 500 });

    // 管理端：同样在超时时间左右判定失效，标为离线，使用端收到 online=false
    expect(managerOffline.at - t0).toBeGreaterThanOrEqual(DETECT_MIN);
    expect(managerOffline.at - t0).toBeLessThanOrEqual(DETECT_MAX);
    expect(status.f).toEqual({ ch: 'ctl', type: 'agent_status', online: false });
    expect(status.at - t0).toBeLessThanOrEqual(DETECT_MAX);

    // 网络恢复后中转端按退避重连，管理端重新登记上线
    await log.waitFor('connected', { from: markLog, timeoutMs: backoff.maxMs + TIMING_SLACK_MS + 1000 });
    await waitUntil(() => gw.logs().filter((e) => e.event === 'agent_online').length >= 2, 1000, 'agent back online');
    const back = await waitFrameAfter(client, markFrames, isStatus(true), 1000);
    expect(back).toEqual({ ch: 'ctl', type: 'agent_status', online: true });
    sendRpc(client, 'l1', 'session.list', {});
    const listed = await client.next(isResponse('l1'), 3000);
    expect(listed.result).toEqual({ sessions: [{ sid: 'sess-hb', state: 'idle', lastSeq: 0 }] });
  }, 15_000);
});

describe('agent-connection / 用心跳发现失效的连接（要求：中转端和管理端互相发送心跳）', () => {
  test('管理端不发 ping 时，中转端靠自己的 ping 和收到的 pong 维持连接，两边都不误判', async () => {
    // 管理端在测试时间内不发 ping（间隔 60 秒）：中转端收不到管理端的 ping，只能靠自己发 ping、收 pong 维持；
    // 管理端那边 600 ms 没收到数据也会断开，所以同时验证了中转端确实在发心跳
    const gw = await startTestGateway({ heartbeat: { intervalMs: 60_000, timeoutMs: HB.timeoutMs } });
    cleanups.add(() => gw.close());
    const log = new LogCollector();
    const conn = startAgent(cleanups, {
      url: `${gw.url}/agent`,
      ca: gw.ca,
      token: gw.agentToken('agent-a'),
      handlers: {},
      heartbeat: HB,
      backoff: { initialMs: 100, maxMs: 400, jitter: 0 },
      logger: log.logger,
    });
    await log.waitForCount('connected', 1, { timeoutMs: 3000 });
    await new Promise((r) => setTimeout(r, HB.timeoutMs * 4));
    expect(log.all('heartbeat_timeout')).toHaveLength(0);
    expect(log.all('disconnected')).toHaveLength(0);
    expect(gw.logs().some((e) => e.event === 'agent_offline')).toBe(false);
    expect(conn.connected).toBe(true);
  }, 10_000);

  test('中转端很少发 ping 时，管理端的 ping 也算收到了数据，中转端不误判', async () => {
    const gw = await startTestGateway({ heartbeat: HB });
    cleanups.add(() => gw.close());
    const log = new LogCollector();
    const conn = startAgent(cleanups, {
      url: `${gw.url}/agent`,
      ca: gw.ca,
      token: gw.agentToken('agent-a'),
      handlers: {},
      heartbeat: { intervalMs: 60_000, timeoutMs: HB.timeoutMs },
      backoff: { initialMs: 100, maxMs: 400, jitter: 0 },
      logger: log.logger,
    });
    await log.waitForCount('connected', 1, { timeoutMs: 3000 });
    await new Promise((r) => setTimeout(r, HB.timeoutMs * 4));
    expect(log.all('heartbeat_timeout')).toHaveLength(0);
    expect(log.all('disconnected')).toHaveLength(0);
    expect(gw.logs().some((e) => e.event === 'agent_offline')).toBe(false);
    expect(conn.connected).toBe(true);
  }, 10_000);
});
