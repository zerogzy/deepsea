// 场景测试：agent-connection / 用心跳发现失效的连接
// 依据：specs/agent-connection/spec.md；design.md 决策 13。
// 心跳调小：两端都每 200 ms 发 ping、600 ms 没收到任何数据判定失效（规格默认 15 秒 / 30 秒）。
// 中转端经 TCP 代理连管理端，代理 blackhole() 后两个方向都不转发，也不关闭任何一端。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../../manager/src/tls.ts';
import { startTcpProxy, startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isResponse, isStatus, sendRpc, waitFrameAfter } from '../../../../manager/test/scenarios/helpers.ts';
import { Cleanups, FAKE_LISTED_SETTINGS, FakeSessions, fakeClaudeSessionId, LogCollector, startAgent, TIMING_SLACK_MS, waitUntil } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const HB = { intervalMs: 200, timeoutMs: 600 };
/** 失效判定的时间窗：最后一次收到数据最早在断网前一个心跳间隔，检查最晚晚一个心跳间隔。 */
const DETECT_MIN = HB.timeoutMs - HB.intervalMs - 50;
const DETECT_MAX = HB.timeoutMs + HB.intervalMs + TIMING_SLACK_MS;

interface PingOnlyManager {
  readonly url: string;
  readonly ca: string;
  /** 收到中转端 ping 的次数。 */
  agentPings(): number;
  /** 停止向中转端发 ping（之后假管理端不再发任何数据）。 */
  stopPinging(): void;
  close(): Promise<void>;
}

/**
 * 假管理端：接受 /agent 上的任何连接，每 pingIntervalMs 向中转端发一次 ping，
 * 但不回中转端的 ping（autoPong: false），也不发其他任何数据。
 * 这样中转端能收到的数据只有管理端的 ping。
 */
async function startPingOnlyManager(pingIntervalMs: number): Promise<PingOnlyManager> {
  const ca = await generateCa({ commonName: 'DeepSea Test Heartbeat CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server, path: '/agent', autoPong: false });
  const sockets = new Set<WebSocket>();
  let pings = 0;
  let pinging = true;
  const timer = setInterval(() => {
    if (!pinging) return;
    for (const ws of sockets) ws.ping();
  }, pingIntervalMs);
  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('ping', () => pings++);
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => ws.terminate());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `wss://localhost:${(server.address() as AddressInfo).port}`,
    ca: ca.certPem,
    agentPings: () => pings,
    stopPinging: () => {
      pinging = false;
    },
    async close() {
      clearInterval(timer);
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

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
    expect(listed.result).toEqual({ sessions: [{ sid: 'sess-hb', state: 'idle', lastSeq: 0, claudeSessionId: fakeClaudeSessionId('sess-hb'), pending: 0, ...FAKE_LISTED_SETTINGS }] });
  }, 15_000);
});

describe('agent-connection / 用心跳发现失效的连接（要求：中转端和管理端互相发送心跳）', () => {
  test('管理端不发 ping 时，中转端靠自己的 ping 和收到的 pong 维持连接，两边都不误判', async () => {
    // 管理端在测试时间内不发 ping（间隔 60 秒）：中转端收不到管理端的 ping，只能靠自己发 ping、收管理端回的 pong 维持，
    // 验证的是中转端把 pong 算作收到了数据。管理端只在它自己的 ping 定时器里检查超时（design.md 决策 13），
    // 60 秒内一次都不会检查，所以这条不验证中转端在发 ping；那一点由下一条用假管理端计数验证。
    // timeoutMs 必须大于 intervalMs（决策 13），取 120 秒；反正测试时间内管理端既不发 ping 也不检查超时
    const gw = await startTestGateway({ heartbeat: { intervalMs: 60_000, timeoutMs: 120_000 } });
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

  test('中转端发出的 ping 收不到 pong 时，管理端的 ping 也算收到了数据，中转端不误判', async () => {
    // 中转端的心跳照常每 200 ms 发 ping、检查超时，但假管理端不回 pong，也不发别的数据，只每 200 ms 发一次 ping。
    // 中转端能收到的只有管理端的 ping：只有把它算作"收到了对方的数据"，才能在多个超时周期里不判失效。
    const mgr = await startPingOnlyManager(HB.intervalMs);
    cleanups.add(() => mgr.close());
    const log = new LogCollector();
    const conn = startAgent(cleanups, {
      url: `${mgr.url}/agent`,
      ca: mgr.ca,
      token: 'deepsea-fake-agent-token-3b8e1f0a9c7d4e2b6a5f1c0d9e8b7a6c',
      handlers: {},
      heartbeat: HB,
      backoff: { initialMs: 100, maxMs: 400, jitter: 0 },
      logger: log.logger,
    });
    await log.waitForCount('connected', 1, { timeoutMs: 3000 });
    const pingsAtStart = mgr.agentPings();
    await new Promise((r) => setTimeout(r, HB.timeoutMs * 4));
    // 前提：中转端的心跳定时器确实在跑（超时检查就在这个定时器里），它发出的 ping 都没有 pong
    expect(mgr.agentPings() - pingsAtStart).toBeGreaterThanOrEqual((HB.timeoutMs * 4) / HB.intervalMs / 2);
    expect(log.all('heartbeat_timeout')).toHaveLength(0);
    expect(log.all('disconnected')).toHaveLength(0);
    expect(log.all('connected')).toHaveLength(1);
    expect(conn.connected).toBe(true);

    // 对照：管理端停止发 ping 后，中转端什么都收不到了，应在超时时间左右判定失效。
    // 这说明上面维持连接的确实是管理端的 ping，而不是别的数据。
    const mark = log.entries.length;
    mgr.stopPinging();
    const t0 = Date.now();
    const timeout = await log.waitFor('heartbeat_timeout', { from: mark, timeoutMs: 3000 });
    expect(timeout.at - t0).toBeGreaterThanOrEqual(DETECT_MIN);
    expect(timeout.at - t0).toBeLessThanOrEqual(DETECT_MAX);
  }, 10_000);
});
