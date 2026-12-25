// 场景测试：product-naming / 旧名字的凭据和环境变量不再有效（后台的 cookie 和请求头）
// 依据：openspec/changes/rename-to-deepsea/specs/product-naming/spec.md「旧名字的凭据和环境变量不再有效」，
// design.md 决策 10（后台：cookie 名 deepsea_admin，请求头 x-deepsea-admin）。
import { afterEach, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { hashToken } from '../../../src/tokens.ts';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

/** 响应里的 Set-Cookie 头（统一成数组）。 */
function setCookies(res: AdminHttpResponse): string[] {
  const v = res.headers['set-cookie'];
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

test('product-naming / 旧名字的凭据和环境变量不再有效 / 旧名字的后台 cookie', async () => {
  mgr = await startTestManager();
  const login = await mgr.adminRequest('POST', '/admin/api/login', { body: mgr.admin });
  expect(login.status).toBe(200);
  // 会话凭据从登录响应的 deepsea_admin cookie 里取
  const issued = setCookies(login).find((c) => c.startsWith('deepsea_admin='));
  expect(issued, '登录响应里有 deepsea_admin cookie').toBeDefined();
  const value = issued!.slice('deepsea_admin='.length).split(';')[0]!;
  expect(value.length).toBeGreaterThan(0);
  // 前提：会话凭据是新前缀加 43 个字符，换成旧前缀后只差前缀
  expect(value).toMatch(/^deepsea_as_[A-Za-z0-9_-]{43}$/);
  const oldPrefixed = 'moor_as_' + value.slice('deepsea_as_'.length);

  for (const p of ['/admin/api/me', '/admin/api/vms']) {
    // 对照：不带 cookie 的回应
    const none = await mgr.adminRequest('GET', p);
    expect(none.status, `${p} 不带 cookie`).toBe(401);

    const old = await mgr.adminRequest('GET', p, { cookie: `moor_admin=${value}` });
    expect(old.status, `${p} 旧名字的 cookie`).toBe(401);
    expect(old.body, `${p} 旧名字的 cookie`).toEqual(none.body);

    // 旧前缀的会话凭据（真会话的主体）放在新名字的 cookie 里
    const oldValue = await mgr.adminRequest('GET', p, { cookie: `deepsea_admin=${oldPrefixed}` });
    expect(oldValue.status, `${p} 旧前缀的会话凭据`).toBe(401);
    expect(oldValue.body, `${p} 旧前缀的会话凭据`).toEqual(none.body);
  }

  // 数据库里登记过的旧前缀会话（改名前建的数据目录）：照真会话那一行登记旧前缀、新前缀各一个，
  // 新前缀的能用（正对照，证明被拒是因为前缀），旧前缀的和不带 cookie 时相同
  const row = mgr.store.adminSessions.get(hashToken(value));
  expect(row).toBeDefined();
  const OTHER_BODY = 'Sb6Yc1-Td4Ue_7Vf0Wg3Xh8Yi2Zj5Ak9Bl-Cm_Dn4Eo';
  expect(OTHER_BODY).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const registeredOld = 'moor_as_' + OTHER_BODY;
  const registeredNew = 'deepsea_as_' + OTHER_BODY;
  mgr.store.adminSessions.insert({ ...row!, tokenHash: hashToken(registeredOld) });
  mgr.store.adminSessions.insert({ ...row!, tokenHash: hashToken(registeredNew) });
  expect((await mgr.adminRequest('GET', '/admin/api/me', { cookie: `deepsea_admin=${registeredNew}` })).status).toBe(200);
  const noneMe = await mgr.adminRequest('GET', '/admin/api/me');
  const registered = await mgr.adminRequest('GET', '/admin/api/me', { cookie: `deepsea_admin=${registeredOld}` });
  expect(registered.status, '登记过的旧前缀会话').toBe(401);
  expect(registered.body, '登记过的旧前缀会话').toEqual(noneMe.body);

  // 对照：同一个凭据放在 deepsea_admin 里能用
  expect((await mgr.adminRequest('GET', '/admin/api/me', { cookie: `deepsea_admin=${value}` })).status).toBe(200);
});

test('product-naming / 旧名字的凭据和环境变量不再有效 / 旧名字的后台请求头', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const before = mgr.store.admins.list().map((a) => a.username);
  const body = { username: 'deepsea-test-ops', password: 'deepsea-test-ops-pass' };

  // Origin 用默认的（正确的后台地址），只带旧名字的请求头
  const res = await s.request('POST', '/admin/api/admins', { adminHeader: false, headers: { 'X-Moor-Admin': '1' }, body });
  expect(res.status).toBe(403);
  expect(res.body?.error).toBe('missing_header');
  // 没有执行：管理员列表不变
  expect(mgr.store.admins.list().map((a) => a.username)).toEqual(before);

  // 对照：同一个请求带新名字的请求头能执行
  const ok = await s.request('POST', '/admin/api/admins', { adminHeader: false, headers: { 'X-DeepSea-Admin': '1' }, body });
  expect(ok.status).toBe(201);
  expect(mgr.store.admins.list().map((a) => a.username)).toEqual([...before, body.username]);
});
