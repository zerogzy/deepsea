// 场景测试：gateway-routing / 日志不记录凭据 / 鉴权失败的日志
// 依据：specs/gateway-routing/spec.md；日志格式和事件名见 manager/src/log.ts（auth_failed：remote、path）。
// token 都是测试网关现生成的假凭据。
import { afterEach, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../../../packages/test-kit/src/index.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

const WRONG_TOKEN = 'deepsea-wrong-token-zyxwvutsrqponmlkjihgfedcba9876543210';

test('gateway-routing / 日志不记录凭据 / 鉴权失败的日志', async () => {
  gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
  const before = Date.now();

  // 几种失败：错误 token 连两个地址，拿中转端 token 连 /client，拿使用端 token 连 /agent，非 Bearer 头带上真 token
  const attempts: Array<{ path: string; token?: string; header?: string }> = [
    { path: '/agent', token: WRONG_TOKEN },
    { path: '/client', token: WRONG_TOKEN },
    { path: '/client', token: gw.agentToken('agent-a') },
    { path: '/agent', token: gw.clientToken('client-agent-b') },
    { path: '/agent', header: `Basic ${gw.agentToken('agent-b')}` },
  ];
  for (const a of attempts) {
    const r = await gw.connect(a.path, a.token, a.header === undefined ? {} : { header: a.header });
    expect(r.ok).toBe(false);
  }

  // 每次失败都有记录：时间、来源地址、接入地址
  const agentFails = () => gw!.logs().filter((e) => e.event === 'auth_failed' && e.path === '/agent');
  const clientFails = () => gw!.logs().filter((e) => e.event === 'auth_failed' && e.path === '/client');
  await gw.waitForLog('auth_failed', () => agentFails().length >= 3 && clientFails().length >= 2);
  for (const e of [...agentFails(), ...clientFails()]) {
    expect(typeof e.time).toBe('string');
    expect(Date.parse(e.time as string)).toBeGreaterThanOrEqual(before - 1000);
    expect(typeof e.remote).toBe('string');
    expect(e.remote as string).toMatch(/127\.0\.0\.1/);
  }

  // 日志全文不含收到的 token，也不含任何配置的 token
  const all = gw.logLines.join('\n');
  const secrets = [
    WRONG_TOKEN,
    gw.agentToken('agent-a'),
    gw.agentToken('agent-b'),
    gw.clientToken('client-agent-a'),
    gw.clientToken('client-agent-b'),
  ];
  for (const s of secrets) expect(all.includes(s)).toBe(false);
});
