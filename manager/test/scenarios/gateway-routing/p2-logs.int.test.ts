// 场景测试（数据库模式）：gateway-routing / 日志不记录凭据 / 用票据连接的日志
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「日志不记录凭据」，design.md 决策 4（票据 60 秒有效）、
// 决策 5（日志：连接成功记 identity、vm、cid；鉴权失败只记路径、状态码和失败的类别，不记凭据）。
// 日志事件名见 manager/src/log.ts（client_connected、client_disconnected、auth_failed）。
//
// 票据过期用假时钟：拿到票据后 advance 61 秒再握手。advance 时不留着打开的连接，免得心跳的计时器也走了假时钟。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { handshakeOutcome, mustConnectAgent, mustConnectClient, subWithVm, waitLogCount } from '../helpers.ts';

const PASSWORD = 'moor-test-pass-1';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

describe('gateway-routing / 日志不记录凭据 / 用票据连接的日志', () => {
  test('用票据连接成功、之后用过期的票据握手失败：两条日志都有，日志里没有 moor_tk_、moor_rt_、moor_at_ 开头的字符串', async () => {
    const clock = createFakeClock();
    tm = await startTestManager({ clock });
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    await mustConnectAgent(tm, a.agentToken);
    const refresh = await tm.login('alice', PASSWORD);
    const good = await tm.ticket(refresh);
    const stale = await tm.ticket(refresh);

    // 连接成功的记录
    const conn = await mustConnectClient(tm, good);
    const connected = await tm.waitForLog('client_connected', () => true, 2000);
    expect(typeof connected.cid).toBe('string');
    await conn.close();
    await waitLogCount(tm, 'client_disconnected', 1);

    // 过期的票据握手失败的记录
    clock.advance(61_000);
    expect(handshakeOutcome(await tm.connectClient(stale))).toEqual({ ok: false, status: 401 });
    const failed = await tm.waitForLog('auth_failed', (e) => e.path === '/client', 2000);
    expect(failed.path).toBe('/client');

    const all = tm.logLines.join('\n');
    for (const prefix of ['moor_tk_', 'moor_rt_', 'moor_at_']) expect(all, prefix).not.toContain(prefix);
    // 原文的 base64url 部分也不在（防止去掉前缀后照样记了）
    for (const secret of [good, stale, refresh, a.agentToken]) expect(all).not.toContain(secret.slice(8));
  });
});
