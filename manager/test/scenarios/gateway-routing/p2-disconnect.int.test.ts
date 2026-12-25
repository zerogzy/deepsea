// 场景测试（数据库模式）：gateway-routing / 分配关系变化时断开
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「分配关系变化时断开」的"停用时""改密码时"，
// 以及 sub-accounts「管理员停用、启用、重置密码和删除子账号」的"重置密码"（连接以 4003 关闭）；
// design.md 决策 5（关闭码 4001、4002、4003；断开时清掉这条连接在路由表里的登记，已转出去的请求，响应回来时找不到连接，
// 直接丢弃）、决策 6（password 成功后以 4003 断开它的所有连接）。
//
// "收回时"要销毁 VM，放第 9 组。
import { WS_CLOSE_CODES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { changePassword } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { CloseInfo, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { execResult, isRequest, isResponse, mustConnectAgent, mustConnectClient, sendRpc, subWithVm, within } from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const NEW_PASSWORD = 'deepsea-test-pass-2';
const RESET_PASSWORD = 'deepsea-test-pass-3';
/** 等连接关闭的期限（本机回环上的关闭握手）。 */
const CLOSE_DEADLINE_MS = 1500;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

/** alice 分到 vm-a，中转端在线，alice 用同一个记住登录的凭据开两条连接。 */
async function aliceTwice(m: TestManager): Promise<{ subId: number; refresh: string; A: TestConnection; c1: TestConnection; c2: TestConnection }> {
  const a = await subWithVm(m, 'alice', PASSWORD, 'vm-a');
  const A = await mustConnectAgent(m, a.agentToken);
  const refresh = await m.login('alice', PASSWORD);
  const c1 = await mustConnectClient(m, await m.ticket(refresh));
  const c2 = await mustConnectClient(m, await m.ticket(refresh));
  return { subId: a.subId, refresh, A, c1, c2 };
}

function closedWithin(c: TestConnection, what: string): Promise<CloseInfo> {
  return within(c.closed, CLOSE_DEADLINE_MS, what);
}

describe('gateway-routing / 分配关系变化时断开 / 停用时', () => {
  test('alice 有两条使用端连接时被停用：两条都以 4001 关闭', async () => {
    tm = await startTestManager();
    const { subId, c1, c2 } = await aliceTwice(tm);
    const s = await tm.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${subId}/disable`)).status).toBe(204);
    expect((await closedWithin(c1, 'c1 closed')).code).toBe(WS_CLOSE_CODES.accountDisabled);
    expect((await closedWithin(c2, 'c2 closed')).code).toBe(WS_CLOSE_CODES.accountDisabled);
  });

  test('别的子账号的连接不受影响', async () => {
    tm = await startTestManager();
    const { subId, c1 } = await aliceTwice(tm);
    const b = await subWithVm(tm, 'bob', PASSWORD, 'vm-b');
    const B = await mustConnectAgent(tm, b.agentToken);
    const bob = await mustConnectClient(tm, await tm.loginTicket('bob', PASSWORD));
    const s = await tm.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${subId}/disable`)).status).toBe(204);
    await closedWithin(c1, 'c1 closed');

    sendRpc(bob, 'b1', 'session.list', {});
    const req = await B.next(isRequest);
    B.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await bob.next(isResponse('b1'))).result).toEqual({ sessions: [] });
    expect(bob.isOpen).toBe(true);
  });
});

describe('gateway-routing / 分配关系变化时断开 / 改密码时', () => {
  test('alice 改了自己的密码：她的所有连接以 4003 关闭', async () => {
    tm = await startTestManager();
    const { refresh, c1, c2 } = await aliceTwice(tm);
    const r = await changePassword({ base: tm.clientApiBase, ca: tm.ca }, refresh, { oldPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(r.ok).toBe(true);
    expect((await closedWithin(c1, 'c1 closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);
    expect((await closedWithin(c2, 'c2 closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);
  });
});

describe('gateway-routing / 分配关系变化时断开 / 重置密码时（sub-accounts / 管理员停用、启用、重置密码和删除子账号 / 重置密码）', () => {
  test('管理员重置 alice 的密码：她的所有连接以 4003 关闭', async () => {
    tm = await startTestManager();
    const { subId, c1, c2 } = await aliceTwice(tm);
    const s = await tm.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${subId}/reset-password`, { password: RESET_PASSWORD })).status).toBe(204);
    expect((await closedWithin(c1, 'c1 closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);
    expect((await closedWithin(c2, 'c2 closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);
  });
});

describe('gateway-routing / 分配关系变化时断开（断开前已转给中转端、还没回来的请求，响应不再送达这条连接）', () => {
  test('请求转给中转端后 alice 被断开、又用新凭据连上：中转端这时回的旧请求的响应不送到新连接，新连接照常收发', async () => {
    tm = await startTestManager();
    const { refresh, A, c1, c2 } = await aliceTwice(tm);
    sendRpc(c1, 'r1', 'exec', { command: 'slow' });
    const pending = await A.next(isRequest);
    expect(pending.params.command).toBe('slow');

    const r = await changePassword({ base: tm.clientApiBase, ca: tm.ca }, refresh, { oldPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await closedWithin(c1, 'c1 closed')).code).toBe(WS_CLOSE_CODES.loginInvalid);
    await closedWithin(c2, 'c2 closed');

    // 用新凭据重新连上，同样的请求 ID 再发一个请求，让"旧响应送错连接"能被看出来
    const c3 = await mustConnectClient(tm, await tm.ticket(r.refreshToken));
    // 中转端这时才回旧请求
    A.send({ ch: 'rpc', id: pending.id, result: execResult('stale') });
    await c3.expectNoFrame(isResponse(), 300);
    expect(c1.frames.some((f) => isResponse('r1')(f))).toBe(false);

    sendRpc(c3, 'r1', 'exec', { command: 'fresh' });
    const req = await A.next((f) => isRequest(f) && f.params?.command === 'fresh');
    expect(req.id).not.toBe(pending.id);
    A.send({ ch: 'rpc', id: req.id, result: execResult('fresh') });
    const res = await c3.next(isResponse('r1'));
    expect(res.result.stdout).toBe('fresh');
    expect(c3.frames.filter((f) => isResponse()(f))).toHaveLength(1);
  });
});
