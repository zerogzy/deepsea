// 场景测试：sub-accounts / 管理员停用、启用、重置密码和删除子账号（不需要连接的部分）
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「管理员停用、启用、重置密码和删除子账号」，design.md 决策 4、7，
// api-sub-accounts.ts 文件头（disable / enable / reset-password → 204，没有这个 ID 404 not_found，重置密码 400 weak_password），
// sub-accounts.ts 文件头（停用作废全部凭据，所以停用后换票据是 revoked；重置密码作废全部凭据，不要求子账号再改），
// tasks.md 6.1 的安全项（停用的子账号密码对也不签发凭据；停用、重置密码后已有的凭据 revoked）。
//
// 后面的组：
// - "停用"里连接以 4001 关闭、"重置密码"里连接以 4003 关闭，要连接，放第 8 组；"停用"里"VM 的状态仍为已分配"、
//   "重新启用"里"vm 仍是原来那台 VM"要分配 VM，放第 7、8 组。这里重新启用后只断言还没有 VM 时 vm 为 null。
// - "删除"要先销毁 VM，放第 9 组。
import { afterEach, expect, test } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { ep } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const RESET_PASSWORD = 'deepsea-test-pass-3';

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

async function setup(): Promise<{ m: TestManager; s: AdminClient; id: number }> {
  const m = await startTestManager();
  mgr = m;
  const id = await m.createSubAccount('alice', PASSWORD);
  const s = await m.adminSession();
  return { m, s, id };
}

test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 停用（不含连接和 VM 的部分）', async () => {
  const { m, s, id } = await setup();
  const first = await aliceToken(m);
  const second = await aliceToken(m);

  const res = await s.post(`/admin/api/sub-accounts/${id}/disable`);
  expect(res.status).toBe(204);

  // 全部凭据换票据回 revoked
  expect(await ticket(ep(m), first)).toEqual({ ok: false, status: 401, error: 'revoked' });
  expect(await ticket(ep(m), second)).toEqual({ ok: false, status: 401, error: 'revoked' });
  // 正确的密码登录 403 disabled
  expect(await login(ep(m), { username: 'alice', password: PASSWORD })).toEqual({ ok: false, status: 403, error: 'disabled' });

  // 已停用的再停用也是 204
  expect((await s.post(`/admin/api/sub-accounts/${id}/disable`)).status).toBe(204);
});

test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 重新启用（还没有 VM 时 vm 为 null）', async () => {
  const { m, s, id } = await setup();
  const old = await aliceToken(m);
  expect((await s.post(`/admin/api/sub-accounts/${id}/disable`)).status).toBe(204);
  expect((await s.post(`/admin/api/sub-accounts/${id}/enable`)).status).toBe(204);

  // 原密码能登录，换到的票据里 vm 为 null
  const token = await aliceToken(m);
  const t = await ticket(ep(m), token);
  expect(t.ok).toBe(true);
  if (t.ok) expect(t.vm).toBeNull();
  // 停用时作废的凭据不会因为重新启用而恢复
  expect(await ticket(ep(m), old)).toEqual({ ok: false, status: 401, error: 'revoked' });
  // 列表里不再是停用
  const list = await s.get('/admin/api/sub-accounts');
  expect(list.body.subAccounts[0]).toMatchObject({ id, username: 'alice', disabled: false });
});

test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 重置密码（不含连接的部分）', async () => {
  const { m, s, id } = await setup();
  const old = await aliceToken(m);

  const res = await s.post(`/admin/api/sub-accounts/${id}/reset-password`, { password: RESET_PASSWORD });
  expect(res.status).toBe(204);
  expect(res.text).not.toContain(RESET_PASSWORD);

  // 原有凭据作废
  expect(await ticket(ep(m), old)).toEqual({ ok: false, status: 401, error: 'revoked' });
  // 旧密码 401，新密码 200
  expect(await loginStatus(m, PASSWORD)).toBe(401);
  const token = await aliceToken(m, RESET_PASSWORD);
  // 之后换票据不要求再改密码
  const t = await ticket(ep(m), token);
  expect(t.ok).toBe(true);
});

test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 重置密码（新密码太短回 400 weak_password）', async () => {
  const { m, s, id } = await setup();
  const old = await aliceToken(m);
  const short = 'deepsea'; // 7 个字符

  const res = await s.post(`/admin/api/sub-accounts/${id}/reset-password`, { password: short });
  expect(res.status).toBe(400);
  expect(res.body).toEqual({ error: 'weak_password', message: ERROR_MESSAGES.weak_password });
  expect(res.text).not.toContain(short);

  // 密码和凭据都不变
  expect((await ticket(ep(m), old)).ok).toBe(true);
  expect(await loginStatus(m, short)).toBe(401);
  expect(await loginStatus(m, PASSWORD)).toBe(200);
});

test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 停用（不存在的 ID 回 404）', async () => {
  const { s, id } = await setup();
  const missing = id + 1000;
  const calls: Array<[string, unknown]> = [
    [`/admin/api/sub-accounts/${missing}/disable`, undefined],
    [`/admin/api/sub-accounts/${missing}/enable`, undefined],
    [`/admin/api/sub-accounts/${missing}/reset-password`, { password: RESET_PASSWORD }],
  ];
  for (const [p, body] of calls) {
    const res = await s.post(p, body);
    expect(res.status, p).toBe(404);
    expect(res.body, p).toEqual({ error: 'not_found', message: ERROR_MESSAGES.not_found });
  }
  // alice 不受影响
  const list = await s.get('/admin/api/sub-accounts');
  expect(list.body.subAccounts).toEqual([expect.objectContaining({ id, username: 'alice', disabled: false })]);
});
