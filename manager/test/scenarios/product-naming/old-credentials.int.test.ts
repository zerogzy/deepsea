// 场景测试：product-naming / 旧名字的凭据和环境变量不再有效（中转端接入凭据、记住登录的凭据、票据）
// 依据：openspec/changes/rename-to-deepsea/specs/product-naming/spec.md「旧名字的凭据和环境变量不再有效」，
// design.md 决策 10（旧前缀的凭据在格式检查这一步就不通过，走和"格式不对"相同的路，返回的错误不变）。
//
// 每种凭据测两种旧前缀的写法：
// - 旧前缀加一个固定的 43 字符主体（形状对、从没签发过）；
// - 旧前缀加管理端刚签发的真凭据的主体（只换了前缀）。这一种能看出管理端是不是还认旧前缀。
// 两种的结果都要和一串格式不对的凭据（not-a-token）完全相同：握手状态码、鉴权失败日志（去掉时间和来源地址）、
// 换票据的状态码、响应体和响应头（去掉 Date）。凭据都是测试里手写或测试管理端现签发的假凭据。
import { afterEach, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { hashToken } from '../../../src/tokens.ts';
import { handshakeOutcome, mustConnectAgent, subWithVm } from '../helpers.ts';
import { clientRaw, headersWithoutDate, jsonOf } from '../sub-accounts/helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
/** 43 个 base64url 字符的假主体。 */
const BODY = 'Zq3Xw9-Lm_Pk7Rt2Vn8Bc4Hj6Fd1Gs5Ky0Ue_Oa-Tiu';
/** 格式不对的凭据。 */
const MALFORMED = 'not-a-token';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

/** 取凭据里 `_<kind>_` 之后的 43 字符主体；形状不对时报错。 */
function bodyOf(token: string, kind: 'at' | 'rt' | 'tk'): string {
  const m = new RegExp(`^[a-z]+_${kind}_([A-Za-z0-9_-]{43})$`).exec(token);
  if (m === null) throw new Error(`凭据形状不对（长度 ${token.length}）`);
  return m[1]!;
}

/** 某个入口上的鉴权失败日志，去掉每次都不同的时间和来源地址。 */
function authFailures(m: TestManager, path: string): Array<Record<string, unknown>> {
  return m
    .logs()
    .filter((e) => e.event === 'auth_failed' && e.path === path)
    .map((e) => {
      const { time: _time, remote: _remote, ...rest } = e;
      return rest;
    });
}

/** 等某个入口上的鉴权失败日志达到 n 条，返回第 n 条（去掉时间和来源地址）。 */
async function nthAuthFailure(m: TestManager, path: string, n: number): Promise<Record<string, unknown>> {
  await m.waitForLog('auth_failed', () => authFailures(m, path).length >= n, 2000);
  return authFailures(m, path)[n - 1]!;
}

test('product-naming / 旧名字的凭据和环境变量不再有效 / 旧前缀的接入凭据', async () => {
  expect(BODY).toMatch(/^[A-Za-z0-9_-]{43}$/);
  tm = await startTestManager();
  const { agentToken } = await tm.createVm('vm-a');

  // 对照：格式不对的凭据
  const malformed = handshakeOutcome(await tm.connectAgent(MALFORMED));
  expect(malformed).toEqual({ ok: false, status: 401 });
  const malformedLog = await nthAuthFailure(tm, '/agent', 1);

  const olds = ['moor_at_' + BODY, 'moor_at_' + bodyOf(agentToken, 'at')];
  for (const [i, old] of olds.entries()) {
    const label = i === 0 ? '旧前缀加固定主体' : '旧前缀加真凭据的主体';
    expect(handshakeOutcome(await tm.connectAgent(old)), label).toEqual(malformed);
    expect(await nthAuthFailure(tm, '/agent', i + 2), label).toEqual(malformedLog);
  }

  // 对照：同一个主体配上新前缀（就是签发的真凭据）能连上
  expect(agentToken.startsWith('deepsea_at_')).toBe(true);
  expect(handshakeOutcome(await tm.connectAgent(agentToken))).toEqual({ ok: true });
});

test('product-naming / 旧名字的凭据和环境变量不再有效 / 登记过的旧前缀接入凭据', async () => {
  // 改名前建的数据目录：VM 行里登记的是旧前缀接入凭据的哈希。用同样的办法给另一台登记一个新前缀的凭据作正对照，
  // 证明被拒是因为前缀，不是登记的办法不对。管理端重启后只从数据库里读这些登记。
  const OTHER_BODY = 'Pq7Rt2-Vn8Bc_4Hj6Fd1Gs5Ky0UeOaTiuZq3Xw9Lm-k';
  expect(OTHER_BODY).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const oldToken = 'moor_at_' + BODY;
  const newToken = 'deepsea_at_' + OTHER_BODY;
  tm = await startTestManager();
  const a = await tm.createVm('vm-a');
  const b = await tm.createVm('vm-b');
  tm.store.vms.update(a.vmId, { agentTokenHash: hashToken(oldToken) });
  tm.store.vms.update(b.vmId, { agentTokenHash: hashToken(newToken) });
  await tm.restart();
  expect(tm.store.vms.get(a.vmId)?.agentTokenHash).toBe(hashToken(oldToken));

  // 正对照：同样登记的新前缀凭据能连上
  expect(handshakeOutcome(await tm.connectAgent(newToken))).toEqual({ ok: true });

  // 对照：格式不对的凭据
  const malformed = handshakeOutcome(await tm.connectAgent(MALFORMED));
  expect(malformed).toEqual({ ok: false, status: 401 });
  const malformedLog = await nthAuthFailure(tm, '/agent', 1);

  expect(handshakeOutcome(await tm.connectAgent(oldToken))).toEqual(malformed);
  expect(await nthAuthFailure(tm, '/agent', 2)).toEqual(malformedLog);
});

test('product-naming / 旧名字的凭据和环境变量不再有效 / 旧前缀的登录凭据和票据', async () => {
  tm = await startTestManager();
  const { agentToken } = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
  await mustConnectAgent(tm, agentToken);
  const refresh = await tm.login('alice', PASSWORD);

  // 换票据：对照是格式不对的登录凭据
  const base = await clientRaw(tm, '/client/api/ticket', { bearer: MALFORMED });
  expect(base.status).toBe(401);
  const rtOlds = ['moor_rt_' + BODY, 'moor_rt_' + bodyOf(refresh, 'rt')];
  for (const [i, old] of rtOlds.entries()) {
    const label = i === 0 ? '登录凭据：旧前缀加固定主体' : '登录凭据：旧前缀加真凭据的主体';
    const res = await clientRaw(tm, '/client/api/ticket', { bearer: old });
    expect(res.status, label).toBe(base.status);
    expect(jsonOf(res), label).toEqual(jsonOf(base));
    expect(headersWithoutDate(res), label).toEqual(headersWithoutDate(base));
  }

  // 数据库里登记过的旧前缀登录凭据（改名前建的数据目录）：照真凭据那一行登记旧前缀、新前缀各一个，
  // 新前缀的能换到票据（正对照，证明被拒是因为前缀），旧前缀的和格式不对的结果相同
  const row = tm.store.refreshTokens.get(hashToken(refresh));
  expect(row).toBeDefined();
  const OTHER_BODY = 'Rk4Wm7-Np2Qs_8Tv3Xy6Za9Bc1De5Fg0Hj-Lo_Pu7We';
  expect(OTHER_BODY).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const registeredOld = 'moor_rt_' + OTHER_BODY;
  const registeredNew = 'deepsea_rt_' + OTHER_BODY;
  tm.store.refreshTokens.insert({ ...row!, tokenHash: hashToken(registeredOld) });
  tm.store.refreshTokens.insert({ ...row!, tokenHash: hashToken(registeredNew) });
  expect((await clientRaw(tm, '/client/api/ticket', { bearer: registeredNew })).status).toBe(200);
  {
    const label = '登录凭据：数据库里登记过的旧前缀';
    const res = await clientRaw(tm, '/client/api/ticket', { bearer: registeredOld });
    expect(res.status, label).toBe(base.status);
    expect(jsonOf(res), label).toEqual(jsonOf(base));
    expect(headersWithoutDate(res), label).toEqual(headersWithoutDate(base));
  }

  // 连使用端入口：对照是格式不对的票据
  const ticket = await tm.ticket(refresh);
  const malformed = handshakeOutcome(await tm.connectClient(MALFORMED));
  expect(malformed).toEqual({ ok: false, status: 401 });
  const malformedLog = await nthAuthFailure(tm, '/client', 1);
  const tkOlds = ['moor_tk_' + BODY, 'moor_tk_' + bodyOf(ticket, 'tk')];
  for (const [i, old] of tkOlds.entries()) {
    const label = i === 0 ? '票据：旧前缀加固定主体' : '票据：旧前缀加真票据的主体';
    expect(handshakeOutcome(await tm.connectClient(old)), label).toEqual(malformed);
    expect(await nthAuthFailure(tm, '/client', i + 2), label).toEqual(malformedLog);
  }

  // 对照：新前缀的真登录凭据能换到票据，真票据能连上
  expect(refresh.startsWith('deepsea_rt_')).toBe(true);
  expect(ticket.startsWith('deepsea_tk_')).toBe(true);
  expect((await clientRaw(tm, '/client/api/ticket', { bearer: refresh })).status).toBe(200);
  expect(handshakeOutcome(await tm.connectClient(ticket))).toEqual({ ok: true });
});
