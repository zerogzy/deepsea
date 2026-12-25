// usage-report（管理端这一侧）场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、协议包、审计场景的模拟中转端
// （audit-log/helpers.ts 的 MgrResponder、mgrEvent）和用量的接口类型，不依赖用量的实现。
//
// 约定（p2-manager tasks.md 14.2 交给主代理实现时照这个）：
// - 管理端统计的来源是审计订阅（cid mgr）收到的 result，按收到时刻（管理端时钟）的 UTC 日期归到某一天；用假时钟，
//   日期固定为 FAKE_CLOCK_START 那一天（DAY）。
// - tm.app.usage 是 manager/src/usage/poller.ts 的 UsagePoller（pollNow(vmId) 立即取一次，返回是否存下）；管理端在中转端
//   连上 5 分钟后第一次以 cid mgr 调 agent.usage，之后每小时一次。
// - 报表 GET /admin/api/usage?from&to&groupBy&subAccountId&vmId&model，回 {rows, columns:{manager, reported}}；每行
//   {day, subAccountId, subAccountName, vmId, vmName, model, manager:{input,output,cacheRead,cacheWrite,costUsd}, reported: 同形状|null}。
import type { AgentUsageDay } from '@deepsea/protocol';
import { expect } from 'vitest';
import { createFakeClock, FAKE_CLOCK_START, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, ConnectOptions, FakeClock, TestManager } from '../../../../packages/test-kit/src/index.ts';
import type { UsagePoller } from '../../../src/usage/poller.ts';
import { MgrResponder, PASSWORD } from '../audit-log/helpers.ts';
import type { SubCtx } from '../audit-log/helpers.ts';
import { mustConnectAgent, mustConnectClient, sleep, subWithVmAs } from '../helpers.ts';

export { PASSWORD };

/** 假时钟起点那一天（UTC）：管理端统计的 result 都归到这一天。 */
export const DAY = new Date(FAKE_CLOCK_START).toISOString().slice(0, 10);
/** 等管理端把一条 result 记进用量、或把一次 agent.usage 的结果存下，再从报表里看到的期限。 */
export const USAGE_WAIT_MS = 3_000;
/** 等管理端发出 agent.usage 请求的期限。 */
export const REQUEST_WAIT_MS = 3_000;
/** 第一次取中转端上报的用量：连上 5 分钟后（design.md 决策 14）。 */
export const FIRST_POLL_MS = 5 * 60 * 1000;
/** 之后每小时一次。 */
export const POLL_INTERVAL_MS = 60 * 60 * 1000;
const POLL_MS = 20;

/** 报表里的一格数字。 */
export interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
}

export interface Row {
  day: string | null;
  subAccountId: number | null;
  subAccountName: string | null;
  vmId: string | null;
  vmName: string | null;
  model: string | null;
  manager: Totals;
  reported: Totals | null;
}

export interface UsageBody {
  rows: Row[];
  columns: { manager: string; reported: string };
}

export const totals = (input: number, output: number, cacheRead: number, cacheWrite: number, costUsd: number | null): Totals => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  costUsd,
});

/** 没有任何数字的一格（只有上报、管理端没统计到的行，manager 是这个）。 */
export const ZERO: Totals = totals(0, 0, 0, 0, null);

/** 断言一格数字：token 数精确相等，美元按浮点近似（加法会有舍入），null 必须是 null。 */
export function expectTotals(actual: Totals | null | undefined, expected: Totals, what: string): void {
  expect(actual, what).not.toBeNull();
  expect(actual, what).toBeDefined();
  const a = actual!;
  expect({ input: a.input, output: a.output, cacheRead: a.cacheRead, cacheWrite: a.cacheWrite }, what).toEqual({
    input: expected.input,
    output: expected.output,
    cacheRead: expected.cacheRead,
    cacheWrite: expected.cacheWrite,
  });
  if (expected.costUsd === null) expect(a.costUsd, `${what}.costUsd`).toBeNull();
  else {
    expect(typeof a.costUsd, `${what}.costUsd`).toBe('number');
    expect(a.costUsd as number, `${what}.costUsd`).toBeCloseTo(expected.costUsd, 9);
  }
}

/** 中转端上报的一格（agent.usage 结果的一项）。 */
export function usageDay(day: string, model: string, t: Totals): AgentUsageDay {
  return { day, model, inputTokens: t.input, outputTokens: t.output, cacheReadTokens: t.cacheRead, cacheWriteTokens: t.cacheWrite, costUsd: t.costUsd };
}

/** claude 的 result 里 modelUsage 的一项（字段照 claude 2.1.330 的 SDK 输出）。 */
export function modelUsageEntry(t: Totals): Record<string, unknown> {
  return {
    inputTokens: t.input,
    outputTokens: t.output,
    cacheReadInputTokens: t.cacheRead,
    cacheCreationInputTokens: t.cacheWrite,
    webSearchRequests: 0,
    costUSD: t.costUsd,
    contextWindow: 200000,
    maxOutputTokens: 32000,
  };
}

/**
 * 一条 result 消息。给了 modelUsage 时带上它（usage、total_cost_usd 取各模型之和，和真实 claude 一致）；
 * 没给时只有 usage 和 total_cost_usd（取 fallback）。
 */
export function resultMsg(opts: { modelUsage?: Record<string, Totals>; fallback?: Totals }): Record<string, unknown> {
  const sum = (pick: (t: Totals) => number): number => Object.values(opts.modelUsage ?? {}).reduce((s, t) => s + pick(t), 0);
  const base = opts.fallback ?? totals(sum((t) => t.input), sum((t) => t.output), sum((t) => t.cacheRead), sum((t) => t.cacheWrite), sum((t) => t.costUsd ?? 0));
  const msg: Record<string, unknown> = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1200,
    duration_api_ms: 1100,
    num_turns: 1,
    result: 'ok',
    session_id: '00000000-0000-4000-8000-000000000001',
    total_cost_usd: base.costUsd,
    usage: {
      input_tokens: base.input,
      output_tokens: base.output,
      cache_read_input_tokens: base.cacheRead,
      cache_creation_input_tokens: base.cacheWrite,
    },
  };
  if (opts.modelUsage !== undefined) msg.modelUsage = Object.fromEntries(Object.entries(opts.modelUsage).map(([k, t]) => [k, modelUsageEntry(t)]));
  return msg;
}

export interface Env {
  m: TestManager;
  s: AdminClient;
  clock: FakeClock;
}

/** 起测试管理端（假时钟）并登录后台。setTm 把管理端交给测试文件的 afterEach 去停。 */
export async function setup(setTm: (m: TestManager) => void): Promise<Env> {
  const clock = createFakeClock();
  const m = await startTestManager({ clock });
  setTm(m);
  return { m, s: await m.adminSession(), clock };
}

/**
 * 建子账号和分给它的 VM，接上原始中转端（审计订阅由 MgrResponder 回；agent.usage 按 answerUsage：给一份结果就由测试工具
 * 自动回，false 时测试自己读、自己回），等管理端登记上线，子账号连上使用端入口。
 */
export async function usageAgent(m: TestManager, s: AdminClient, username: string, vmName: string, answerUsage: AgentUsageDay[] | false = []): Promise<SubCtx> {
  const x = await subWithVmAs(m, s, username, PASSWORD, vmName);
  const online = m.waitForLog('agent_online', (e) => e.agentId === x.vmId);
  const opts: ConnectOptions = { answerAudit: false, answerUsage };
  const A = await mustConnectAgent(m, x.agentToken, opts);
  const mgr = new MgrResponder(A);
  await online;
  const c = await mustConnectClient(m, await m.loginTicket(username, PASSWORD));
  return { ...x, A, mgr, c };
}

/** tm.app.usage；还没接进 startManager 时抛错（测试因此失败，而不是空过）。 */
export function pollerOf(m: TestManager): UsagePoller {
  const p = (m.app as unknown as { usage?: UsagePoller }).usage;
  if (p === undefined || p === null) throw new Error('tm.app.usage 不存在：用量轮询还没有接进 startManager');
  return p;
}

function qs(query: Record<string, string | number>): string {
  const q = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  return q === '' ? '' : `?${q}`;
}

/** GET /admin/api/usage?<query>，断言 200，返回 body。 */
export async function getUsage(s: AdminClient, query: Record<string, string | number>): Promise<UsageBody> {
  const res: AdminHttpResponse = await s.get(`/admin/api/usage${qs(query)}`);
  expect(res.status, `GET usage${qs(query)}（error=${String(res.body?.error)}）`).toBe(200);
  return res.body as UsageBody;
}

/** 轮询报表，直到回 200 且 pred 成立，返回那次的 body；超时报错（带最后一次的状态和行）。 */
export async function waitUsage(
  s: AdminClient,
  query: Record<string, string | number>,
  pred: (b: UsageBody) => boolean,
  what: string,
  timeoutMs = USAGE_WAIT_MS,
): Promise<UsageBody> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res: AdminHttpResponse = await s.get(`/admin/api/usage${qs(query)}`);
    if (res.status === 200 && Array.isArray(res.body?.rows) && pred(res.body as UsageBody)) return res.body as UsageBody;
    if (Date.now() > deadline) {
      throw new Error(`报表里没有等到：${what}（${timeoutMs} 毫秒内；最后一次 ${res.status}：${JSON.stringify(res.body).slice(0, 800)}）`);
    }
    await sleep(POLL_MS);
  }
}

/** 找某个模型的行（只认一行；没有或多于一行时让测试失败）。 */
export function rowOf(rows: Row[], pred: (r: Row) => boolean, what: string): Row {
  const hits = rows.filter(pred);
  expect(hits.length, `${what}：应正好一行，实际 ${JSON.stringify(rows)}`).toBe(1);
  return hits[0]!;
}

/** 两格相加（美元：有一边是数字就加起来）。 */
export function add(a: Totals, b: Totals): Totals {
  return totals(
    a.input + b.input,
    a.output + b.output,
    a.cacheRead + b.cacheRead,
    a.cacheWrite + b.cacheWrite,
    a.costUsd === null && b.costUsd === null ? null : (a.costUsd ?? 0) + (b.costUsd ?? 0),
  );
}
