// 场景测试：admin-console / 管理员账号
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「管理员账号」，design.md 决策 4、7，api-admins.ts 文件头的接口约定，
// tasks.md 5.1 的安全项（被删的管理员的会话回 401；改密码时旧密码不对也计数）。
//
// "能做 admin 能做的所有操作"：用 ops 的会话做这一组已有的操作（列管理员、加管理员、删管理员、改设置、下载 CA、改自己的密码），
// 都成功。后面的组加了子账号、VM 等接口后，各自的场景用的是 admin，权限相同不再逐个对 ops 测。
//
// 409 last_admin 在 HTTP 层走不到：只剩一个管理员时，能登录的只有他自己，删他回的是 cannot_delete_self；被删的管理员的
// 会话又已作废。所以 last_admin 只能在单元层（直接调处理函数）测，这里只测 cannot_delete_self 和 404。
import { afterEach, expect, test } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';

const OPS = { username: 'ops', password: 'deepsea-test-ops-pass' };

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

function login(m: TestManager, username: string, password: string): Promise<AdminHttpResponse> {
  return m.adminRequest('POST', '/admin/api/login', { body: { username, password } });
}

async function myId(s: AdminClient): Promise<number> {
  const me = await s.get('/admin/api/me');
  expect(me.status).toBe(200);
  return me.body.id as number;
}

function usernames(res: AdminHttpResponse): string[] {
  return (res.body.admins as Array<{ username: string }>).map((a) => a.username).sort();
}

test('admin-console / 管理员账号 / 加管理员', async () => {
  mgr = await startTestManager();
  const admin = await mgr.adminSession();

  const created = await admin.post('/admin/api/admins', OPS);
  expect(created.status).toBe(201);
  expect(created.body).toEqual({ id: expect.any(Number), username: 'ops' });
  // 密码不进响应
  expect(created.text).not.toContain(OPS.password);

  // ops 能登录后台
  const ops = await mgr.adminSession(OPS);
  const me = await ops.get('/admin/api/me');
  expect(me.status).toBe(200);
  expect(me.body).toEqual({ id: created.body.id, username: 'ops' });

  // 能做 admin 能做的所有操作
  const list = await ops.get('/admin/api/admins');
  expect(list.status).toBe(200);
  expect(usernames(list)).toEqual([mgr.admin.username, 'ops'].sort());
  for (const a of list.body.admins as Array<Record<string, unknown>>) {
    expect(Object.keys(a).sort()).toEqual(['createdAt', 'id', 'username']);
    expect(Number.isNaN(Date.parse(String(a.createdAt)))).toBe(false);
  }

  const ops2 = await ops.post('/admin/api/admins', { username: 'deepsea-test-ops2', password: 'deepsea-test-ops2-pass' });
  expect(ops2.status).toBe(201);
  expect((await ops.delete(`/admin/api/admins/${ops2.body.id}`)).status).toBe(204);

  const settings = await ops.put('/admin/api/settings', { 'audit.retentionDays': 30 });
  expect(settings.status).toBe(200);
  expect(settings.body.settings['audit.retentionDays']).toBe(30);
  expect((await ops.get('/admin/api/settings')).body.settings['audit.retentionDays']).toBe(30);

  const ca = await ops.get('/admin/api/ca.crt');
  expect(ca.status).toBe(200);
  expect(ca.text).toContain('-----BEGIN CERTIFICATE-----');

  expect((await ops.post('/admin/api/password', { oldPassword: OPS.password, newPassword: 'deepsea-test-ops-new' })).status).toBe(204);
  expect((await login(mgr, 'ops', 'deepsea-test-ops-new')).status).toBe(200);

  // ops 也能删 admin（权限相同）
  const adminId = await myId(admin);
  expect((await ops.delete(`/admin/api/admins/${adminId}`)).status).toBe(204);
  expect(usernames(await ops.get('/admin/api/admins'))).toEqual(['ops']);
});

test('admin-console / 管理员账号 / 加管理员（用户名不分大小写不能重复，和子账号同名不算冲突）', async () => {
  mgr = await startTestManager();
  const admin = await mgr.adminSession();
  expect((await admin.post('/admin/api/admins', OPS)).status).toBe(201);

  const dup = await admin.post('/admin/api/admins', { username: 'OPS', password: 'deepsea-test-other-pass' });
  expect(dup.status).toBe(409);
  expect(dup.body.error).toBe('username_taken');
  expect(dup.body.message).toBe(ERROR_MESSAGES.username_taken);
  expect(dup.text).not.toContain('deepsea-test-other-pass');

  // 和已有子账号同名：管理员和子账号的用户名互不冲突
  mgr.store.subAccounts.insert({ username: 'deepsea-test-shared', passwordHash: 'x', disabled: false, createdAt: 0 });
  expect((await admin.post('/admin/api/admins', { username: 'deepsea-test-shared', password: 'deepsea-test-shared-pass' })).status).toBe(201);
  expect((await login(mgr, 'deepsea-test-shared', 'deepsea-test-shared-pass')).status).toBe(200);
});

test('admin-console / 管理员账号 / 加管理员（用户名和密码不合规回 400，不建账号）', async () => {
  mgr = await startTestManager();
  const admin = await mgr.adminSession();
  const before = usernames(await admin.get('/admin/api/admins'));

  const badPassword = await admin.post('/admin/api/admins', { username: 'deepsea-test-ops', password: 'deepsea' });
  expect(badPassword.status).toBe(400);
  expect(badPassword.body.error).toBe('weak_password');
  // 错误响应不回显收到的值
  expect(badPassword.text).not.toContain('deepsea');

  for (const username of ['ab', 'a'.repeat(33), 'deepsea test', 'deepsea/test']) {
    const res = await admin.post('/admin/api/admins', { username, password: 'deepsea-test-ops-pass' });
    expect(res.status, username).toBe(400);
    expect(res.body.error, username).toBe('bad_username');
  }
  expect(usernames(await admin.get('/admin/api/admins'))).toEqual(before);
});

test('admin-console / 管理员账号 / 删除自己', async () => {
  mgr = await startTestManager();
  const admin = await mgr.adminSession();
  const id = await myId(admin);

  const res = await admin.delete(`/admin/api/admins/${id}`);
  expect(res.status).toBe(409);
  expect(res.body.error).toBe('cannot_delete_self');
  expect(res.body.message).toBe(ERROR_MESSAGES.cannot_delete_self);
  expect(mgr.store.admins.get(id)?.username).toBe(mgr.admin.username);
  // 账号和会话都还能用
  expect((await admin.get('/admin/api/me')).status).toBe(200);
});

test('admin-console / 管理员账号 / 删除自己（有别的管理员时也不能删自己；删别人后他的会话作废；没有的 ID 回 404）', async () => {
  mgr = await startTestManager();
  const admin = await mgr.adminSession();
  const adminId = await myId(admin);
  expect((await admin.post('/admin/api/admins', OPS)).status).toBe(201);
  const ops = await mgr.adminSession(OPS);
  const opsId = await myId(ops);

  // 有两个管理员时删自己也回 cannot_delete_self
  const self = await ops.delete(`/admin/api/admins/${opsId}`);
  expect(self.status).toBe(409);
  expect(self.body.error).toBe('cannot_delete_self');

  // ops 删 admin：成功，admin 的会话随即作废，也不能再登录
  expect((await ops.delete(`/admin/api/admins/${adminId}`)).status).toBe(204);
  expect(mgr.store.admins.get(adminId)).toBeUndefined();
  const stale = await admin.get('/admin/api/me');
  expect(stale.status).toBe(401);
  expect(stale.body.error).toBe('unauthorized');
  expect((await login(mgr, mgr.admin.username, mgr.admin.password)).status).toBe(401);

  // 只剩 ops 一个：删自己仍是 cannot_delete_self，账号还在
  const last = await ops.delete(`/admin/api/admins/${opsId}`);
  expect(last.status).toBe(409);
  expect(last.body.error).toBe('cannot_delete_self');
  expect(mgr.store.admins.count()).toBe(1);

  // 没有这个 ID
  const missing = await ops.delete('/admin/api/admins/999999');
  expect(missing.status).toBe(404);
  expect(missing.body.error).toBe('not_found');
  // 删过的 ID 再删也是 404
  expect((await ops.delete(`/admin/api/admins/${adminId}`)).status).toBe(404);
});

test('admin-console / 管理员账号 / 改自己的密码', async () => {
  mgr = await startTestManager();
  const first = await mgr.adminSession();
  const second = await mgr.adminSession();
  const newPassword = 'deepsea-test-admin-new';

  const res = await first.post('/admin/api/password', { oldPassword: mgr.admin.password, newPassword });
  expect(res.status).toBe(204);

  // 第一个浏览器照常可用；第二个的下一个请求 401
  expect((await first.get('/admin/api/me')).status).toBe(200);
  const stale = await second.get('/admin/api/me');
  expect(stale.status).toBe(401);
  expect(stale.body.error).toBe('unauthorized');

  // 旧密码不能再登录，新密码能
  expect((await login(mgr, mgr.admin.username, mgr.admin.password)).status).toBe(401);
  expect((await login(mgr, mgr.admin.username, newPassword)).status).toBe(200);
});

test('admin-console / 管理员账号 / 改自己的密码（旧密码不对：401，不改密码，其他会话不作废）', async () => {
  mgr = await startTestManager();
  const first = await mgr.adminSession();
  const second = await mgr.adminSession();

  const res = await first.post('/admin/api/password', { oldPassword: 'deepsea-test-wrong-old', newPassword: 'deepsea-test-admin-new' });
  expect(res.status).toBe(401);
  expect(res.body.error).toBe('bad_credentials');
  expect(res.text).not.toContain('deepsea-test-wrong-old');
  expect(res.text).not.toContain('deepsea-test-admin-new');

  expect((await second.get('/admin/api/me')).status).toBe(200);
  expect((await login(mgr, mgr.admin.username, 'deepsea-test-admin-new')).status).toBe(401);
  expect((await login(mgr, mgr.admin.username, mgr.admin.password)).status).toBe(200);
});

test('admin-console / 管理员账号 / 改自己的密码（新密码不合规回 400）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const res = await s.post('/admin/api/password', { oldPassword: mgr.admin.password, newPassword: 'deepsea' });
  expect(res.status).toBe(400);
  expect(res.body.error).toBe('weak_password');
  expect((await login(mgr, mgr.admin.username, mgr.admin.password)).status).toBe(200);
});

test('admin-console / 管理员账号 / 改自己的密码（旧密码不对计入锁定）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  for (let i = 1; i <= 4; i++) {
    const res = await s.post('/admin/api/password', { oldPassword: `deepsea-test-wrong-${i}`, newPassword: 'deepsea-test-admin-new' });
    expect(res.status, `第 ${i} 次`).toBe(401);
  }
  const fifth = await s.post('/admin/api/password', { oldPassword: 'deepsea-test-wrong-5', newPassword: 'deepsea-test-admin-new' });
  expect(fifth.status).toBe(423);
  expect(fifth.body.error).toBe('locked');

  // 锁定和登录共用：这时用正确的密码登录也回 423，旧密码对的改密码也回 423
  expect((await login(mgr, mgr.admin.username, mgr.admin.password)).status).toBe(423);
  expect((await s.post('/admin/api/password', { oldPassword: mgr.admin.password, newPassword: 'deepsea-test-admin-new' })).status).toBe(423);
});
