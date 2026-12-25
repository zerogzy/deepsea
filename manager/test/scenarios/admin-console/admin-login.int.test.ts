// 场景测试：admin-console / 管理员登录和会话
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「管理员登录和会话」，design.md 决策 4（锁定）、决策 7（会话），
// tasks.md 5.1 的安全项（没登录、cookie 不对、过期、退出后回 401；锁定期间密码对也 423；用户名不存在也计数）。
//
// 会话期限和锁定都用 test-kit 的假时钟（createFakeClock），不靠真实的等待。
// "会话还能用"用 GET /admin/api/me（200）判断；规格里写的 GET /admin/api/vms 在第 7 组才有路由，但鉴权要先于路由，
// 没登录或会话无效时它也必须回 401，所以"过期之后""退出之后"那一步照规格用 GET /admin/api/vms 断言 401。
import { afterEach, expect, test } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';

const MINUTE = 60_000;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

function login(m: TestManager, username: string, password: string): Promise<AdminHttpResponse> {
  return m.adminRequest('POST', '/admin/api/login', { body: { username, password } });
}

function expectUnauthorized(res: AdminHttpResponse, label: string): void {
  expect(res.status, label).toBe(401);
  expect(res.body?.error, label).toBe('unauthorized');
  expect(res.body?.message, label).toBe(ERROR_MESSAGES.unauthorized);
}

test('admin-console / 管理员登录和会话 / 没登录', async () => {
  mgr = await startTestManager();
  expectUnauthorized(await mgr.adminRequest('GET', '/admin/api/vms'), '不带 cookie GET vms');
  expectUnauthorized(await mgr.adminRequest('GET', '/admin/api/me'), '不带 cookie GET me');
});

test('admin-console / 管理员登录和会话 / 没登录（cookie 不对也回 401）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const value = s.cookie.slice('deepsea_admin='.length);
  const forged = `deepsea_as_${'A'.repeat(43)}`;
  const bad = [
    `deepsea_admin=${forged}`,
    'deepsea_admin=',
    `deepsea_admin=${value}x`,
    `deepsea_admin=${value.slice(0, -1)}`,
    // 凭据对、cookie 名不对
    `deepsea_other=${value}`,
  ];
  for (const cookie of bad) {
    expectUnauthorized(await mgr.adminRequest('GET', '/admin/api/me', { cookie }), cookie);
    expectUnauthorized(await mgr.adminRequest('GET', '/admin/api/vms', { cookie }), cookie);
  }
  // 对照：原来的 cookie 能用
  expect((await s.get('/admin/api/me')).status).toBe(200);
});

test('admin-console / 管理员登录和会话 / 空闲过期', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  const s = await mgr.adminSession();
  expect((await s.get('/admin/api/me')).status).toBe(200);

  // 每次请求刷新空闲时间：隔 29 分钟请求两次，到登录后 58 分钟仍可用
  clock.advance(29 * MINUTE);
  expect((await s.get('/admin/api/me')).status).toBe(200);
  clock.advance(29 * MINUTE);
  expect((await s.get('/admin/api/me')).status).toBe(200);

  // 31 分钟没有任何请求
  clock.advance(31 * MINUTE);
  expectUnauthorized(await s.get('/admin/api/vms'), '空闲 31 分钟后 GET vms');
  expectUnauthorized(await s.get('/admin/api/me'), '空闲 31 分钟后 GET me');
});

test('admin-console / 管理员登录和会话 / 最长 12 小时', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  const s = await mgr.adminSession();

  // 每 10 分钟请求一次，到 11 小时 50 分（第 71 次）都可用
  for (let i = 1; i <= 71; i++) {
    clock.advance(10 * MINUTE);
    expect((await s.get('/admin/api/me')).status, `登录后第 ${i * 10} 分钟`).toBe(200);
  }
  // 再过 11 分钟：12 小时零 1 分钟，空闲只有 11 分钟，但满了 12 小时
  clock.advance(11 * MINUTE);
  expectUnauthorized(await s.get('/admin/api/vms'), '12 小时零 1 分钟 GET vms');
  expectUnauthorized(await s.get('/admin/api/me'), '12 小时零 1 分钟 GET me');

  // 重新登录能用
  const again = await mgr.adminSession();
  expect((await again.get('/admin/api/me')).status).toBe(200);
});

test('admin-console / 管理员登录和会话 / 输错 5 次', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  const { username, password } = mgr.admin;

  for (let i = 1; i <= 4; i++) {
    const res = await login(mgr, username, `deepsea-test-wrong-${i}`);
    expect(res.status, `第 ${i} 次`).toBe(401);
    expect(res.body?.error, `第 ${i} 次`).toBe('bad_credentials');
  }
  const fifth = await login(mgr, username, 'deepsea-test-wrong-5');
  expect(fifth.status).toBe(423);
  expect(fifth.body?.error).toBe('locked');
  expect(fifth.body?.message).toBe(ERROR_MESSAGES.locked);
  expect(fifth.body?.retryAfterSec).toBeGreaterThan(0);
  expect(fifth.body?.retryAfterSec).toBeLessThanOrEqual(15 * 60);

  // 锁定期间密码对也回 423，不发 cookie
  const sixth = await login(mgr, username, password);
  expect(sixth.status).toBe(423);
  expect(sixth.body?.error).toBe('locked');
  expect(sixth.headers['set-cookie']).toBeUndefined();

  // 用户名按不分大小写的比较键计数
  expect((await login(mgr, username.toUpperCase(), password)).status).toBe(423);

  // 14 分钟后仍锁着
  clock.advance(14 * MINUTE);
  expect((await login(mgr, username, password)).status).toBe(423);

  // 满 15 分钟后解锁，正确的密码能登录
  clock.advance(1 * MINUTE + 1000);
  const ok = await login(mgr, username, password);
  expect(ok.status).toBe(200);
  expect(ok.body?.admin?.username).toBe(username);
});

test('admin-console / 管理员登录和会话 / 输错 5 次（用户名不存在也计数）', async () => {
  mgr = await startTestManager();
  const ghost = 'deepsea-test-nobody';
  for (let i = 1; i <= 4; i++) {
    const res = await login(mgr, ghost, `deepsea-test-wrong-${i}`);
    expect(res.status, `第 ${i} 次`).toBe(401);
    // 用户名不存在和密码不对回的一样
    expect(res.body?.error, `第 ${i} 次`).toBe('bad_credentials');
  }
  const fifth = await login(mgr, ghost, 'deepsea-test-wrong-5');
  expect(fifth.status).toBe(423);
  expect(fifth.body?.error).toBe('locked');

  // 别的用户名不受影响
  expect((await login(mgr, mgr.admin.username, mgr.admin.password)).status).toBe(200);
});

test('admin-console / 管理员登录和会话 / 输错 5 次（中间成功一次就清零）', async () => {
  mgr = await startTestManager();
  const { username, password } = mgr.admin;
  for (let i = 1; i <= 4; i++) expect((await login(mgr, username, `deepsea-test-wrong-${i}`)).status).toBe(401);
  expect((await login(mgr, username, password)).status).toBe(200);
  // 清零后再错 4 次都还是 401
  for (let i = 1; i <= 4; i++) expect((await login(mgr, username, `deepsea-test-wrong-${i}`)).status, `清零后第 ${i} 次`).toBe(401);
});

test('admin-console / 管理员登录和会话 / 退出', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const other = await mgr.adminSession();
  expect((await s.get('/admin/api/me')).status).toBe(200);

  const out = await s.post('/admin/api/logout');
  expect(out.status).toBe(204);
  // 退出时清掉浏览器里的 cookie
  const setCookie = [out.headers['set-cookie'] ?? []].flat();
  expect(setCookie.some((c) => c.startsWith('deepsea_admin=') && /max-age=0|expires=/i.test(c))).toBe(true);

  expectUnauthorized(await mgr.adminRequest('GET', '/admin/api/vms', { cookie: s.cookie }), '退出后 GET vms');
  expectUnauthorized(await s.get('/admin/api/me'), '退出后 GET me');

  // 只作废这一个会话
  expect((await other.get('/admin/api/me')).status).toBe(200);
});

test('admin-console / 管理员登录和会话 / 退出（没登录时退出回 401）', async () => {
  mgr = await startTestManager();
  expectUnauthorized(await mgr.adminRequest('POST', '/admin/api/logout'), '没登录 POST logout');
});
