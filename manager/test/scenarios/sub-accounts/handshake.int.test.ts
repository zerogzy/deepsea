// 场景测试：sub-accounts 里要 WSS 握手和使用端连接的部分
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「连接票据」的"票据只能用一次""票据过期""管理端重启后旧票据作废"，
// 「子账号改密码」的"改密码成功""旧密码不对"里连接的部分，「管理员停用、启用、重置密码和删除子账号」的"停用""重新启用"
// "重置密码"里连接和握手的部分，「登录凭据不进日志」里握手和连接的部分；design.md 决策 4（票据 60 秒、用一次、只在内存里，
// 重启即作废）、决策 5（关闭码 4001、4003）、决策 6。
//
// HTTP 接口的部分（返回码、凭据作废、登录结果）已经在 ticket-api、password、admin-actions 里测过，这里不重复。
// "删除"要先销毁 VM，放第 9 组。
import { WS_CLOSE_CODES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { changePassword, login, logout, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { CloseInfo, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import {
  handshakeOutcome,
  isRequest,
  isResponse,
  mustConnectAgent,
  mustConnectClient,
  sendRpc,
  subWithVm,
  waitLogCount,
  within,
} from '../helpers.ts';
import { ep } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const NEW_PASSWORD = 'deepsea-test-pass-2';
const RESET_PASSWORD = 'deepsea-test-pass-3';
/** 等连接关闭的期限（本机回环上的关闭握手）。 */
const CLOSE_DEADLINE_MS = 1500;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

function closedWithin(c: TestConnection, what: string): Promise<CloseInfo> {
  return within(c.closed, CLOSE_DEADLINE_MS, what);
}

/** 使用端发一个请求，中转端（原始连接）回结果，确认使用端收到。 */
async function roundTrip(client: TestConnection, agent: TestConnection, id: string): Promise<void> {
  sendRpc(client, id, 'session.list', {});
  const req = await agent.next(isRequest);
  agent.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
  expect((await client.next(isResponse(id))).result).toEqual({ sessions: [] });
}

describe('sub-accounts / 连接票据', () => {
  test('sub-accounts / 连接票据 / 票据只能用一次', async () => {
    mgr = await startTestManager();
    await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const t = await mgr.loginTicket('alice', PASSWORD);

    const first = await mustConnectClient(mgr, t);
    await first.close();
    expect(handshakeOutcome(await mgr.connectClient(t))).toEqual({ ok: false, status: 401 });
  });

  test('sub-accounts / 连接票据 / 票据过期', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const refresh = await mgr.login('alice', PASSWORD);
    const t = await mgr.ticket(refresh);

    clock.advance(61_000);
    expect(handshakeOutcome(await mgr.connectClient(t))).toEqual({ ok: false, status: 401 });
  });

  test('sub-accounts / 连接票据 / 票据过期（对照：60 秒之内握手能连上）', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const t = await mgr.ticket(await mgr.login('alice', PASSWORD));

    clock.advance(59_000);
    const r = await mgr.connectClient(t);
    expect(r.ok).toBe(true);
  });

  test('sub-accounts / 连接票据 / 管理端重启后旧票据作废', async () => {
    mgr = await startTestManager();
    await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const refresh = await mgr.login('alice', PASSWORD);
    const old = await mgr.ticket(refresh);

    await mgr.restart();
    expect(handshakeOutcome(await mgr.connectClient(old))).toEqual({ ok: false, status: 401 });
    // 用记住登录的凭据重新换票据后可以连上
    const r = await mgr.connectClient(await mgr.ticket(refresh));
    expect(r.ok).toBe(true);
  });
});

describe('sub-accounts / 子账号改密码', () => {
  test('sub-accounts / 子账号改密码 / 改密码成功（连接的部分：两台的连接都以 4003 关闭，第一台用新凭据能重新连上）', async () => {
    mgr = await startTestManager();
    const a = await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(mgr, a.agentToken);
    // 两台电脑：各登录一次、各连一条
    const pc1 = await mgr.login('alice', PASSWORD);
    const pc2 = await mgr.login('alice', PASSWORD);
    const c1 = await mustConnectClient(mgr, await mgr.ticket(pc1));
    const c2 = await mustConnectClient(mgr, await mgr.ticket(pc2));

    const r = await changePassword(ep(mgr), pc1, { oldPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await closedWithin(c1, 'pc1 closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);
    expect((await closedWithin(c2, 'pc2 closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);

    // 第一台用新凭据换票据、重新连上
    const again = await mustConnectClient(mgr, await mgr.ticket(r.refreshToken));
    await roundTrip(again, A, 'after-change');
  });

  test('sub-accounts / 子账号改密码 / 改密码成功（改密码前换到、还没用的票据作废）', async () => {
    mgr = await startTestManager();
    await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const refresh = await mgr.login('alice', PASSWORD);
    const unused = await mgr.ticket(refresh);

    const r = await changePassword(ep(mgr), refresh, { oldPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(r.ok).toBe(true);
    expect(handshakeOutcome(await mgr.connectClient(unused))).toEqual({ ok: false, status: 401 });
  });

  test('sub-accounts / 子账号改密码 / 旧密码不对（已有的连接不受影响）', async () => {
    mgr = await startTestManager();
    const a = await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(mgr, a.agentToken);
    const refresh = await mgr.login('alice', PASSWORD);
    const c = await mustConnectClient(mgr, await mgr.ticket(refresh));

    const r = await changePassword(ep(mgr), refresh, { oldPassword: 'deepsea-test-wrong-1', newPassword: NEW_PASSWORD });
    expect(r).toMatchObject({ ok: false, status: 403, error: 'bad_credentials' });
    await c.expectNoFrame(() => false, 300);
    expect(c.isOpen).toBe(true);
    await roundTrip(c, A, 'still-ok');
  });
});

describe('sub-accounts / 管理员停用、启用、重置密码和删除子账号', () => {
  test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 停用（连接和 VM 的部分）', async () => {
    mgr = await startTestManager();
    const a = await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    await mustConnectAgent(mgr, a.agentToken);
    const refresh = await mgr.login('alice', PASSWORD);
    const c = await mustConnectClient(mgr, await mgr.ticket(refresh));
    const s = await mgr.adminSession();

    expect((await s.post(`/admin/api/sub-accounts/${a.subId}/disable`)).status).toBe(204);
    expect((await closedWithin(c, 'alice closed')).code).toBe(WS_CLOSE_CODES.accountDisabled);
    // VM 的状态仍为已分配
    const vm = await s.get(`/admin/api/vms/${a.vmId}`);
    expect(vm.status).toBe(200);
    expect(vm.body.state).toBe('assigned');
    expect(vm.body.subAccountId).toBe(a.subId);
  });

  test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 停用（停用前换到、还没用的票据作废）', async () => {
    mgr = await startTestManager();
    const a = await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const unused = await mgr.loginTicket('alice', PASSWORD);
    const s = await mgr.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${a.subId}/disable`)).status).toBe(204);
    // 重新启用之后这张票据也不能用（停用时已经删掉）
    expect((await s.post(`/admin/api/sub-accounts/${a.subId}/enable`)).status).toBe(204);
    expect(handshakeOutcome(await mgr.connectClient(unused))).toEqual({ ok: false, status: 401 });
  });

  test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 重新启用', async () => {
    mgr = await startTestManager();
    const a = await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(mgr, a.agentToken);
    const s = await mgr.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${a.subId}/disable`)).status).toBe(204);
    expect((await s.post(`/admin/api/sub-accounts/${a.subId}/enable`)).status).toBe(204);

    // 原密码能登录，换到的票据里 vm 仍是原来那台，连上后请求到那台的中转端
    const r = await login(ep(mgr), { username: 'alice', password: PASSWORD });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const t = await ticket(ep(mgr), r.refreshToken);
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(t.vm).toEqual({ name: 'vm-a' });
    const c = await mustConnectClient(mgr, t.ticket);
    await roundTrip(c, A, 'after-enable');
  });

  test('sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 重置密码（连接的部分）', async () => {
    mgr = await startTestManager();
    const a = await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(mgr, a.agentToken);
    const refresh = await mgr.login('alice', PASSWORD);
    const c = await mustConnectClient(mgr, await mgr.ticket(refresh));
    const unused = await mgr.ticket(refresh);
    const s = await mgr.adminSession();

    expect((await s.post(`/admin/api/sub-accounts/${a.subId}/reset-password`, { password: RESET_PASSWORD })).status).toBe(204);
    expect((await closedWithin(c, 'alice closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);
    // 重置前换到、还没用的票据作废
    expect(handshakeOutcome(await mgr.connectClient(unused))).toEqual({ ok: false, status: 401 });
    // 新密码登录后换票据、连接，都不要求再改密码
    const again = await mustConnectClient(mgr, await mgr.loginTicket('alice', RESET_PASSWORD));
    await roundTrip(again, A, 'after-reset');
  });
});

describe('sub-accounts / 登录凭据不进日志', () => {
  test('sub-accounts / 登录凭据不进日志 / 走一遍登录流程后的日志（含连接、断开）', async () => {
    mgr = await startTestManager();
    const a = await subWithVm(mgr, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(mgr, a.agentToken);
    const mark = mgr.logLines.length;

    // 登录、换票据、连接
    const refresh = await mgr.login('alice', PASSWORD);
    const t = await mgr.ticket(refresh);
    const c = await mustConnectClient(mgr, t);
    await roundTrip(c, A, 'r1');
    // 改密码：连接被断开
    const changed = await changePassword(ep(mgr), refresh, { oldPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    await closedWithin(c, 'alice closed');
    // 用新凭据再连一次、主动断开
    const t2 = await mgr.ticket(changed.refreshToken);
    const c2 = await mustConnectClient(mgr, t2);
    const before = mgr.logs().filter((e) => e.event === 'client_disconnected').length;
    await c2.close();
    await waitLogCount(mgr, 'client_disconnected', before + 1);
    // 用过的票据再握手失败
    expect(handshakeOutcome(await mgr.connectClient(t2))).toEqual({ ok: false, status: 401 });
    // 退出
    expect((await logout(ep(mgr), changed.refreshToken)).ok).toBe(true);

    const written = mgr.logLines.slice(mark).join('\n');
    // 前提：这期间确实写了连接相关的日志
    expect(written).toContain('client_connected');
    expect(written).toContain('auth_failed');
    for (const needle of [PASSWORD, NEW_PASSWORD, 'deepsea_rt_', 'deepsea_tk_']) expect(written, needle).not.toContain(needle);
    for (const secret of [refresh, changed.refreshToken, t, t2]) expect(written).not.toContain(secret.slice('deepsea_rt_'.length));
  });
});
