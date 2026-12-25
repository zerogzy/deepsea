// 场景测试：usage-report / 中转端上报的用量（管理端这一侧）、用量报表
// 依据：openspec/changes/p2-manager/specs/usage-report/spec.md
//   「中转端上报的用量」：管理端每小时取一次，按（VM、日期、模型）存，新的结果替换旧的；"扫到 exec 里跑的 claude"的
//    "管理端自己统计的那份里没有"（中转端扫描本身在 agent/test/scenarios/usage-report/）；
//   「用量报表」的"两份数字并列""按子账号筛选"，以及"使用端入口上没有用量报表的接口"。
// design.md「### 14. 用量」（第一次在连上 5 分钟后、之后每小时；对返回的每个（VM、日期、模型）整格替换，没返回的格子不动；
// 上报的只有 VM 维度，子账号取这台 VM 分配给的人；那一栏标题"VM 上报，含 exec 里跑的 claude，可能不准"）、决策 3 的
// usage_reported 表、决策 9 的 agent.usage、决策 18（假时钟）。
//
// 中转端用原始连接：要看请求时机的用 answerUsage: false 自己读、自己回；其余给一份 answerUsage 由测试工具自动回。
import { RESERVED_CID } from '@deepsea/protocol';
import type { AgentUsageDay } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import type { ReceivedFrame, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { REPORTED_COLUMN_LABEL } from '../../../src/usage/report.ts';
import { mgrEvent, openSession } from '../audit-log/helpers.ts';
import { clientRaw } from '../sub-accounts/helpers.ts';
import { isRequest } from '../helpers.ts';
import {
  add,
  DAY,
  expectTotals,
  FIRST_POLL_MS,
  getUsage,
  PASSWORD,
  POLL_INTERVAL_MS,
  pollerOf,
  REQUEST_WAIT_MS,
  resultMsg,
  rowOf,
  setup,
  totals,
  usageAgent,
  usageDay,
  waitUsage,
  ZERO,
} from './helpers.ts';
import type { Row, Totals } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});
const keep = (m: TestManager): void => {
  tm = m;
};

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const PREV_DAY = '2026-12-23';
const OLDER_DAY = '2026-12-22';

const isUsageRequest = (f: ReceivedFrame): boolean => isRequest(f) && (f as any).method === 'agent.usage';

/** 让出几轮事件循环、再等一小段真实时间，给"本不该发出的请求"一个到达的机会。 */
async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 50));
}

/** 原始中转端收下一条 agent.usage（断言 cid 为 mgr、参数为空），回给定的结果。 */
async function answerUsage(A: TestConnection, days: AgentUsageDay[]): Promise<void> {
  const req = await A.next(isUsageRequest, REQUEST_WAIT_MS);
  expect(req.cid).toBe(RESERVED_CID);
  expect(req.params ?? {}).toEqual({});
  A.send({ ch: 'rpc', id: req.id, result: { days } });
}

/** 某一天、某个模型的行。 */
const at = (rows: Row[], day: string, model: string): Row => rowOf(rows, (r) => r.day === day && r.model === model, `${day} ${model}`);

/** 报表里这一行的上报栏等于 t。 */
const reportedIs = (rows: Row[], day: string, model: string, t: Totals): boolean =>
  rows.some((r) => r.day === day && r.model === model && r.reported !== null && r.reported.input === t.input && r.reported.output === t.output);

describe('usage-report / 中转端上报的用量 / 管理端每小时取一次，新的结果替换旧的', () => {
  test('中转端连上 5 分钟后管理端以 mgr 调 agent.usage，之后每小时一次；第二次对返回的（日期、模型）整格替换，没返回的格子不动，新出现的加上', async () => {
    const { m, s, clock } = await setup(keep);
    const ctx = await usageAgent(m, s, 'alice', 'vm-a', false);
    const A = ctx.A;

    const h23 = totals(10, 2, 100, 50, 0.001);
    const h24 = totals(20, 4, 200, 60, 0.002);
    const s24 = totals(30, 6, 300, 70, null); // 价格表里没有：costUsd 为 null
    const first = [usageDay(PREV_DAY, HAIKU, h23), usageDay(DAY, HAIKU, h24), usageDay(DAY, SONNET, s24)];

    // 连上不到 5 分钟：还没取
    await clock.advanceAsync(FIRST_POLL_MS - 1);
    await settle();
    expect(A.frames.filter(isUsageRequest)).toHaveLength(0);
    await clock.advanceAsync(1);
    await answerUsage(A, first);
    const q = { from: OLDER_DAY, to: DAY, vmId: ctx.vmId };
    let body = await waitUsage(s, q, (b) => reportedIs(b.rows, DAY, SONNET, s24) && reportedIs(b.rows, PREV_DAY, HAIKU, h23), '第一次的结果存下');
    expectTotals(at(body.rows, PREV_DAY, HAIKU).reported, h23, '12-23 haiku');
    expectTotals(at(body.rows, DAY, HAIKU).reported, h24, '12-24 haiku');
    expectTotals(at(body.rows, DAY, SONNET).reported, s24, '12-24 sonnet（没有价格）');

    // 不到一小时：不再取
    await clock.advanceAsync(POLL_INTERVAL_MS - 1);
    await settle();
    expect(A.frames.filter(isUsageRequest)).toHaveLength(1);
    await clock.advanceAsync(1);
    // 第二次：12-24 haiku 变大（整格替换，不是累加）；12-23 haiku、12-24 sonnet 没返回；12-22 sonnet 新出现
    const h24b = totals(25, 5, 250, 65, 0.0025);
    const s22 = totals(1, 1, 1, 1, null);
    await answerUsage(A, [usageDay(DAY, HAIKU, h24b), usageDay(OLDER_DAY, SONNET, s22)]);
    // 后台会话空闲 30 分钟就失效，假时钟刚走过一小时：重新登录后台再查
    const s2 = await m.adminSession();
    body = await waitUsage(s2, q, (b) => reportedIs(b.rows, DAY, HAIKU, h24b) && reportedIs(b.rows, OLDER_DAY, SONNET, s22), '第二次的结果存下');
    expectTotals(at(body.rows, DAY, HAIKU).reported, h24b, '12-24 haiku 整格替换');
    expectTotals(at(body.rows, PREV_DAY, HAIKU).reported, h23, '12-23 haiku 没返回，不动');
    expectTotals(at(body.rows, DAY, SONNET).reported, s24, '12-24 sonnet 没返回，不动');
    expectTotals(at(body.rows, OLDER_DAY, SONNET).reported, s22, '12-22 sonnet 新加');
    expect(body.rows).toHaveLength(4);
    // 上报的只有 VM 维度：子账号取这台 VM 分配给的人
    for (const r of body.rows) expect({ subAccountId: r.subAccountId, subAccountName: r.subAccountName, vmName: r.vmName }).toEqual({ subAccountId: ctx.subId, subAccountName: 'alice', vmName: 'vm-a' });

    await settle();
    expect(A.frames.filter(isUsageRequest)).toHaveLength(2);
  });

  test('补充（决策 14）：tm.app.usage.pollNow 立即取一次、返回 true；中转端回错误时返回 false、已存的不动、记 usage_poll_failed', async () => {
    const { m, s } = await setup(keep);
    const ctx = await usageAgent(m, s, 'alice', 'vm-a', false);
    const h24 = totals(20, 4, 200, 60, 0.002);
    const poller = pollerOf(m);

    const ok = poller.pollNow(ctx.vmId);
    await answerUsage(ctx.A, [usageDay(DAY, HAIKU, h24)]);
    expect(await ok).toBe(true);
    const q = { from: DAY, to: DAY, vmId: ctx.vmId };
    let body = await getUsage(s, q);
    expectTotals(at(body.rows, DAY, HAIKU).reported, h24, 'pollNow 存下的');

    const bad = poller.pollNow(ctx.vmId);
    const req = await ctx.A.next(isUsageRequest, REQUEST_WAIT_MS);
    ctx.A.send({ ch: 'rpc', id: req.id, error: { code: 'INTERNAL', message: 'deepsea-test simulated failure' } });
    expect(await bad).toBe(false);
    await m.waitForLog('usage_poll_failed', (e) => e.vmId === ctx.vmId);
    body = await getUsage(s, q);
    expectTotals(at(body.rows, DAY, HAIKU).reported, h24, '取失败不改已存的');
  });
});

describe('usage-report / 中转端上报的用量 / 扫到 exec 里跑的 claude（管理端这一侧）', () => {
  test('VM 上没有任何会话事件，中转端上报了 exec 里跑的 claude -p 的用量：报表里这一行有 VM 上报的数字，管理端统计的那份是 0', async () => {
    const { m, s, clock } = await setup(keep);
    const exec = totals(2, 106, 13392, 15349, 0.0031);
    const ctx = await usageAgent(m, s, 'alice', 'vm-a', [usageDay(DAY, HAIKU, exec)]);
    await clock.advanceAsync(FIRST_POLL_MS);
    const body = await waitUsage(s, { from: DAY, to: DAY, vmId: ctx.vmId }, (b) => reportedIs(b.rows, DAY, HAIKU, exec), '上报的结果存下');
    expect(ctx.A.answeredUsage.length).toBeGreaterThanOrEqual(1);
    const r = at(body.rows, DAY, HAIKU);
    expectTotals(r.reported, exec, 'VM 上报');
    expectTotals(r.manager, ZERO, '管理端统计里没有 exec 里跑的 claude');
  });
});

describe('usage-report / 用量报表 / 两份数字并列', () => {
  test('管理员查某一天某台 VM 的用量：每个模型一行，同时有管理端统计的和 VM 上报的数字，后者的栏目名里有"VM 上报"', async () => {
    const { m, s, clock } = await setup(keep);
    const mh = totals(100, 20, 0, 0, 0.000123);
    const ms = totals(300, 50, 1000, 0, 0.004567);
    // 上报的多了 exec 里跑的那部分；前一天的那格不该出现在只查 DAY 的结果里
    const rh = totals(150, 40, 500, 80, 0.0002);
    const rs = totals(300, 50, 1000, 0, 0.004567);
    const ctx = await usageAgent(m, s, 'alice', 'vm-a', [usageDay(DAY, HAIKU, rh), usageDay(DAY, SONNET, rs), usageDay(PREV_DAY, HAIKU, totals(9, 9, 9, 9, 0.1))]);
    await openSession(ctx, 's1');
    mgrEvent(ctx.A, 's1', 1, resultMsg({ modelUsage: { [HAIKU]: mh, [SONNET]: ms } }));
    await clock.advanceAsync(FIRST_POLL_MS);

    const q = { from: DAY, to: DAY, vmId: ctx.vmId };
    const body = await waitUsage(
      s,
      q,
      (b) => reportedIs(b.rows, DAY, HAIKU, rh) && b.rows.some((r) => r.model === SONNET && r.manager.input === ms.input),
      '两份数字都在',
    );
    expect(body.rows).toHaveLength(2);
    const h = at(body.rows, DAY, HAIKU);
    expectTotals(h.manager, mh, 'haiku 管理端统计');
    expectTotals(h.reported, rh, 'haiku VM 上报');
    const sn = at(body.rows, DAY, SONNET);
    expectTotals(sn.manager, ms, 'sonnet 管理端统计');
    expectTotals(sn.reported, rs, 'sonnet VM 上报');
    for (const r of body.rows) expect({ vmId: r.vmId, vmName: r.vmName, subAccountId: r.subAccountId }).toEqual({ vmId: ctx.vmId, vmName: 'vm-a', subAccountId: ctx.subId });

    expect(body.columns.reported).toContain('VM 上报');
    expect(body.columns.reported).toBe(REPORTED_COLUMN_LABEL);
    expect(REPORTED_COLUMN_LABEL).toBe('VM 上报，含 exec 里跑的 claude，可能不准');
    expect(typeof body.columns.manager).toBe('string');
    expect(body.columns.manager.length).toBeGreaterThan(0);
  });
});

describe('usage-report / 用量报表 / 按子账号筛选', () => {
  test('alice 和 bob 都有用量（管理端统计和 VM 上报），按 alice 筛选：结果里只有 alice 名下的行；只按子账号分组时合成一行', async () => {
    const { m, s, clock } = await setup(keep);
    const aliceM = totals(100, 20, 0, 0, 0.0001);
    const aliceR = totals(110, 21, 5, 6, 0.00011);
    const bobM = totals(7000, 800, 0, 0, 0.07);
    const bobR = totals(7100, 810, 50, 60, 0.071);
    const a = await usageAgent(m, s, 'alice', 'vm-a', [usageDay(DAY, HAIKU, aliceR)]);
    const b = await usageAgent(m, s, 'bob', 'vm-b', [usageDay(DAY, HAIKU, bobR), usageDay(DAY, SONNET, bobR)]);
    await openSession(a, 'sa');
    await openSession(b, 'sb');
    mgrEvent(a.A, 'sa', 1, resultMsg({ modelUsage: { [HAIKU]: aliceM } }));
    mgrEvent(b.A, 'sb', 1, resultMsg({ modelUsage: { [HAIKU]: bobM, [SONNET]: bobM } }));
    await clock.advanceAsync(FIRST_POLL_MS);

    // 先确认两个人的用量都已经在（不筛选时看得到 bob 的），筛选结果才有意义
    await waitUsage(
      s,
      { from: DAY, to: DAY },
      (x) =>
        reportedIs(x.rows, DAY, HAIKU, aliceR) &&
        x.rows.some((r) => r.subAccountId === b.subId && r.model === SONNET && r.reported !== null && r.manager.input === bobM.input) &&
        x.rows.some((r) => r.subAccountId === a.subId && r.manager.input === aliceM.input),
      'alice 和 bob 的用量都在',
    );

    const body = await getUsage(s, { from: DAY, to: DAY, subAccountId: a.subId });
    expect(body.rows.length).toBeGreaterThan(0);
    for (const r of body.rows) {
      expect({ subAccountId: r.subAccountId, subAccountName: r.subAccountName, vmId: r.vmId }).toEqual({ subAccountId: a.subId, subAccountName: 'alice', vmId: a.vmId });
    }
    expect(body.rows).toHaveLength(1);
    expectTotals(body.rows[0]!.manager, aliceM, 'alice 管理端统计');
    expectTotals(body.rows[0]!.reported, aliceR, 'alice VM 上报');

    // 只按子账号分组：每人一行，没选的维度为 null
    const grouped = await getUsage(s, { from: DAY, to: DAY, groupBy: 'subAccount' });
    expect(grouped.rows).toHaveLength(2);
    const ga = rowOf(grouped.rows, (r) => r.subAccountId === a.subId, 'alice 一行');
    expect({ day: ga.day, vmId: ga.vmId, vmName: ga.vmName, model: ga.model, subAccountName: ga.subAccountName }).toEqual({
      day: null,
      vmId: null,
      vmName: null,
      model: null,
      subAccountName: 'alice',
    });
    expectTotals(ga.manager, aliceM, 'alice 合计（管理端）');
    const gb = rowOf(grouped.rows, (r) => r.subAccountId === b.subId, 'bob 一行');
    expectTotals(gb.manager, add(bobM, bobM), 'bob 两个模型合计（管理端）');
    expectTotals(gb.reported, add(bobR, bobR), 'bob 两个模型合计（VM 上报）');
  });
});

describe('usage-report / 用量报表 / 补充：只在后台', () => {
  test('使用端入口上 GET /client/api/usage、/admin/api/usage 都 404（不带凭据、带子账号凭据都一样）；后台没有会话 401；参数不对 400', async () => {
    const { m, s } = await setup(keep);
    await usageAgent(m, s, 'alice', 'vm-a');
    const refresh = await m.login('alice', PASSWORD);
    for (const p of ['/client/api/usage', '/admin/api/usage', `/admin/api/usage?from=${DAY}&to=${DAY}`]) {
      for (const bearer of [undefined, refresh]) {
        const res = await clientRaw(m, p, { method: 'GET', contentType: null, ...(bearer === undefined ? {} : { bearer }) });
        expect(res.status, `${p}${bearer === undefined ? '' : '（带凭据）'}`).toBe(404);
        expect(res.body.toString('utf8')).not.toContain('"rows"');
      }
    }

    const anon = await m.adminRequest('GET', '/admin/api/usage');
    expect(anon.status).toBe(401);
    const okRes = await s.get('/admin/api/usage');
    expect(okRes.status).toBe(200);
    expect(Array.isArray(okRes.body.rows)).toBe(true);

    for (const bad of ['from=2026-13-01', 'to=yesterday', 'groupBy=week', 'groupBy=', 'subAccountId=abc', 'from=2026-12-01&from=2026-12-02', 'unknown=1']) {
      const res = await s.get(`/admin/api/usage?${bad}`);
      expect(res.status, bad).toBe(400);
    }
  });
});
