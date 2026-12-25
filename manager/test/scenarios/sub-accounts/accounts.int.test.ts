// 场景测试：sub-accounts / 子账号的用户名和密码
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「子账号的用户名和密码」，design.md 决策 4（用户名 3 到 32 个字符、
// `^[A-Za-z0-9_.-]+$`、不分大小写唯一；密码 8 到 128 个码点；只存 scrypt 哈希），api-sub-accounts.ts 文件头的接口约定，
// tasks.md 6.1 的安全项（数据目录下任何文件，含 WAL，都没有密码原文；密码不进错误响应）。
//
// 建子账号都经后台的 POST /admin/api/sub-accounts；"没有新建子账号"用 GET /admin/api/sub-accounts 的列表判断。
// 登录用 client-core 的 account-api。
import { afterEach, expect, test } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { login } from '../../../../packages/client-core/src/account-api.ts';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { adminCreate, ep, expectNotInDataDir, listUsernames, MINUTE } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

test('sub-accounts / 子账号的用户名和密码 / 建子账号', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();

  const res = await s.post('/admin/api/sub-accounts', { username: 'alice', password: PASSWORD });
  expect(res.status).toBe(201);
  expect(res.body).toEqual({ id: expect.any(Number), username: 'alice' });
  // 密码不进响应
  expect(res.text).not.toContain(PASSWORD);

  // alice 用这个密码能登录
  const r = await login(ep(mgr), { username: 'alice', password: PASSWORD });
  expect(r.ok).toBe(true);

  // 数据目录下任何文件（含 deepsea.db-wal）里都找不到密码
  expectNotInDataDir(mgr, PASSWORD, '子账号密码');
});

test('sub-accounts / 子账号的用户名和密码 / 用户名只差大小写', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  await adminCreate(s, 'alice', PASSWORD);

  const res = await s.post('/admin/api/sub-accounts', { username: 'Alice', password: 'deepsea-test-pass-other' });
  expect(res.status).toBe(409);
  expect(res.body).toEqual({ error: 'username_taken', message: ERROR_MESSAGES.username_taken });
  expect(await listUsernames(s)).toEqual(['alice']);

  // 原来的 alice 的密码没被换掉
  expect((await login(ep(mgr), { username: 'alice', password: PASSWORD })).ok).toBe(true);
});

test('sub-accounts / 子账号的用户名和密码 / 密码太短', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const short = 'deepsea'; // 7 个字符
  expect([...short].length).toBe(7);

  const res = await s.post('/admin/api/sub-accounts', { username: 'alice', password: short });
  expect(res.status).toBe(400);
  expect(res.body).toEqual({ error: 'weak_password', message: ERROR_MESSAGES.weak_password });
  // 错误响应不回显密码
  expect(res.text).not.toContain(short);
  expect(await listUsernames(s)).toEqual([]);
});

test('sub-accounts / 子账号的用户名和密码 / 用户名不合规', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  for (const username of ['a b', 'ab']) {
    const res = await s.post('/admin/api/sub-accounts', { username, password: PASSWORD });
    expect(res.status, username).toBe(400);
    expect(res.body, username).toEqual({ error: 'bad_username', message: ERROR_MESSAGES.bad_username });
    expect(res.text, username).not.toContain(PASSWORD);
  }
  expect(await listUsernames(s)).toEqual([]);
});

test('sub-accounts / 子账号的用户名和密码 / 用户名不合规（3、32 个字符能建，33 个字符不能）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const u3 = 'a_3';
  const u32 = 'u'.repeat(28) + '.-_9';
  const u33 = 'v'.repeat(33);
  expect([u3.length, u32.length, u33.length]).toEqual([3, 32, 33]);

  await adminCreate(s, u3, PASSWORD);
  await adminCreate(s, u32, PASSWORD);
  const res = await s.post('/admin/api/sub-accounts', { username: u33, password: PASSWORD });
  expect(res.status).toBe(400);
  expect(res.body?.error).toBe('bad_username');
  expect(await listUsernames(s)).toEqual([u3, u32]);
});

test('sub-accounts / 子账号的用户名和密码 / 建子账号（和管理员同名也能建）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  expect(mgr.admin.username).toBe('admin');

  const res = await s.post('/admin/api/sub-accounts', { username: 'admin', password: PASSWORD });
  expect(res.status).toBe(201);
  expect(res.body).toEqual({ id: expect.any(Number), username: 'admin' });
  expect(await listUsernames(s)).toEqual(['admin']);
  // 子账号 admin 用自己的密码登录使用端
  expect((await login(ep(mgr), { username: 'admin', password: PASSWORD })).ok).toBe(true);
  // 管理员 admin 照样用自己的密码登录后台
  expect((await mgr.adminRequest('POST', '/admin/api/login', { body: mgr.admin })).status).toBe(200);
});

test('sub-accounts / 子账号的用户名和密码 / 建子账号（列表的形状）', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  const s = await mgr.adminSession();

  const empty = await s.get('/admin/api/sub-accounts');
  expect(empty.status).toBe(200);
  expect(empty.body).toEqual({ subAccounts: [] });

  const aliceId = await adminCreate(s, 'alice', PASSWORD);
  const aliceAt = new Date(clock.now()).toISOString();
  clock.advance(MINUTE);
  const bobId = await adminCreate(s, 'Bob', 'deepsea-test-pass-bob');
  const bobAt = new Date(clock.now()).toISOString();

  const list = await s.get('/admin/api/sub-accounts');
  expect(list.status).toBe(200);
  expect(list.body).toEqual({
    subAccounts: [
      { id: aliceId, username: 'alice', disabled: false, createdAt: aliceAt, lastLoginAt: null, lastLoginIp: null, vm: null },
      // 用户名按建的时候的大小写显示
      { id: bobId, username: 'Bob', disabled: false, createdAt: bobAt, lastLoginAt: null, lastLoginIp: null, vm: null },
    ],
  });
  // 列表里没有密码或哈希
  expect(list.text).not.toContain(PASSWORD);
  expect(list.text).not.toContain('scrypt$');

  // 停用后 disabled 为 true
  expect((await s.post(`/admin/api/sub-accounts/${aliceId}/disable`)).status).toBe(204);
  const after = await s.get('/admin/api/sub-accounts');
  expect(after.body.subAccounts[0]).toEqual({ id: aliceId, username: 'alice', disabled: true, createdAt: aliceAt, lastLoginAt: null, lastLoginIp: null, vm: null });
});
