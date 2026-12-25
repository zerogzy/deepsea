// 场景测试：agent-connection / 断线后按退避自动重连
// 依据：specs/agent-connection/spec.md；design.md 决策 11（鉴权失败返回 401）。
// 「断线不影响会话运行 / 回复过程中断线」要等会话和事件流实现之后再写，不在这里。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isResponse, sendRpc } from '../../../../manager/test/scenarios/helpers.ts';
import { backoffDelay } from '@deepsea/protocol';
import type { BackoffOptions } from '@deepsea/protocol';
import { Cleanups, FAKE_WRONG_TOKEN, FakeSessions, FAKE_LISTED_SETTINGS, fakeClaudeSessionId, gaps, LogCollector, startAgent, TIMING_SLACK_MS, waitUntil } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-connection / 断线后按退避自动重连 / token 被拒绝', () => {
  test('管理端以 401 拒绝：中转端按退避继续重试，日志记 auth_rejected，不记 token', async () => {
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const log = new LogCollector();
    const backoff: BackoffOptions = { initialMs: 100, maxMs: 400, jitter: 0 };
    const conn = startAgent(cleanups, {
      url: `${gw.url}/agent`,
      ca: gw.ca,
      token: FAKE_WRONG_TOKEN,
      handlers: {},
      backoff,
      logger: log.logger,
    });

    // 中转端这边：至少 5 次 auth_rejected，状态码 401，间隔 100、200、400、400
    const rejected = await log.waitForCount('auth_rejected', 5, { timeoutMs: 5000 });
    for (const r of rejected) expect(r.fields.status).toBe(401);
    const expected = [0, 1, 2, 3].map((i) => backoffDelay(i, backoff));
    expect(expected).toEqual([100, 200, 400, 400]);
    gaps(rejected.map((r) => r.at)).forEach((gap, i) => {
      expect(gap).toBeGreaterThanOrEqual(expected[i]! - 20);
      expect(gap).toBeLessThanOrEqual(expected[i]! + TIMING_SLACK_MS);
    });
    expect(log.all('reconnect_scheduled').slice(0, 4).map((e) => e.fields.delayMs)).toEqual(expected);

    // 管理端这边：同一时间段内记录到多次 /agent 的鉴权失败，间隔同样符合退避
    const authFailed = gw.logs().filter((e) => e.event === 'auth_failed' && e.path === '/agent');
    expect(authFailed.length).toBeGreaterThanOrEqual(5);
    gaps(authFailed.slice(0, 5).map((e) => Date.parse(e.time as string))).forEach((gap, i) => {
      expect(gap).toBeGreaterThanOrEqual(expected[i]! - 20);
      expect(gap).toBeLessThanOrEqual(expected[i]! + TIMING_SLACK_MS);
    });
    expect(gw.logs().some((e) => e.event === 'agent_online')).toBe(false);

    expect(conn.connected).toBe(false);
    expect(log.all('connected')).toHaveLength(0);
    // 中转端日志全文不含 token
    expect(log.text()).not.toContain(FAKE_WRONG_TOKEN);
  });
});

describe('agent-connection / 断线后按退避自动重连 / 管理端重启', () => {
  test('管理端恢复后的一个退避周期内重新连上，此前打开的会话仍然存在', async () => {
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const log = new LogCollector();
    const sessions = new FakeSessions();
    const backoff: BackoffOptions = { initialMs: 100, maxMs: 400, jitter: 0 };
    let onConnected = 0;
    let onDisconnected = 0;
    const conn = startAgent(cleanups, {
      url: `${gw.url}/agent`,
      ca: gw.ca,
      token: gw.agentToken('agent-a'),
      handlers: sessions.handlers(),
      onConnected: () => onConnected++,
      onDisconnected: () => onDisconnected++,
      backoff,
      logger: log.logger,
    });
    await gw.waitForLog('agent_online', (e) => e.agentId === 'agent-a', 3000);

    // 使用端经管理端打开一个会话
    const c1 = await gw.connectClient('client-agent-a');
    sendRpc(c1, 'o1', 'session.open', {});
    const opened = await c1.next(isResponse('o1'), 3000);
    expect(opened.error).toBeUndefined();
    const sid = opened.result.sid as string;

    // 管理端停 1.5 秒：期间中转端的重连都失败，退避涨到上限 400
    await gw.restart(1500);
    const upAt = Date.now();
    await waitUntil(() => gw.logs().filter((e) => e.event === 'agent_online').length >= 2, backoff.maxMs + TIMING_SLACK_MS, 'agent back online');
    expect(Date.now() - upAt).toBeLessThanOrEqual(backoff.maxMs + TIMING_SLACK_MS);
    await log.waitForCount('connected', 2, { timeoutMs: 1000 });
    expect(conn.connected).toBe(true);
    expect(onConnected).toBe(2);
    expect(onDisconnected).toBe(1);
    expect(log.all('disconnected')).toHaveLength(1);
    // 停机期间的失败按退避重试，间隔涨到了上限
    const downDelays = log.all('reconnect_scheduled').map((e) => e.fields.delayMs);
    expect(downDelays.slice(0, 3)).toEqual([0, 1, 2].map((i) => backoffDelay(i, backoff)));
    expect(downDelays).toContain(backoff.maxMs);

    // 重启后的管理端没有旧状态；新连上的使用端列出会话，仍能看到之前打开的那个
    const c2 = await gw.connectClient('client-agent-a');
    sendRpc(c2, 'l1', 'session.list', {});
    const listed = await c2.next(isResponse('l1'), 3000);
    expect(listed.error).toBeUndefined();
    expect(listed.result.sessions).toEqual([{ sid, state: 'idle', lastSeq: 0, claudeSessionId: fakeClaudeSessionId(sid), pending: 0, ...FAKE_LISTED_SETTINGS }]);
  }, 15_000);

  test('连上之后退避间隔重置：再次断开后第一次重连等 initialMs', async () => {
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const log = new LogCollector();
    const backoff: BackoffOptions = { initialMs: 100, maxMs: 400, jitter: 0 };
    startAgent(cleanups, {
      url: `${gw.url}/agent`,
      ca: gw.ca,
      token: gw.agentToken('agent-a'),
      handlers: {},
      backoff,
      logger: log.logger,
    });
    await log.waitForCount('connected', 1, { timeoutMs: 3000 });

    // 第一次停机：退避涨到上限
    await gw.restart(1500);
    await log.waitForCount('connected', 2, { timeoutMs: backoff.maxMs + TIMING_SLACK_MS + 1000 });
    expect(log.all('reconnect_scheduled').map((e) => e.fields.delayMs)).toContain(backoff.maxMs);

    // 第二次停机：断开后第一次安排的重连应当回到 initialMs
    const mark = log.entries.length;
    await gw.restart(1000);
    await log.waitForCount('connected', 1, { from: mark, timeoutMs: backoff.maxMs + TIMING_SLACK_MS + 1000 });
    const again = log.all('reconnect_scheduled', mark).map((e) => e.fields.delayMs);
    expect(again[0]).toBe(backoff.initialMs);
    expect(again.slice(0, 3)).toEqual([0, 1, 2].map((i) => backoffDelay(i, backoff)));
  }, 15_000);
});
