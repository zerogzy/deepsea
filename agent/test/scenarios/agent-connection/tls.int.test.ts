// 场景测试：agent-connection / 中转端只信任配置的 CA
// 依据：specs/agent-connection/spec.md；design.md 决策 12。
// 中转端拿 trustedCa 作为 ca 去连出示问题证书的 TLS 服务器；证书校验失败时不得发出任何字节（含 token）。
import { afterEach, describe, expect, test } from 'vitest';
import { startBadTlsServer } from '../../../../packages/test-kit/src/index.ts';
import { backoffDelay } from '../../../src/backoff.ts';
import type { BackoffOptions } from '../../../src/backoff.ts';
import { Cleanups, gaps, LogCollector, startAgent, TIMING_SLACK_MS } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const TOKEN = 'moor-fake-agent-token-tls-0a1b2c3d4e5f60718293a4b5c6d7e8f9';
const BACKOFF: BackoffOptions = { initialMs: 100, maxMs: 400, jitter: 0 };

describe('agent-connection / 中转端只信任配置的 CA / 证书不是配置的 CA 签发的', () => {
  test('连接失败，token 没有被发送，中转端按退避规则重试', async () => {
    const bad = await startBadTlsServer('untrusted');
    cleanups.add(() => bad.close());
    const log = new LogCollector();
    let onConnected = 0;
    const conn = startAgent(cleanups, {
      url: `wss://localhost:${bad.port}/agent`,
      ca: bad.trustedCa,
      token: TOKEN,
      handlers: {},
      onConnected: () => onConnected++,
      backoff: BACKOFF,
      logger: log.logger,
    });

    // 至少 5 次失败：间隔应为 100、200、400、400（封顶）
    const failures = await log.waitForCount('connect_failed', 5, { timeoutMs: 5000 });
    for (const f of failures) expect(typeof f.fields.reason).toBe('string');
    const expected = [0, 1, 2, 3].map((i) => backoffDelay(i, BACKOFF));
    expect(expected).toEqual([100, 200, 400, 400]);
    const actual = gaps(failures.map((f) => f.at));
    actual.forEach((gap, i) => {
      expect(gap).toBeGreaterThanOrEqual(expected[i]! - 20);
      expect(gap).toBeLessThanOrEqual(expected[i]! + TIMING_SLACK_MS);
    });
    // 安排重连的日志给出同样的间隔
    const scheduled = log.all('reconnect_scheduled').slice(0, 4).map((e) => e.fields.delayMs);
    expect(scheduled).toEqual(expected);

    expect(conn.connected).toBe(false);
    expect(onConnected).toBe(0);
    expect(log.all('connected')).toHaveLength(0);
    // 服务器一个字节都没收到：HTTP 升级请求和 Authorization 头都没有发出
    expect(bad.received()).toBe('');
    expect(log.text()).not.toContain(TOKEN);
  });
});

describe('agent-connection / 中转端只信任配置的 CA / 主机名不符', () => {
  test('证书由配置的 CA 签发但不含 localhost：连接失败，token 没有被发送', async () => {
    const bad = await startBadTlsServer('wrong-host');
    cleanups.add(() => bad.close());
    const log = new LogCollector();
    const conn = startAgent(cleanups, {
      url: `wss://localhost:${bad.port}/agent`,
      ca: bad.trustedCa,
      token: TOKEN,
      handlers: {},
      backoff: BACKOFF,
      logger: log.logger,
    });

    // 等两次失败，确认重试时也同样不发送
    const failures = await log.waitForCount('connect_failed', 2, { timeoutMs: 3000 });
    for (const f of failures) expect(typeof f.fields.reason).toBe('string');
    expect(conn.connected).toBe(false);
    expect(log.all('connected')).toHaveLength(0);
    expect(bad.received()).toBe('');
    expect(log.text()).not.toContain(TOKEN);
  });

  test('用 IP 地址连接、证书里没有这个 IP：连接失败，token 没有被发送', async () => {
    // wrong-host 证书只含 other.invalid，用 127.0.0.1 连同样应当校验失败
    const bad = await startBadTlsServer('wrong-host');
    cleanups.add(() => bad.close());
    const log = new LogCollector();
    startAgent(cleanups, {
      url: `wss://127.0.0.1:${bad.port}/agent`,
      ca: bad.trustedCa,
      token: TOKEN,
      handlers: {},
      backoff: BACKOFF,
      logger: log.logger,
    });

    await log.waitForCount('connect_failed', 2, { timeoutMs: 3000 });
    expect(log.all('connected')).toHaveLength(0);
    expect(bad.received()).toBe('');
  });
});
