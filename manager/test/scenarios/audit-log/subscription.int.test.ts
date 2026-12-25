// 场景测试：audit-log / 审计订阅（三个场景）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「审计订阅」；design.md 决策 10「订阅」（以保留的 cid mgr 订阅；
// 转发的 session.open 成功后订阅；中转端（重新）连上时先 session.list，再按 audit_cursors 里每个会话的最后序号接着订阅；
// seq 不大于游标的跳过；subscription_lost 时 oldestSeq − 1 大于游标就写一条缺口记录，范围是游标 + 1 到 oldestSeq − 1，
// 再以 oldestSeq − 1 为 afterSeq 重新订阅）。
//
// 中转端用原始连接模拟（传 answerAudit: false；helpers 的 MgrResponder 替测试回 mgr 的 session.list、session.subscribe 并记下 afterSeq），
// 测试自己发 cid 为 mgr 的会话事件和 subscription_lost，能精确控制序号。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import {
  assistantText,
  auditRecords,
  call,
  messagesOf,
  mgrEvent,
  openSession,
  rawAuditAgent,
  resultMessage,
  sessionInfo,
  subOnline,
  userMessage,
  waitAudit,
} from './helpers.ts';

/** 等连接关闭、管理端登记下线的期限。 */
const OFFLINE_WAIT_MS = 2_000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

describe('audit-log / 审计订阅 / 使用端断开后的回复也记下', () => {
  test('子账号发出一条消息后立刻断开，assistant 回复和 result 在断开之后才产生：审计里有这一轮的 assistant 消息和 result', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');

    const { res } = await call(ctx.c, ctx.A, 'send-1', 'session.send', { sid: 's1', message: userMessage('hello') }, { result: {} });
    expect(res.error).toBeUndefined();
    ctx.c.terminate();
    await ctx.c.closed;
    await m.waitForLog('client_disconnected', () => true, OFFLINE_WAIT_MS);

    // 断开之后 claude 才回复（只有管理端的 mgr 订阅还在）
    const reply = assistantText('hi alice, after you left');
    mgrEvent(ctx.A, 's1', 1, { type: 'user', message: { role: 'user', content: 'hello' }, session_id: 'x' });
    mgrEvent(ctx.A, 's1', 2, reply);
    mgrEvent(ctx.A, 's1', 3, resultMessage());

    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').some((x) => x.message?.type === 'result'), 's1 的 result');
    const msgs = messagesOf(recs, 's1');
    const assistant = msgs.find((x) => x.seq === 2);
    expect(assistant?.message).toEqual(reply);
    expect(msgs.find((x) => x.seq === 3)?.message).toEqual(resultMessage());
    // 每条带会话、序号、子账号和 VM
    for (const x of msgs) {
      expect(x.sid).toBe('s1');
      expect(x.vm).toEqual({ id: ctx.vmId, name: 'vm-a' });
      expect(x.sub).toEqual({ id: ctx.subId, name: 'alice' });
    }
  });
});

describe('audit-log / 审计订阅 / 中转端重连后接着记', () => {
  test('审计记到序号 20 后中转端断开，期间会话产生了 21 到 30，中转端重新连上：管理端先 session.list，再以 afterSeq 20 订阅；审计里 21 到 30 都有，1 到 20 不重复', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    expect(ctx.mgr.subscribes).toEqual([{ sid: 's1', afterSeq: 0 }]);

    for (let seq = 1; seq <= 20; seq++) mgrEvent(ctx.A, 's1', seq, assistantText(`m${seq}`, `msg_${seq}`));
    await waitAudit(m, (r) => messagesOf(r, 's1').length >= 20, '序号 1 到 20');

    // 中转端断开
    ctx.A.terminate();
    await ctx.A.closed;
    await m.waitForLog('agent_offline', (e) => e.agentId === ctx.vmId, OFFLINE_WAIT_MS);

    // 重新连上：会话还在，lastSeq 已到 30
    const { A: A2, mgr: mgr2 } = await rawAuditAgent(m, ctx.agentToken, [sessionInfo('s1', 30)]);
    const sub = await mgr2.waitSubscribe('s1');
    expect(mgr2.lists.length, '订阅前先 session.list').toBeGreaterThanOrEqual(1);
    expect(sub).toEqual({ sid: 's1', afterSeq: 20 });

    for (let seq = 21; seq <= 30; seq++) mgrEvent(A2, 's1', seq, assistantText(`m${seq}`, `msg_${seq}`));
    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').some((x) => x.seq === 30), '序号 30');
    const seqs = messagesOf(recs, 's1').map((x) => x.seq as number);
    expect(seqs).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(messagesOf(recs, 's1').find((x) => x.seq === 25)?.message).toEqual(assistantText('m25', 'msg_25'));
  });

  test('重连后中转端把已经记过的序号又发了一遍（20 起）：审计里每个序号只有一条', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    for (let seq = 1; seq <= 20; seq++) mgrEvent(ctx.A, 's1', seq, assistantText(`m${seq}`, `msg_${seq}`));
    await waitAudit(m, (r) => messagesOf(r, 's1').length >= 20, '序号 1 到 20');
    ctx.A.terminate();
    await ctx.A.closed;
    await m.waitForLog('agent_offline', (e) => e.agentId === ctx.vmId, OFFLINE_WAIT_MS);

    const { A: A2, mgr: mgr2 } = await rawAuditAgent(m, ctx.agentToken, [sessionInfo('s1', 22)]);
    await mgr2.waitSubscribe('s1');
    for (let seq = 18; seq <= 22; seq++) mgrEvent(A2, 's1', seq, assistantText(`again${seq}`, `msg_${seq}`));
    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').some((x) => x.seq === 22), '序号 22');
    const seqs = messagesOf(recs, 's1').map((x) => x.seq as number);
    expect(seqs).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
    // 18 到 20 保持第一次记下的内容
    expect(messagesOf(recs, 's1').find((x) => x.seq === 19)?.message).toEqual(assistantText('m19', 'msg_19'));
  });
});

describe('audit-log / 审计订阅 / 事件被挤出缓冲', () => {
  test('记到序号 4 后中转端发来 cid mgr 的 subscription_lost（oldestSeq 41）：审计里有一条缺口记录（会话 s1，序号 5 到 40），管理端以 afterSeq 40 重新订阅；之后 41 起照常记下', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    for (let seq = 1; seq <= 4; seq++) mgrEvent(ctx.A, 's1', seq, assistantText(`m${seq}`, `msg_${seq}`));
    await waitAudit(m, (r) => messagesOf(r, 's1').length >= 4, '序号 1 到 4');

    const before = ctx.mgr.subscribes.length;
    ctx.A.send({ ch: 'ctl', type: 'subscription_lost', cid: RESERVED_CID, sid: 's1', oldestSeq: 41 });
    const gapRecs = await waitAudit(m, (r) => r.some((x) => x.kind === 'gap'), '缺口记录');
    const gaps = gapRecs.filter((x) => x.kind === 'gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ cat: 'chat', kind: 'gap', sid: 's1', fromSeq: 5, toSeq: 40, vm: { id: ctx.vmId, name: 'vm-a' } });
    expect(await ctx.mgr.waitSubscribe('s1', { from: before })).toEqual({ sid: 's1', afterSeq: 40 });

    for (let seq = 41; seq <= 43; seq++) mgrEvent(ctx.A, 's1', seq, assistantText(`m${seq}`, `msg_${seq}`));
    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').some((x) => x.seq === 43), '序号 43');
    expect(messagesOf(recs, 's1').map((x) => x.seq)).toEqual([1, 2, 3, 4, 41, 42, 43]);
    expect((await auditRecords(m)).filter((x) => x.kind === 'gap')).toHaveLength(1);
  });
});
