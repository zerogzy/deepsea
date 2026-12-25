// 场景测试：sub-accounts / 子账号改密码
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「子账号改密码」「连续输错后锁定」，design.md 决策 4（改密码时旧密码
// 不对同样计数）、决策 6（password 依次查：锁定 → 旧密码不对 → 新密码不合规 → 成功），sub-accounts.ts 文件头，
// tasks.md 6.1 的安全项（改密码后旧凭据全部 revoked；改密码时旧密码不对也计数）。
//
// "改密码成功"要两台电脑都连着 VM、断言连接以 4003 关闭，完整的场景放第 8 组。这里先测不涉及连接的部分：
// 返回 200 和新凭据、旧凭据换票据 revoked、新凭据能换票据、旧密码登录 401、新密码登录 200。
// "旧密码不对"里"已有的连接不受影响"同样留到第 8 组，这里只测密码和凭据不变。
import { afterEach, expect, test } from 'vitest';
import { changePassword, login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import type { AccountResult, RefreshGrant } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { DAY, ep, MINUTE, REFRESH_RE } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const NEW_PASSWORD = 'deepsea-test-pass-2';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

async function aliceToken(m: TestManager, password = PASSWORD): Promise<string> {
  const r = await login(ep(m), { username: 'alice', password });
  if (!r.ok) throw new Error(`alice 登录失败：${r.status} ${r.error}`);
  return r.refreshToken;
}

function loginStatus(m: TestManager, password: string): Promise<number> {
  return login(ep(m), { username: 'alice', password }).then((r) => (r.ok ? 200 : r.status));
}

function expectLocked(r: AccountResult<unknown>, label: string): void {
  expect(r.ok, label).toBe(false);
  if (r.ok) return;
  expect(r.status, label).toBe(423);
  expect(r.error, label).toBe('locked');
  expect(r.retryAfterSec, label).toBeGreaterThanOrEqual(1);
  expect(r.retryAfterSec, label).toBeLessThanOrEqual(900);
}

test('sub-accounts / 子账号改密码 / 改密码成功（不含连接断开的部分）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const first = await aliceToken(mgr);
  const second = await aliceToken(mgr);

  const before = Date.now();
  const r = await changePassword(ep(mgr), first, { oldPassword: PASSWORD, newPassword: NEW_PASSWORD });
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.refreshToken).toMatch(REFRESH_RE);
  expect(r.refreshToken).not.toBe(first);
  expect(Math.abs(Date.parse(r.expiresAt) - (before + 30 * DAY))).toBeLessThanOrEqual(MINUTE);

  // 两台的旧凭据都作废
  expect(await ticket(ep(mgr), first)).toEqual({ ok: false, status: 401, error: 'revoked' });
  expect(await ticket(ep(mgr), second)).toEqual({ ok: false, status: 401, error: 'revoked' });
  // 新凭据能换到票据
  expect((await ticket(ep(mgr), r.refreshToken)).ok).toBe(true);
  // 旧密码登录 401，新密码登录 200
  expect(await loginStatus(mgr, PASSWORD)).toBe(401);
  expect(await loginStatus(mgr, NEW_PASSWORD)).toBe(200);
});

test('sub-accounts / 子账号改密码 / 旧密码不对', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);

  const r = await changePassword(ep(mgr), token, { oldPassword: 'deepsea-test-wrong-1', newPassword: NEW_PASSWORD });
  expect(r).toEqual({ ok: false, status: 403, error: 'bad_credentials' });

  // 已有的凭据不受影响
  expect((await ticket(ep(mgr), token)).ok).toBe(true);
  // 密码不变
  expect(await loginStatus(mgr, NEW_PASSWORD)).toBe(401);
  expect(await loginStatus(mgr, PASSWORD)).toBe(200);
});

test('sub-accounts / 子账号改密码 / 新密码太短', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);
  const short = 'deepsea'; // 7 个字符
  expect([...short].length).toBe(7);

  const r = await changePassword(ep(mgr), token, { oldPassword: PASSWORD, newPassword: short });
  expect(r).toEqual({ ok: false, status: 400, error: 'weak_password' });

  // 密码不变，凭据不受影响
  expect((await ticket(ep(mgr), token)).ok).toBe(true);
  expect(await loginStatus(mgr, short)).toBe(401);
  expect(await loginStatus(mgr, PASSWORD)).toBe(200);
});

test('sub-accounts / 子账号改密码 / 旧密码不对（计入连续失败次数，第 5 次起锁定）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);

  for (let i = 1; i <= 4; i++) {
    const r = await changePassword(ep(mgr), token, { oldPassword: `deepsea-test-wrong-${i}`, newPassword: NEW_PASSWORD });
    expect(r, `第 ${i} 次`).toEqual({ ok: false, status: 403, error: 'bad_credentials' });
  }
  expectLocked(
    await changePassword(ep(mgr), token, { oldPassword: 'deepsea-test-wrong-5', newPassword: NEW_PASSWORD }),
    '第 5 次旧密码不对',
  );
  // 锁定期间用正确的旧密码改密码也 423，密码不变
  expectLocked(await changePassword(ep(mgr), token, { oldPassword: PASSWORD, newPassword: NEW_PASSWORD }), '锁定后正确的旧密码');
  // 锁定期间用正确的密码登录也 423
  expectLocked(await login(ep(mgr), { username: 'alice', password: PASSWORD }), '锁定后正确的密码登录');
  // 凭据本身没被作废
  expect((await ticket(ep(mgr), token)).ok).toBe(true);
});
