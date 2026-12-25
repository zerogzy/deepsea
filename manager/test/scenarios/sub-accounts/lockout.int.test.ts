// 场景测试：sub-accounts / 连续输错后锁定
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「连续输错后锁定」，design.md 决策 4（LoginThrottle 子账号和管理员
// 各一份，按 username_key 计数，用户名存不存在都记，第 5 次失败时锁 15 分钟，锁定期间不校验密码），tasks.md 6.1 的安全项
// （锁定期间密码对也 423；不存在的用户名同样计数；成功清零；和管理员的锁定互不影响）。
//
// 锁定期限用 test-kit 的假时钟（createFakeClock），不靠真实的等待。每次登录要算一次 scrypt（约 100 毫秒），
// 这里的用例各自登录 6 到 11 次。
import { afterEach, expect, test } from 'vitest';
import { login } from '../../../../packages/client-core/src/account-api.ts';
import type { AccountResult, RefreshGrant } from '../../../../packages/client-core/src/account-api.ts';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { clientRaw, ep, headersWithoutDate, jsonOf, MINUTE, SECOND } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

function subLogin(m: TestManager, username: string, password: string): Promise<AccountResult<RefreshGrant>> {
  return login(ep(m), { username, password });
}

function expectLocked(r: AccountResult<RefreshGrant>, label: string): void {
  expect(r.ok, label).toBe(false);
  if (r.ok) return;
  expect(r.status, label).toBe(423);
  expect(r.error, label).toBe('locked');
  expect(r.retryAfterSec, label).toBeGreaterThanOrEqual(1);
  expect(r.retryAfterSec, label).toBeLessThanOrEqual(900);
}

function expectBadCredentials(r: AccountResult<RefreshGrant>, label: string): void {
  expect(r, label).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
}

test('sub-accounts / 连续输错后锁定 / 第 5 次输错后锁定', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);

  for (let i = 1; i <= 4; i++) expectBadCredentials(await subLogin(mgr, 'alice', `deepsea-test-wrong-${i}`), `第 ${i} 次`);
  expectLocked(await subLogin(mgr, 'alice', 'deepsea-test-wrong-5'), '第 5 次');
  // 第 6 次密码对也 423
  expectLocked(await subLogin(mgr, 'alice', PASSWORD), '第 6 次（密码正确）');
  // 按不分大小写的用户名计数
  expectLocked(await subLogin(mgr, 'ALICE', PASSWORD), '大写的用户名');
});

test('sub-accounts / 连续输错后锁定 / 锁定期满后可以登录', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  await mgr.createSubAccount('alice', PASSWORD);

  for (let i = 1; i <= 5; i++) await subLogin(mgr, 'alice', `deepsea-test-wrong-${i}`);
  const locked = await subLogin(mgr, 'alice', PASSWORD);
  expectLocked(locked, '刚锁定');
  // 假时钟没动：剩余正好 15 分钟
  if (!locked.ok) expect(locked.retryAfterSec).toBe(900);

  // 14 分钟后仍锁着，剩余秒数随之减少
  clock.advance(14 * MINUTE);
  const still = await subLogin(mgr, 'alice', PASSWORD);
  expectLocked(still, '14 分钟后');
  if (!still.ok) expect(still.retryAfterSec).toBeLessThanOrEqual(60);

  // 满 15 分钟后可以登录
  clock.advance(MINUTE + SECOND);
  const ok = await subLogin(mgr, 'alice', PASSWORD);
  expect(ok.ok).toBe(true);
});

test('sub-accounts / 连续输错后锁定 / 成功后清零', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);

  for (let i = 1; i <= 4; i++) expectBadCredentials(await subLogin(mgr, 'alice', `deepsea-test-wrong-a${i}`), `前 4 次的第 ${i} 次`);
  expect((await subLogin(mgr, 'alice', PASSWORD)).ok).toBe(true);
  for (let i = 1; i <= 4; i++) expectBadCredentials(await subLogin(mgr, 'alice', `deepsea-test-wrong-b${i}`), `后 4 次的第 ${i} 次`);
  // 对照：清零后再错一次就是连续第 5 次，锁定
  expectLocked(await subLogin(mgr, 'alice', 'deepsea-test-wrong-b5'), '清零后的第 5 次');
});

test('sub-accounts / 连续输错后锁定 / 不存在的用户名同样锁定', async () => {
  // 假时钟不动，两个用户名在同一时刻锁定，剩余秒数相同，响应应当逐字节相同
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  await mgr.createSubAccount('alice', PASSWORD);

  const post = (username: string, password: string) => clientRaw(mgr!, '/client/api/login', { body: { username, password } });
  for (let i = 1; i <= 4; i++) {
    expect((await post('nobody', `deepsea-test-wrong-${i}`)).status, `nobody 第 ${i} 次`).toBe(401);
    expect((await post('alice', `deepsea-test-wrong-${i}`)).status, `alice 第 ${i} 次`).toBe(401);
  }
  const ghost = await post('nobody', 'deepsea-test-wrong-5');
  const real = await post('alice', 'deepsea-test-wrong-5');
  expect(ghost.status).toBe(423);
  expect(real.status).toBe(423);
  expect(Object.keys(jsonOf(ghost) ?? {}).sort()).toEqual(['error', 'retryAfterSec']);
  expect(jsonOf(ghost)?.error).toBe('locked');
  // 形状和存在的用户名被锁定时相同
  expect(ghost.body.equals(real.body), `${ghost.body.toString('utf8')} vs ${real.body.toString('utf8')}`).toBe(true);
  expect(headersWithoutDate(ghost)).toEqual(headersWithoutDate(real));
});

test('sub-accounts / 连续输错后锁定 / 第 5 次输错后锁定（子账号 admin 被锁不影响管理员 admin 登录后台）', async () => {
  mgr = await startTestManager();
  expect(mgr.admin.username).toBe('admin');
  await mgr.createSubAccount('admin', PASSWORD);

  for (let i = 1; i <= 5; i++) await subLogin(mgr, 'admin', `deepsea-test-wrong-${i}`);
  expectLocked(await subLogin(mgr, 'admin', PASSWORD), '子账号 admin');

  const adminLogin = await mgr.adminRequest('POST', '/admin/api/login', { body: mgr.admin });
  expect(adminLogin.status).toBe(200);
});

test('sub-accounts / 连续输错后锁定 / 第 5 次输错后锁定（管理员 admin 被锁不影响子账号 admin 登录）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('admin', PASSWORD);

  for (let i = 1; i <= 5; i++) {
    await mgr.adminRequest('POST', '/admin/api/login', { body: { username: 'admin', password: `deepsea-test-wrong-${i}` } });
  }
  const adminLocked = await mgr.adminRequest('POST', '/admin/api/login', { body: mgr.admin });
  expect(adminLocked.status).toBe(423);

  const r = await subLogin(mgr, 'admin', PASSWORD);
  expect(r.ok).toBe(true);
});
