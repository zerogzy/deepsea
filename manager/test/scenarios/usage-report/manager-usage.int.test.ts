// 场景测试：usage-report / 管理端自己统计用量（三个场景，外加"没分配的 VM 子账号为空"的补充）
// 依据：openspec/changes/p2-manager/specs/usage-report/spec.md「管理端自己统计用量」；design.md「### 14. 用量」的管理端统计
// （来源是审计订阅收到的 result，按收到时刻的 UTC 日期归到某一天；modelUsage 每个模型取 inputTokens、outputTokens、
// cacheReadInputTokens、cacheCreationInputTokens、costUSD，加到（日期、子账号、VM、模型）这一格；没有 modelUsage 时用 usage
// 和 total_cost_usd 记在 unknown 上；靠审计游标去重）、决策 3 的 usage_manager 表。
//
// 中转端用原始连接（answerAudit: false，audit-log/helpers.ts 的 MgrResponder 回 mgr 的 session.list、session.subscribe），
// 测试自己以 cid mgr 发 result；管理端用假时钟，日期固定为 DAY。结果从后台的用量报表里看。
import { afterEach, describe, expect, test } from 'vitest';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { mgrEvent, openSession, rawAuditAgent, sessionInfo, waitAudit } from '../audit-log/helpers.ts';
import { createVmAs } from '../helpers.ts';
import { add, DAY, expectTotals, resultMsg, rowOf, setup, totals, usageAgent, waitUsage } from './helpers.ts';

/** 等连接关闭、管理端登记下线的期限。 */
const OFFLINE_WAIT_MS = 2_000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});
const keep = (m: TestManager): void => {
  tm = m;
};

const HAIKU = 'claude-haiku-x';
const SONNET = 'claude-sonnet-x';
// 规格原话里的数字；美元取不会碰巧和别处相同的值
const HAIKU_USE = totals(100, 20, 0, 0, 0.000123);
const SONNET_USE = totals(300, 50, 1000, 0, 0.004567);

describe('usage-report / 管理端自己统计用量 / 一轮用了两个模型', () => {
  test('一条 result 的 modelUsage 里有 claude-haiku-x（输入 100、输出 20）和 claude-sonnet-x（输入 300、输出 50、缓存读 1000）：报表里这一天、alice、vm-a 下两个模型各一行，数字和 modelUsage 一致', async () => {
    const { m, s } = await setup(keep);
    const ctx = await usageAgent(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    mgrEvent(ctx.A, 's1', 1, resultMsg({ modelUsage: { [HAIKU]: HAIKU_USE, [SONNET]: SONNET_USE } }));

    const q = { from: DAY, to: DAY, vmId: ctx.vmId };
    const body = await waitUsage(s, q, (b) => b.rows.length >= 2, '两个模型各一行');
    expect(body.rows).toHaveLength(2);
    for (const [model, use] of [
      [HAIKU, HAIKU_USE],
      [SONNET, SONNET_USE],
    ] as const) {
      const r = rowOf(body.rows, (x) => x.model === model, model);
      expect({ day: r.day, subAccountId: r.subAccountId, subAccountName: r.subAccountName, vmId: r.vmId, vmName: r.vmName }).toEqual({
        day: DAY,
        subAccountId: ctx.subId,
        subAccountName: 'alice',
        vmId: ctx.vmId,
        vmName: 'vm-a',
      });
      expectTotals(r.manager, use, `${model} 的管理端统计`);
      // 还没取过中转端上报的用量（假时钟没走到 5 分钟）
      expect(r.reported, `${model} 的上报栏`).toBeNull();
    }
  });
});

describe('usage-report / 管理端自己统计用量 / 重新订阅不重复统计', () => {
  test('记下序号 2 的 result 后中转端断开，重连后管理端按游标重新订阅，中转端把序号 2 的 result 又发了一次：报表里只算了一次（之后序号 3 的照常加上）', async () => {
    const { m, s } = await setup(keep);
    const ctx = await usageAgent(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    const first = resultMsg({ modelUsage: { [HAIKU]: HAIKU_USE } });
    mgrEvent(ctx.A, 's1', 1, { type: 'assistant', message: { id: 'msg_1', type: 'message', role: 'assistant', model: HAIKU, content: [{ type: 'text', text: 'ok' }] } });
    mgrEvent(ctx.A, 's1', 2, first);
    const q = { from: DAY, to: DAY, vmId: ctx.vmId };
    await waitUsage(s, q, (b) => b.rows.some((r) => r.model === HAIKU && r.manager.input === HAIKU_USE.input), '序号 2 的 result 记进用量');
    // 审计游标也到了 2（重新订阅从这里接着）
    await waitAudit(m, (recs) => recs.some((r) => r.sid === 's1' && r.seq === 2), '审计记下序号 2');

    ctx.A.terminate();
    await ctx.A.closed;
    await m.waitForLog('agent_offline', (e) => e.agentId === ctx.vmId, OFFLINE_WAIT_MS);

    // 重新连上：会话还在。中转端从更早的序号重发：序号 2 的同一条 result 又来一次，然后是新的序号 3
    const { A: A2, mgr: mgr2 } = await rawAuditAgent(m, ctx.agentToken, [sessionInfo('s1', 3)]);
    await mgr2.waitSubscribe('s1');
    mgrEvent(A2, 's1', 2, first);
    const third = totals(7, 3, 0, 0, 0.000011);
    mgrEvent(A2, 's1', 3, resultMsg({ modelUsage: { [HAIKU]: third } }));

    // 序号 3 记进去了，说明它前面的序号 2 也已处理完（同一条连接按顺序处理）
    const expected = add(HAIKU_USE, third);
    const body = await waitUsage(s, q, (b) => b.rows.some((r) => r.model === HAIKU && r.manager.output >= expected.output), '序号 3 的 result 记进用量');
    const r = rowOf(body.rows, (x) => x.model === HAIKU, HAIKU);
    expectTotals(r.manager, expected, '序号 2 只算一次，加上序号 3');
  });
});

describe('usage-report / 管理端自己统计用量 / 没有 modelUsage', () => {
  test('一条 result 没有 modelUsage，只有 usage（输入 7、输出 3、缓存读 11、缓存写 5）和 total_cost_usd：这些数字记在模型为 unknown 的一行上', async () => {
    const { m, s } = await setup(keep);
    const ctx = await usageAgent(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    const use = totals(7, 3, 11, 5, 0.000789);
    const msg = resultMsg({ fallback: use });
    // 前提：这条 result 确实没有 modelUsage
    expect('modelUsage' in msg).toBe(false);
    mgrEvent(ctx.A, 's1', 1, msg);

    const body = await waitUsage(s, { from: DAY, to: DAY, vmId: ctx.vmId }, (b) => b.rows.length >= 1, 'unknown 一行');
    expect(body.rows).toHaveLength(1);
    const r = body.rows[0]!;
    expect(r.model).toBe('unknown');
    expect(r.day).toBe(DAY);
    expect(r.subAccountId).toBe(ctx.subId);
    expectTotals(r.manager, use, 'unknown 的管理端统计');
  });
});

describe('usage-report / 管理端自己统计用量 / 补充：没分配的 VM', () => {
  test('没分配的 VM 上的 result：记下的行子账号为空（subAccountId、subAccountName 为 null）', async () => {
    const { m, s } = await setup(keep);
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-free');
    const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
    // 会话在中转端连上时就有（管理端 session.list 后订阅它）
    const { A, mgr } = await rawAuditAgent(m, agentToken, [sessionInfo('s1', 0)]);
    await online;
    await mgr.waitSubscribe('s1');
    mgrEvent(A, 's1', 1, resultMsg({ modelUsage: { [HAIKU]: HAIKU_USE } }));

    const body = await waitUsage(s, { from: DAY, to: DAY, vmId }, (b) => b.rows.length >= 1, '没分配的 VM 的一行');
    expect(body.rows).toHaveLength(1);
    const r = body.rows[0]!;
    expect({ subAccountId: r.subAccountId, subAccountName: r.subAccountName, vmId: r.vmId, vmName: r.vmName, model: r.model }).toEqual({
      subAccountId: null,
      subAccountName: null,
      vmId,
      vmName: 'vm-free',
      model: HAIKU,
    });
    expectTotals(r.manager, HAIKU_USE, '没分配的 VM 的管理端统计');
  });
});
