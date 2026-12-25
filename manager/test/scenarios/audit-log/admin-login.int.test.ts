// 场景测试：audit-log / 记录管理操作和登录（两个场景，另有要求其余部分的两个用例）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「记录管理操作和登录」；design.md 决策 10「记录」（管理操作和登录
// 在对应的处理函数里直接写；授权只记开始、成功、失败及原因、取消，不记 code 和链接）；manager/src/audit/types.ts（cat admin：
// actor{id, username}、action（AdminAction）、target{type, id, name}、outcome；cat login：who、action
// login|logout|login_failed|locked、username、remote、clientVersion）。
import { afterEach, describe, expect, test } from 'vitest';
import { login } from '../../../../packages/client-core/src/account-api.ts';
import { createFakeProvider, startTestManager, TEST_ADMIN_PASSWORD } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { INVALID_USERNAME_MARK } from '../../../src/audit/index.ts';
import { createSubAccountAs, createVmAs, subWithVmAs } from '../helpers.ts';
import { ep } from '../sub-accounts/helpers.ts';
import { auditFileNames, auditFileText, auditOf, auditRecords, auditText, PASSWORD, waitAudit } from './helpers.ts';
import type { Rec } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

const adminRecs = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'admin');
const loginRecs = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'login');
/** 本机回环的来源地址（IPv4、IPv6 或 IPv4 映射的 IPv6）。 */
const LOOPBACK = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;

describe('audit-log / 记录管理操作和登录 / 收回 VM', () => {
  test('管理员 admin 收回 vm-a：审计里有一条管理操作，操作者 admin、动作收回（vm.destroy）、对象 vm-a、时间', async () => {
    const started = Date.now();
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const adminId = (await s.get('/admin/api/me')).body.id as number;
    const { vmId } = await createVmAs(m, s, 'vm-a');
    const res = await s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: 'vm-a' });
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);

    const recs = await waitAudit(m, (r) => adminRecs(r).some((x) => x.action === 'vm.destroy'), 'vm.destroy 的管理操作');
    const destroys = adminRecs(recs).filter((x) => x.action === 'vm.destroy');
    expect(destroys).toHaveLength(1);
    const r = destroys[0]!;
    expect(r.kind).toBe('admin');
    expect(r.actor).toEqual({ id: adminId, username: 'admin' });
    expect(r.target).toEqual({ type: 'vm', id: vmId, name: 'vm-a' });
    expect(r.vm).toEqual({ id: vmId, name: 'vm-a' });
    expect(Date.parse(r.at)).toBeGreaterThanOrEqual(started - 1000);
    expect(Date.parse(r.at)).toBeLessThanOrEqual(Date.now() + 1000);
  });
});

// 第 1 轮审查 B14：销毁之后分配关系就没了，记录的 sub 和 detail 要用销毁前取的
describe('audit-log / 记录管理操作和登录 / 收回和删除分得开（第 1 轮审查 B14）', () => {
  test('分给 alice 的 vm-a 收回：detail 是 {kind: reclaim, subAccountId}、sub 是 alice；没分配的 vm-b 删除：{kind: delete, subAccountId: null}', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const { subId, vmId: a } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const { vmId: b } = await createVmAs(m, s, 'vm-b');
    expect((await s.post(`/admin/api/vms/${a}/destroy`, { confirmName: 'vm-a' })).status).toBe(200);
    expect((await s.post(`/admin/api/vms/${b}/destroy`, { confirmName: 'vm-b' })).status).toBe(200);
    const recs = await waitAudit(m, (r) => adminRecs(r).filter((x) => x.action === 'vm.destroy').length >= 2, '两条 vm.destroy');
    const of = (vmId: string): Rec => adminRecs(recs).find((x) => x.action === 'vm.destroy' && x.target?.id === vmId)!;
    expect(of(a).detail).toEqual({ kind: 'reclaim', subAccountId: subId });
    expect(of(a).sub).toEqual({ id: subId, name: 'alice' });
    expect(of(b).detail).toEqual({ kind: 'delete', subAccountId: null });
    expect(of(b).sub).toBeNull();
  });
});

// 第 1 轮审查 B13：管理端关闭时收回还在进行，要等 VM 的操作队列跑完再关审计，收回的记录不丢
describe('audit-log / 记录管理操作和登录 / 关闭时收回还没做完（第 1 轮审查 B13）', () => {
  test('provider.destroy 停住时关闭管理端：先等收回做完再关审计，provider_destroy 和 vm.destroy 的记录都在文件里', async () => {
    const provider = createFakeProvider();
    const m = (tm = await startTestManager({ provider }));
    const s = await m.adminSession();
    const { vmId } = await createVmAs(m, s, 'vm-a');
    const held = provider.hold('destroy');
    const destroyP = s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: 'vm-a' }).catch(() => undefined);
    await held.reached;
    // 放行的时机：关闭流程等 VM 队列时（修好的顺序），或者审计已经关掉之后（关早了）。两种都不靠延时
    const audit = auditOf(m);
    const origClose = audit.close.bind(audit);
    let auditClosedWhileHeld = false;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      held.release();
    };
    audit.close = async () => {
      if (!released) auditClosedWhileHeld = true;
      await origClose();
      release();
    };
    const vms = m.app.vms as unknown as { drain?: () => Promise<void> };
    const origDrain = vms.drain?.bind(vms);
    if (origDrain !== undefined) {
      vms.drain = () => {
        release();
        return origDrain();
      };
    }
    await m.app.close();
    await destroyP;
    expect(auditClosedWhileHeld).toBe(false);
    const recs: Rec[] = [];
    for (const name of auditFileNames(m)) for (const line of auditFileText(m, name).split('\n')) if (line !== '') recs.push(JSON.parse(line) as Rec);
    const admin = adminRecs(recs);
    expect(admin.some((r) => r.action === 'vm.destroy_step' && r.detail?.step === 'provider_destroy' && r.outcome === 'ok')).toBe(true);
    expect(admin.some((r) => r.action === 'vm.destroy' && r.outcome === 'ok')).toBe(true);
  });
});

describe('audit-log / 记录管理操作和登录 / 子账号登录失败', () => {
  test('alice 用错误的密码登录一次，clientVersion 为 1.2.3：审计里有一条登录失败，用户名 alice、来源地址、使用端版本 1.2.3；记录里没有她输入的密码', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const aliceId = await createSubAccountAs(s, 'alice', PASSWORD);
    const wrong = 'deepsea-test-wrong-pass-93kd';
    const r1 = await login(ep(m), { username: 'alice', password: wrong, clientVersion: '1.2.3' });
    expect(r1.ok).toBe(false);

    const recs = await waitAudit(m, (r) => loginRecs(r).some((x) => x.who === 'sub' && x.action === 'login_failed'), '子账号登录失败的记录');
    const fails = loginRecs(recs).filter((x) => x.who === 'sub' && x.action === 'login_failed');
    expect(fails).toHaveLength(1);
    const r = fails[0]!;
    expect(r.kind).toBe('login');
    expect(r.username).toBe('alice');
    expect(r.remote).toMatch(LOOPBACK);
    expect(r.clientVersion).toBe('1.2.3');
    expect(r.accountId === null || r.accountId === aliceId).toBe(true);
    expect(JSON.stringify(r)).not.toContain(wrong);
    expect(await auditText(m)).not.toContain(wrong);
  });

  test('子账号登录成功、登出：各记一条，带来源地址和使用端版本；记录里没有密码', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const aliceId = await createSubAccountAs(s, 'alice', PASSWORD);
    const r1 = await login(ep(m), { username: 'alice', password: PASSWORD, clientVersion: '2.0.1' });
    expect(r1.ok).toBe(true);
    const recs = await waitAudit(m, (r) => loginRecs(r).some((x) => x.who === 'sub' && x.action === 'login'), '子账号登录成功的记录');
    const ok = loginRecs(recs).find((x) => x.who === 'sub' && x.action === 'login')!;
    expect(ok).toMatchObject({ username: 'alice', accountId: aliceId, clientVersion: '2.0.1' });
    expect(ok.remote).toMatch(LOOPBACK);
    expect(ok.sub).toEqual({ id: aliceId, name: 'alice' });
    expect(await auditText(m)).not.toContain(PASSWORD);
  });
});

// 第 1 轮审查 B8：不合用户名格式的不可能是账号，记原文只会把误填进用户名框的密码记进去
describe('audit-log / 记录管理操作和登录 / 登录失败时不合格式的用户名（第 1 轮审查 B8）', () => {
  test('子账号和管理员登录时用户名框里填的是密码（不合用户名格式）：登录失败记录里的用户名是占位文字，审计里找不到这段文字；合格式的照记', async () => {
    const m = (tm = await startTestManager());
    const typed = 'deepsea test pass 7Hq!x';
    const r1 = await login(ep(m), { username: typed, password: 'x', clientVersion: '1.2.3' });
    expect(r1.ok).toBe(false);
    const bad = await m.adminRequest('POST', '/admin/api/login', { body: { username: typed, password: 'x' } });
    expect(bad.status).toBe(401);
    const r2 = await login(ep(m), { username: 'nobody', password: 'x' });
    expect(r2.ok).toBe(false);

    const recs = await waitAudit(m, (r) => loginRecs(r).filter((x) => x.action === 'login_failed').length >= 3, '三条登录失败');
    const fails = loginRecs(recs).filter((x) => x.action === 'login_failed');
    expect(fails.map((x) => [x.who, x.username])).toEqual([
      ['sub', INVALID_USERNAME_MARK],
      ['admin', INVALID_USERNAME_MARK],
      ['sub', 'nobody'],
    ]);
    expect(await auditText(m)).not.toContain(typed);
  });
});

describe('audit-log / 记录管理操作和登录（要求的其余部分）', () => {
  test('管理员登录失败、登录、登出各记一条；记录里没有密码', async () => {
    const m = (tm = await startTestManager());
    const wrong = 'deepsea-test-admin-wrong-58xq';
    const bad = await m.adminRequest('POST', '/admin/api/login', { body: { username: 'admin', password: wrong } });
    expect(bad.status).toBe(401);
    const s = await m.adminSession();
    expect((await s.post('/admin/api/logout')).status).toBeLessThan(300);

    const recs = await waitAudit(
      m,
      (r) => ['login_failed', 'login', 'logout'].every((a) => loginRecs(r).some((x) => x.who === 'admin' && x.action === a)),
      '管理员的登录失败、登录、登出',
    );
    const admin = loginRecs(recs).filter((x) => x.who === 'admin');
    expect(admin.map((x) => x.action)).toEqual(['login_failed', 'login', 'logout']);
    for (const x of admin) expect(x.username).toBe('admin');
    const text = await auditText(m);
    expect(text).not.toContain(wrong);
    expect(text).not.toContain(TEST_ADMIN_PASSWORD);
    expect(text).not.toContain(s.cookie.slice('deepsea_admin='.length));
  });

  test('子账号的增、停用、启用、重置密码、删除，VM 的新建、分配、重启，设置的修改：各记一条管理操作，操作者是 admin；记录里没有密码', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const bobId = await createSubAccountAs(s, 'bob', PASSWORD);
    expect((await s.post(`/admin/api/sub-accounts/${bobId}/disable`)).status).toBeLessThan(300);
    expect((await s.post(`/admin/api/sub-accounts/${bobId}/enable`)).status).toBeLessThan(300);
    const newPass = 'deepsea-test-reset-pass-2w9e';
    expect((await s.post(`/admin/api/sub-accounts/${bobId}/reset-password`, { password: newPass })).status).toBeLessThan(300);
    const { vmId } = await createVmAs(m, s, 'vm-b');
    m.markReady(vmId);
    expect((await s.post(`/admin/api/vms/${vmId}/assign`, { subAccountId: bobId })).status).toBe(200);
    expect((await s.post(`/admin/api/vms/${vmId}/restart`)).status).toBeLessThan(300);
    expect((await s.put('/admin/api/settings', { 'audit.retentionDays': 90 })).status).toBe(200);
    const carolId = await createSubAccountAs(s, 'carol', PASSWORD);
    expect((await s.delete(`/admin/api/sub-accounts/${carolId}`, { confirmName: 'carol' })).status).toBe(204);

    const expected = [
      'sub_account.create',
      'sub_account.disable',
      'sub_account.enable',
      'sub_account.reset_password',
      'vm.create',
      'vm.assign',
      'vm.restart',
      'settings.update',
      'sub_account.create',
      'sub_account.delete',
    ];
    const recs = await waitAudit(m, (r) => adminRecs(r).some((x) => x.action === 'sub_account.delete'), 'sub_account.delete 的管理操作');
    const got = adminRecs(recs).filter((x) => expected.includes(x.action));
    expect(got.map((x) => x.action)).toEqual(expected);
    for (const x of got) expect(x.actor?.username, x.action).toBe('admin');
    expect(got.find((x) => x.action === 'vm.assign')?.target).toMatchObject({ type: 'vm', id: vmId, name: 'vm-b' });
    expect(got.find((x) => x.action === 'sub_account.disable')?.target).toMatchObject({ type: 'sub_account', id: bobId, name: 'bob' });
    const text = await auditText(m);
    expect(text).not.toContain(newPass);
    expect(text).not.toContain(PASSWORD);
    // 审计记录没有因为管理操作写坏
    expect((await auditRecords(m)).every((x) => typeof x.id === 'number')).toBe(true);
  });
});
