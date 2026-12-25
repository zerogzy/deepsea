// 场景测试：sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 删除
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「管理员停用、启用、重置密码和删除子账号」的"删除"；
// design.md 决策 7（删除子账号要带 confirmName = 用户名；顺序：作废全部登录、以 4001 断开 → 有 VM 就按决策 8 销毁，
// 失败回 502 destroy_failed、子账号保持停用、可以重试 → 删掉这一行）、决策 8（销毁的步骤）；
// api-sub-accounts.ts 文件头（DELETE sub-accounts/:id {confirmName} 的响应）；tasks.md 9.1 清单第 11 条。
//
// 中转端用原始连接（tm.connectAgent）模拟，测试自己读 agent.logout、自己回，能看到"先断开使用端、再销毁 VM"的顺序。
import { WS_CLOSE_CODES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, CloseInfo, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { createSubAccountAs, isRequest, isResponse, mustConnectAgent, mustConnectClient, sendRpc, subWithVmAs, within } from '../helpers.ts';
import { expectError, fakeOf, getVm } from '../vm-lifecycle/helpers.ts';
import { ep, listUsernames } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const NEW_PASSWORD = 'deepsea-test-pass-2';
/** 等连接关闭的期限（本机回环上的关闭握手）。 */
const CLOSE_DEADLINE_MS = 1500;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

const isLogout = (f: unknown): boolean => isRequest(f) && (f as any).method === 'agent.logout';

function del(s: AdminClient, id: number, confirmName: string): Promise<AdminHttpResponse> {
  return s.delete(`/admin/api/sub-accounts/${id}`, { confirmName });
}

function closedWithin(c: TestConnection, what: string): Promise<CloseInfo> {
  return within(c.closed, CLOSE_DEADLINE_MS, what);
}

async function subAccountRow(s: AdminClient, id: number): Promise<any> {
  const res = await s.get('/admin/api/sub-accounts');
  expect(res.status).toBe(200);
  return (res.body.subAccounts as any[]).find((a) => a.id === id);
}

/** alice 分到 vm-a，vm-a 的中转端（原始连接）在线，alice 连着。 */
async function aliceOnline(
  m: TestManager,
  s: AdminClient,
): Promise<{ subId: number; vmId: string; A: TestConnection; alice: TestConnection; refresh: string }> {
  const x = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
  const A = await mustConnectAgent(m, x.agentToken);
  const refresh = await m.login('alice', PASSWORD);
  const alice = await mustConnectClient(m, await m.ticket(refresh));
  return { subId: x.subId, vmId: x.vmId, A, alice, refresh };
}

/** 起测试管理端，登录一次后台（tm.createSubAccount 等每次都重新登录）。 */
async function setup(): Promise<{ m: TestManager; s: AdminClient }> {
  const m = await startTestManager();
  tm = m;
  return { m, s: await m.adminSession() };
}

describe('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 删除', () => {
  test('删除分到 vm-a 的 alice：她的连接以 4001 关闭（在销毁 VM 之前）；vm-a 按收回的流程销毁；之后用 alice 登录回 401 bad_credentials；能新建同名的 alice', async () => {
    const { m, s } = await setup();
    const fake = fakeOf(m);
    const { subId, vmId, A, alice, refresh } = await aliceOnline(m, s);

    const resP = del(s, subId, 'alice');
    // 收回流程里中转端收到 agent.logout 时，alice 的连接已经（或正在）以 4001 关闭，VM 还没销毁
    const logout = await A.next(isLogout);
    expect((await closedWithin(alice, 'alice closed')).code).toBe(WS_CLOSE_CODES.accountDisabled);
    expect(fake.count('destroy', vmId)).toBe(0);
    A.send({ ch: 'rpc', id: logout.id, result: {} });
    await closedWithin(A, 'agent closed');

    const res = await resP;
    expect(res.status, `error=${String(res.body?.error)}`).toBe(204);

    // VM 按收回的流程销毁
    expect(fake.count('destroy', vmId)).toBe(1);
    const v = await getVm(s, vmId);
    expect(v.state).toBe('destroyed');
    expect(v.destroying).toBe(false);

    // 子账号没了：登录和用户名不存在时一样，原来的凭据换不到票据
    expect(await login(ep(m), { username: 'alice', password: PASSWORD })).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
    expect((await ticket(ep(m), refresh)).ok).toBe(false);
    expect(await subAccountRow(s, subId)).toBeUndefined();
    expect(await listUsernames(s)).not.toContain('alice');

    // 能新建同名的 alice；新的 alice 没有 VM
    const again = await createSubAccountAs(s, 'alice', NEW_PASSWORD);
    expect(again).not.toBe(subId);
    const r = await login(ep(m), { username: 'alice', password: NEW_PASSWORD });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const t = await ticket(ep(m), r.refreshToken);
    expect(t.ok && t.vm).toBeNull();
    // 旧密码对新的 alice 不管用
    expect(await login(ep(m), { username: 'alice', password: PASSWORD })).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
  });

  test('没有 VM 的子账号：直接删除，204，销毁接口没有被调用', async () => {
    const { m, s } = await setup();
    const fake = fakeOf(m);
    const id = await createSubAccountAs(s, 'alice', PASSWORD);
    expect((await del(s, id, 'alice')).status).toBe(204);
    expect(fake.count('destroy')).toBe(0);
    expect(await login(ep(m), { username: 'alice', password: PASSWORD })).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
  });

  test('confirmName 不是它的用户名：400 confirm_mismatch，什么都没做（连接不断、VM 不销毁、仍能登录）', async () => {
    const { m, s } = await setup();
    const fake = fakeOf(m);
    const { subId, vmId, A, alice } = await aliceOnline(m, s);

    expectError(await del(s, subId, 'bob'), 400, 'confirm_mismatch', 'bob');
    expectError(await s.delete(`/admin/api/sub-accounts/${subId}`, {}), 400, 'confirm_mismatch', '缺失');

    // alice 的连接照常收发
    sendRpc(alice, 'r1', 'session.list', {});
    const req = await A.next(isRequest);
    expect(req.method).toBe('session.list');
    A.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await alice.next(isResponse('r1'))).result).toEqual({ sessions: [] });
    expect(alice.isOpen).toBe(true);
    expect(A.frames.some(isLogout)).toBe(false);

    expect(fake.count('destroy')).toBe(0);
    expect((await getVm(s, vmId)).state).toBe('assigned');
    expect(await subAccountRow(s, subId)).toMatchObject({ id: subId, username: 'alice', disabled: false });
    expect((await login(ep(m), { username: 'alice', password: PASSWORD })).ok).toBe(true);
  });

  test('VM 销毁失败：502 destroy_failed，子账号仍在且是停用状态（登录回 403 disabled）；重试删除成功', async () => {
    const { m, s } = await setup();
    const fake = fakeOf(m);
    const { subId, vmId, A, alice } = await aliceOnline(m, s);
    fake.failNext('destroy');

    const resP = del(s, subId, 'alice');
    const logout = await A.next(isLogout);
    A.send({ ch: 'rpc', id: logout.id, result: {} });
    expectError(await resP, 502, 'destroy_failed', '第一次');
    expect((await closedWithin(alice, 'alice closed')).code).toBe(WS_CLOSE_CODES.accountDisabled);

    expect(await subAccountRow(s, subId)).toMatchObject({ id: subId, username: 'alice', disabled: true });
    expect(await login(ep(m), { username: 'alice', password: PASSWORD })).toEqual({ ok: false, status: 403, error: 'disabled' });
    const v1 = await getVm(s, vmId);
    expect(v1.state).not.toBe('destroyed');
    expect(v1.destroying).toBe(true);
    // 用户名还被占着
    expectError(await s.post('/admin/api/sub-accounts', { username: 'alice', password: NEW_PASSWORD }), 409, 'username_taken');

    const second = await del(s, subId, 'alice');
    expect(second.status, `error=${String(second.body?.error)}`).toBe(204);
    expect(fake.count('destroy', vmId)).toBe(2);
    expect((await getVm(s, vmId)).state).toBe('destroyed');
    expect(await subAccountRow(s, subId)).toBeUndefined();
    expect(await login(ep(m), { username: 'alice', password: PASSWORD })).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
  });

  test('没有这个子账号：404 not_found', async () => {
    const { s } = await setup();
    expectError(await del(s, 999, 'alice'), 404, 'not_found');
  });
});
