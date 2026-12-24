// 场景测试：audit-log / 查看审计（两个场景，另有参数校验和分页）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「查看审计」；design.md 决策 7 的接口表（GET audit、GET audit/session，
// 只在后台）、决策 10「查询」；manager/src/admin/api-audit.ts（GET /admin/api/audit?subAccountId&vmId&from&to&category&before&limit
// 回 {records, nextBefore}，id 倒序，limit 1 到 200，参数不对 400 bad_request；GET /admin/api/audit/session?vmId&sid 回
// {records}，按时间）；tasks.md 13.1 清单第 2、8 条（使用端入口上 404；后台没有会话 401；参数校验）。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { clientRaw } from '../sub-accounts/helpers.ts';
import { assistantText, messagesOf, mgrEvent, openSession, PASSWORD, queryAudit, querySession, resultMessage, subOnline, userMessage, waitAudit } from './helpers.ts';
import type { SubCtx } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

/** 一段对话：开会话 sid，中转端以 mgr 发 user、assistant、result 三条（seq 1 到 3）。 */
async function conversation(ctx: SubCtx, sid: string, who: string): Promise<void> {
  await openSession(ctx, sid);
  mgrEvent(ctx.A, sid, 1, { ...userMessage(`${who} 的问题`) });
  mgrEvent(ctx.A, sid, 2, assistantText(`给 ${who} 的回答`));
  mgrEvent(ctx.A, sid, 3, resultMessage());
}

describe('audit-log / 查看审计 / 按子账号查对话', () => {
  test('alice 和 bob 各有一段对话，管理员按子账号 alice、类别对话查：结果只有 alice 的记录；同一会话的消息按序号从小到大', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const alice = await subOnline(m, s, 'alice', 'vm-a');
    const bob = await subOnline(m, s, 'bob', 'vm-b');
    // 交错发，两段对话的记录在文件里混在一起
    await conversation(alice, 'sa', 'alice');
    await conversation(bob, 'sb', 'bob');
    mgrEvent(alice.A, 'sa', 4, assistantText('alice 的第二段回答', 'msg_4'));
    await waitAudit(m, (r) => messagesOf(r, 'sa').length >= 4 && messagesOf(r, 'sb').length >= 3, '两段对话的消息');

    const { records } = await queryAudit(s, { subAccountId: alice.subId, category: 'chat', limit: 200 });
    expect(records.length).toBeGreaterThanOrEqual(5); // session.open 指令 + 4 条消息
    for (const r of records) {
      expect(r.cat).toBe('chat');
      expect(r.sub).toEqual({ id: alice.subId, name: 'alice' });
      expect(r.vm?.id).toBe(alice.vmId);
    }
    expect(records.some((r) => r.sid === 'sb')).toBe(false);
    // 列表按 id 倒序
    const ids = records.map((r) => r.id as number);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));

    // 按会话看：同一会话的消息按序号从小到大，只有这个会话的
    const session = await querySession(s, alice.vmId, 'sa');
    const msgs = session.filter((r) => r.kind === 'message');
    expect(msgs.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(session.every((r) => r.sid === 'sa')).toBe(true);
    expect(session.some((r) => r.kind === 'command' && r.method === 'session.open')).toBe(true);
    expect(msgs[1]!.message).toEqual(assistantText('给 alice 的回答'));

    // 对照：按 bob 查只有 bob 的
    const forBob = (await queryAudit(s, { subAccountId: bob.subId, category: 'chat', limit: 200 })).records;
    expect(forBob.length).toBeGreaterThanOrEqual(4);
    expect(forBob.every((r) => r.sub?.id === bob.subId)).toBe(true);
  });

  test('按 VM、时间范围、类别查；分页用 nextBefore 接着取，limit 最多 200；参数不对回 400', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const alice = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(alice, 'sa');
    for (let seq = 1; seq <= 5; seq++) mgrEvent(alice.A, 'sa', seq, assistantText(`m${seq}`, `msg_${seq}`));
    await waitAudit(m, (r) => messagesOf(r, 'sa').length >= 5, '5 条消息');

    const all = (await queryAudit(s, { vmId: alice.vmId, category: 'chat', limit: 200 })).records;
    expect(all.length).toBe(6); // session.open 指令 + 5 条消息
    // 分页：每页 2 条，接着取
    const p1 = await queryAudit(s, { vmId: alice.vmId, category: 'chat', limit: 2 });
    expect(p1.records.map((r) => r.id)).toEqual(all.slice(0, 2).map((r) => r.id));
    expect(p1.nextBefore).toBe(all[1]!.id);
    const p2 = await queryAudit(s, { vmId: alice.vmId, category: 'chat', limit: 2, before: p1.nextBefore! });
    expect(p2.records.map((r) => r.id)).toEqual(all.slice(2, 4).map((r) => r.id));
    const p3 = await queryAudit(s, { vmId: alice.vmId, category: 'chat', limit: 4, before: all[3]!.id });
    expect(p3.records.map((r) => r.id)).toEqual(all.slice(4).map((r) => r.id));
    expect(p3.nextBefore).toBeNull();

    // 时间范围：from 在将来时查不到；to 在将来时都查到
    const future = new Date(Date.now() + 3_600_000).toISOString();
    expect((await queryAudit(s, { vmId: alice.vmId, from: future, limit: 200 })).records).toEqual([]);
    expect((await queryAudit(s, { vmId: alice.vmId, category: 'chat', to: future, limit: 200 })).records.length).toBe(6);
    // 类别：exec 没有记录
    expect((await queryAudit(s, { vmId: alice.vmId, category: 'exec', limit: 200 })).records).toEqual([]);

    const bad = async (qs: string): Promise<void> => {
      const res = await s.get(`/admin/api/audit?${qs}`);
      expect(res.status, qs).toBe(400);
      expect(res.body?.error, qs).toBe('bad_request');
    };
    await bad('limit=201');
    await bad('limit=0');
    await bad('vmId=../../etc');
    await bad('subAccountId=abc');
    await bad('from=yesterday');
    await bad('category=everything');
    await bad('unknown=1');
    const badSession = await s.get(`/admin/api/audit/session?vmId=${alice.vmId}&sid=${encodeURIComponent('../x')}`);
    expect(badSession.status).toBe(400);
  });
});

describe('audit-log / 查看审计 / 子账号查不到审计', () => {
  test('在使用端入口上请求 GET /client/api/audit 或 GET /admin/api/audit：都返回 404（不带凭据、带子账号的记住登录凭据都一样）', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    await subOnline(m, s, 'alice', 'vm-a');
    const refresh = await m.login('alice', PASSWORD);
    for (const p of ['/client/api/audit', '/admin/api/audit', '/admin/api/audit/session?vmId=vm-000000000000&sid=s1', '/client/api/audit/session']) {
      for (const bearer of [undefined, refresh]) {
        const res = await clientRaw(m, p, { method: 'GET', contentType: null, ...(bearer === undefined ? {} : { bearer }) });
        expect(res.status, `${p}${bearer === undefined ? '' : '（带凭据）'}`).toBe(404);
        expect(res.body.toString('utf8')).not.toContain('"records"');
      }
    }
  });

  test('后台的审计接口：没有管理员会话回 401，有会话回 200', async () => {
    const m = (tm = await startTestManager());
    const s: AdminClient = await m.adminSession();
    const anon = await m.adminRequest('GET', '/admin/api/audit');
    expect(anon.status).toBe(401);
    const anonSession = await m.adminRequest('GET', '/admin/api/audit/session?vmId=vm-000000000000&sid=s1');
    expect(anonSession.status).toBe(401);
    const res = await s.get('/admin/api/audit');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.records)).toBe(true);
  });
});
