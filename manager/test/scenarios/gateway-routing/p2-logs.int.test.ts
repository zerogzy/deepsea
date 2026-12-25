// 场景测试（数据库模式）：gateway-routing / 日志不记录凭据 / 用票据连接的日志、鉴权失败的日志
// （配置 token 模式的"鉴权失败的日志"在 auth-log.int.test.ts。）
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「日志不记录凭据」，design.md 决策 4（票据 60 秒有效）、
// 决策 5（日志：连接成功记 identity、vm、cid；鉴权失败只记路径、状态码和失败的类别，不记凭据）。
// 日志事件名见 manager/src/log.ts（client_connected、client_disconnected、auth_failed）。
//
// 票据过期用假时钟：拿到票据后 advance 61 秒再握手。advance 时不留着打开的连接，免得心跳的计时器也走了假时钟。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { handshakeOutcome, mustConnectAgent, mustConnectClient, subWithVm, waitLogCount } from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

describe('gateway-routing / 日志不记录凭据 / 用票据连接的日志', () => {
  test('用票据连接成功、之后用过期的票据握手失败：两条日志都有，日志里没有 deepsea_tk_、deepsea_rt_、deepsea_at_ 开头的字符串', async () => {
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
    for (const prefix of ['deepsea_tk_', 'deepsea_rt_', 'deepsea_at_']) expect(all, prefix).not.toContain(prefix);
    // 原文的 base64url 部分也不在（防止去掉前缀后照样记了）
    for (const secret of [good, stale, refresh, a.agentToken]) expect(all).not.toContain(secret.slice('deepsea_rt_'.length));
  });
});

/**
 * 错误的接入凭据：带 deepsea_at_ 前缀的假凭据，和随意的字符串。
 * 带前缀的这个主体正好 43 个字符、格式对，走"格式对、按哈希查不到"这条路径（接入凭据加格式检查后改的，见用例里的前提断言）。
 */
const WRONG_AT_PREFIXED = 'deepsea_at_deepsea-test-wrong-agent-token-4f7a1c9e2b6d';
const WRONG_RANDOM_AGENT = 'deepsea-test-random-agent-cred-0a9b8c7d6e5f4a3b2c1d';
/**
 * 错误的票据：带 deepsea_tk_ 前缀的假票据，和随意的字符串。
 * 带前缀的这个主体正好 43 个字符、格式对，走"格式对、按哈希查不到"这条路径（改名时主体变长过一次，见用例里的前提断言）。
 */
const WRONG_TK_PREFIXED = 'deepsea_tk_deepsea-test-wrong-ticket-8e2c4a6f1b3d5e7a9';
const WRONG_RANDOM_TICKET = 'deepsea-test-random-ticket-1f2e3d4c5b6a7980abcd';

describe('gateway-routing / 日志不记录凭据 / 鉴权失败的日志', () => {
  test('数据库模式：错误的接入凭据连 /agent、错误和过期的票据连 /client，每次都有鉴权失败的记录（时间、来源地址、接入地址）；日志里没有收到的凭据、数据库里的凭据，也没有 deepsea_at_、deepsea_tk_、deepsea_rt_ 开头的串', async () => {
    const clock = createFakeClock();
    tm = await startTestManager({ clock });
    // 数据库里的凭据：一台 VM 的接入凭据，一个子账号的刷新令牌和票据
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const refresh = await tm.login('alice', PASSWORD);
    const stale = await tm.ticket(refresh);
    // 前提：数据库里的凭据确实是带前缀的形式（否则后面查前缀的断言没有意义）
    expect(a.agentToken.startsWith('deepsea_at_')).toBe(true);
    expect(refresh.startsWith('deepsea_rt_')).toBe(true);
    expect(stale.startsWith('deepsea_tk_')).toBe(true);
    // 前提：带前缀的假接入凭据和真接入凭据同一格式，能过格式检查、走到按哈希查缓存
    expect(WRONG_AT_PREFIXED).toMatch(/^deepsea_at_[A-Za-z0-9_-]{43}$/);
    expect(WRONG_AT_PREFIXED.length).toBe(a.agentToken.length);
    // 前提：带前缀的假票据和真票据同一格式，能过格式检查、走到按哈希查表
    expect(WRONG_TK_PREFIXED).toMatch(/^deepsea_tk_[A-Za-z0-9_-]{43}$/);
    expect(WRONG_TK_PREFIXED.length).toBe(stale.length);

    const startedAt = clock.now();

    // 中转端入口：带前缀的假凭据、随意字符串、拿刷新令牌当接入凭据
    for (const token of [WRONG_AT_PREFIXED, WRONG_RANDOM_AGENT, refresh]) {
      expect(handshakeOutcome(await tm.connectAgent(token)), token.slice(0, 'deepsea_rt_'.length)).toMatchObject({ ok: false });
    }
    // 使用端入口：带前缀的假票据、随意字符串、拿接入凭据和刷新令牌当票据
    for (const token of [WRONG_TK_PREFIXED, WRONG_RANDOM_TICKET, a.agentToken, refresh]) {
      expect(handshakeOutcome(await tm.connectClient(token)), token.slice(0, 'deepsea_rt_'.length)).toMatchObject({ ok: false });
    }
    // 过期的票据（决策 4：60 秒有效）
    clock.advance(61_000);
    expect(handshakeOutcome(await tm.connectClient(stale))).toEqual({ ok: false, status: 401 });

    const agentFails = (): Array<Record<string, unknown>> => tm!.logs().filter((e) => e.event === 'auth_failed' && e.path === '/agent');
    const clientFails = (): Array<Record<string, unknown>> => tm!.logs().filter((e) => e.event === 'auth_failed' && e.path === '/client');
    await tm.waitForLog('auth_failed', () => agentFails().length >= 3 && clientFails().length >= 5, 2000);
    expect(agentFails()).toHaveLength(3);
    expect(clientFails()).toHaveLength(5);
    for (const e of [...agentFails(), ...clientFails()]) {
      expect(typeof e.time).toBe('string');
      expect(Number.isNaN(Date.parse(e.time as string))).toBe(false);
      expect(Date.parse(e.time as string)).toBeGreaterThanOrEqual(startedAt - 1000);
      expect(typeof e.remote).toBe('string');
      expect(e.remote as string).toMatch(/127\.0\.0\.1/);
    }

    const all = tm.logLines.join('\n');
    // 收到的凭据和数据库里的凭据，原文都不在
    for (const secret of [WRONG_AT_PREFIXED, WRONG_RANDOM_AGENT, WRONG_TK_PREFIXED, WRONG_RANDOM_TICKET, a.agentToken, refresh, stale]) {
      expect(all.includes(secret), secret.slice(0, 'deepsea_rt_'.length)).toBe(false);
    }
    // 去掉前缀后的部分也不在（防止去掉前缀后照样记了）
    for (const secret of [WRONG_AT_PREFIXED, WRONG_TK_PREFIXED, a.agentToken, refresh, stale]) {
      expect(all.includes(secret.slice('deepsea_rt_'.length)), secret.slice(0, 'deepsea_rt_'.length)).toBe(false);
    }
    for (const prefix of ['deepsea_at_', 'deepsea_tk_', 'deepsea_rt_']) expect(all, prefix).not.toContain(prefix);
  });
});
