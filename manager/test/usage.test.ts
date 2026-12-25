// 单元测试：管理端用量（p2-manager 任务 14.4，design.md 决策 14）——result 记账、上报的轮询和存储、报表合并、接口参数。
import path from 'node:path';
import type { AgentUsageDay } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, FAKE_CLOCK_START, makeTempDir } from '../../packages/test-kit/src/index.ts';
import type { FakeClock } from '../../packages/test-kit/src/index.ts';
import { parseUsageQuery } from '../src/admin/api-usage.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store, UsageTotals } from '../src/store/index.ts';
import { cellsOf, MAX_MODEL_NAME, MAX_MODELS_PER_RESULT, recordResult, UNKNOWN_MODEL } from '../src/usage/manager-usage.ts';
import { USAGE_FIRST_POLL_MS, USAGE_POLL_INTERVAL_MS, UsagePoller } from '../src/usage/poller.ts';
import { buildUsageReport, USAGE_DIMENSIONS } from '../src/usage/report.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

const DAY = new Date(FAKE_CLOCK_START).toISOString().slice(0, 10);

function setup() {
  const file = path.join(makeTempDir('usage-unit'), 'deepsea.db');
  const store = openStore(file);
  opened.push(store);
  const clock: FakeClock = createFakeClock();
  const logs: string[] = [];
  const logger = createLogger((l) => logs.push(l));
  let n = 0;
  const vm = (assignedTo: number | null = null, state: 'ready' | 'assigned' | 'destroyed' = assignedTo === null ? 'ready' : 'assigned'): string => {
    n++;
    const id = `vm-00000000000${n.toString(16)}`;
    store.vms.insert({ id, name: `vm-${n}`, cpuCount: 1, memoryMib: 1024, diskGib: 16, state: 'ready', agentTokenHash: null, createdAt: n });
    store.vms.update(id, { state, assignedTo, ...(assignedTo === null ? {} : { assignedUsername: `u${assignedTo}` }) });
    return id;
  };
  const sub = (username: string): number => store.subAccounts.insert({ username, passwordHash: 'x', disabled: false, createdAt: 1 }).id;
  return { store, clock, logs, logger, vm, sub, file };
}

const t = (input: number, output: number, cacheRead: number, cacheWrite: number, costUsd: number | null): UsageTotals => ({ input, output, cacheRead, cacheWrite, costUsd });

describe('cellsOf：一条 result 里要记的各格', () => {
  test('modelUsage 每个模型一格', () => {
    const cells = cellsOf({
      type: 'result',
      modelUsage: {
        a: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUSD: 0.5 },
        b: { inputTokens: 5, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
      },
      usage: { input_tokens: 999 },
    });
    expect(cells).toEqual([
      { model: 'a', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 0.5 },
      { model: 'b', input: 5, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null },
    ]);
  });

  test('没有 modelUsage、它不是对象或是空对象时，用 usage 和 total_cost_usd 记在 unknown', () => {
    const usage = { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 11, cache_creation_input_tokens: 5 };
    const want = [{ model: UNKNOWN_MODEL, input: 7, output: 3, cacheRead: 11, cacheWrite: 5, costUsd: 0.01 }];
    expect(cellsOf({ usage, total_cost_usd: 0.01 })).toEqual(want);
    expect(cellsOf({ usage, total_cost_usd: 0.01, modelUsage: {} })).toEqual(want);
    expect(cellsOf({ usage, total_cost_usd: 0.01, modelUsage: 'x' })).toEqual(want);
    expect(cellsOf({ usage, total_cost_usd: 0.01, modelUsage: [1, 2] })).toEqual(want);
  });

  test('坏数字：token 不是非负安全整数按 0，美元不是有限非负数按 null；全 0 又没有美元的格子不记', () => {
    const cells = cellsOf({
      modelUsage: {
        a: { inputTokens: -1, outputTokens: 1.5, cacheReadInputTokens: '3', cacheCreationInputTokens: 2 ** 60, costUSD: -1 },
        b: { inputTokens: 4, costUSD: Number.POSITIVE_INFINITY },
        c: null,
      },
    });
    expect(cells).toEqual([{ model: 'b', input: 4, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null }]);
    expect(cellsOf({ usage: null })).toEqual([]);
  });

  test('模型名为空记 unknown，过长按码点截断；一条 result 最多记 MAX_MODELS_PER_RESULT 个模型', () => {
    const long = '😀'.repeat(MAX_MODEL_NAME + 5);
    const cells = cellsOf({ modelUsage: { '': { inputTokens: 1 }, [long]: { inputTokens: 2 } } });
    expect(cells.map((c) => c.model)).toEqual([UNKNOWN_MODEL, '😀'.repeat(MAX_MODEL_NAME)]);
    const many = Object.fromEntries(Array.from({ length: MAX_MODELS_PER_RESULT + 3 }, (_, i) => [`m${i}`, { inputTokens: 1 }]));
    expect(cellsOf({ modelUsage: many })).toHaveLength(MAX_MODELS_PER_RESULT);
  });
});

describe('recordResult', () => {
  test('按收到时刻的 UTC 日期、VM 分配给的人累加；没分配和已销毁的记 0；美元一边 null 时取另一边', () => {
    const { store, clock, logger, vm, sub } = setup();
    const alice = sub('alice');
    const a = vm(alice);
    const free = vm();
    const gone = vm(alice, 'destroyed');
    const deps = { store, clock, logger };
    recordResult(deps, a, 's1', 1, { modelUsage: { m: { inputTokens: 1, costUSD: null } } });
    recordResult(deps, a, 's1', 2, { modelUsage: { m: { inputTokens: 2, costUSD: 0.25 } } });
    recordResult(deps, a, 's1', 3, { modelUsage: { m: { inputTokens: 4, costUSD: 0.5 } } });
    recordResult(deps, free, 's1', 1, { modelUsage: { m: { outputTokens: 1 } } });
    recordResult(deps, gone, 's1', 1, { modelUsage: { m: { outputTokens: 2 } } });
    recordResult(deps, 'vm-0000000000ff', 's1', 1, { modelUsage: { m: { outputTokens: 3 } } });
    clock.advance(86_400_000);
    recordResult(deps, a, 's1', 4, { modelUsage: { m: { inputTokens: 8 } } });
    const next = new Date(FAKE_CLOCK_START + 86_400_000).toISOString().slice(0, 10);
    expect(store.usageManager.list({}).map((r) => [r.day, r.subAccountId, r.vmId, r.input, r.output, r.costUsd])).toEqual([
      [DAY, 0, free, 0, 1, null],
      [DAY, 0, gone, 0, 2, null],
      [DAY, 0, 'vm-0000000000ff', 0, 3, null],
      [DAY, alice, a, 7, 0, 0.75],
      [next, alice, a, 8, 0, null],
    ]);
  });

  // 第 1 轮审查 B6
  test('同一（VM、会话）序号不大于已统计到的跳过；别的会话、别的 VM 的同一序号照算；重新打开数据库后仍记得', () => {
    const { store, clock, logger, vm, sub, file } = setup();
    const alice = sub('alice');
    const a = vm(alice);
    const b = vm();
    const deps = { store, clock, logger };
    const msg = { modelUsage: { m: { inputTokens: 1 } } };
    recordResult(deps, a, 's1', 5, msg);
    recordResult(deps, a, 's1', 5, msg);
    recordResult(deps, a, 's1', 4, msg);
    recordResult(deps, a, 's2', 5, msg);
    recordResult(deps, b, 's1', 5, msg);
    const inputs = (s: typeof store): Array<[string, number]> => s.usageManager.list({}).map((r) => [r.vmId, r.input]);
    expect(inputs(store)).toEqual([
      [b, 1],
      [a, 2],
    ]);
    // 另开一个连接，模拟重启后的管理端（内存里什么都没有）
    const again = openStore(file);
    opened.push(again);
    recordResult({ store: again, clock, logger }, a, 's1', 5, msg);
    recordResult({ store: again, clock, logger }, a, 's1', 6, msg);
    expect(inputs(again)).toEqual([
      [b, 1],
      [a, 3],
    ]);
  });
});

describe('UsagePoller', () => {
  function pollerSetup() {
    const s = setup();
    const poller = new UsagePoller({ store: s.store, clock: s.clock, logger: s.logger });
    const calls: string[] = [];
    let reply: () => unknown = () => ({ ok: true, result: { days: [] } });
    poller.attach((async (vmId: string, method: string) => {
      calls.push(`${vmId} ${method}`);
      return reply();
    }) as never);
    return { ...s, poller, calls, setReply: (f: () => unknown) => (reply = f) };
  }
  const day = (d: string, model: string, input: number, costUsd: number | null = null): AgentUsageDay => ({
    day: d,
    model,
    inputTokens: input,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd,
  });

  test('连上 5 分钟后第一次，之后每小时；断开后停；close 后不再取', async () => {
    const { clock, poller, calls, vm } = pollerSetup();
    const a = vm();
    poller.connected(a);
    await clock.advanceAsync(USAGE_FIRST_POLL_MS - 1);
    expect(calls).toHaveLength(0);
    await clock.advanceAsync(1);
    expect(calls).toEqual([`${a} agent.usage`]);
    await clock.advanceAsync(USAGE_POLL_INTERVAL_MS);
    expect(calls).toHaveLength(2);
    poller.disconnected(a);
    await clock.advanceAsync(USAGE_POLL_INTERVAL_MS * 3);
    expect(calls).toHaveLength(2);
    poller.connected(a);
    poller.close();
    await clock.advanceAsync(USAGE_POLL_INTERVAL_MS * 3);
    expect(calls).toHaveLength(2);
  });

  test('上一次还没回来时到点的这次跳过', async () => {
    const { clock, poller, calls, vm, setReply } = pollerSetup();
    const a = vm();
    let release: (v: unknown) => void = () => {};
    setReply(() => new Promise((r) => (release = r)));
    poller.connected(a);
    await clock.advanceAsync(USAGE_FIRST_POLL_MS);
    await clock.advanceAsync(USAGE_POLL_INTERVAL_MS);
    expect(calls).toHaveLength(1);
    release({ ok: true, result: { days: [] } });
    await new Promise((r) => setImmediate(r));
    await clock.advanceAsync(USAGE_POLL_INTERVAL_MS);
    expect(calls).toHaveLength(2);
  });

  test('整格替换、没返回的不动；失败只记日志不改数据', async () => {
    const { store, poller, vm, setReply, logs } = pollerSetup();
    const a = vm();
    setReply(() => ({ ok: true, result: { days: [day('2026-12-01', 'x', 1, 0.1), day('2026-12-02', 'x', 2)] } }));
    expect(await poller.pollNow(a)).toBe(true);
    setReply(() => ({ ok: true, result: { days: [day('2026-12-02', 'x', 5, 0.2)] } }));
    expect(await poller.pollNow(a)).toBe(true);
    const rows = () => store.usageReported.list({}).map((r) => [r.day, r.model, r.input, r.costUsd]);
    expect(rows()).toEqual([
      ['2026-12-01', 'x', 1, 0.1],
      ['2026-12-02', 'x', 5, 0.2],
    ]);
    for (const bad of [{ ok: false, error: 'timeout' }, { ok: false, error: 'rpc', rpc: { code: 'INTERNAL', message: 'm' } }]) {
      setReply(() => bad);
      expect(await poller.pollNow(a)).toBe(false);
    }
    setReply(() => Promise.reject(new Error('boom')));
    expect(await poller.pollNow(a)).toBe(false);
    expect(rows()).toHaveLength(2);
    const failed = logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.event === 'usage_poll_failed');
    expect(failed.map((e) => [e.vmId, e.error])).toEqual([
      [a, 'timeout'],
      [a, 'INTERNAL'],
      [a, 'Error'],
    ]);
  });

  test('模型名过长截断；不存在的 VM 不存', () => {
    const { store, poller, vm } = pollerSetup();
    const a = vm();
    poller.store(a, [day('2026-12-01', 'm'.repeat(MAX_MODEL_NAME + 10), 1)]);
    poller.store('vm-0000000000ff', [day('2026-12-01', 'x', 1)]);
    expect(store.usageReported.list({}).map((r) => [r.vmId, r.model.length])).toEqual([[a, MAX_MODEL_NAME]]);
  });
});

describe('buildUsageReport', () => {
  function reportSetup() {
    const s = setup();
    const alice = s.sub('alice');
    const bob = s.sub('bob');
    const a = s.vm(alice);
    const b = s.vm(bob);
    const free = s.vm();
    const add = (day: string, subAccountId: number, vmId: string, model: string, x: UsageTotals) => s.store.usageManager.add({ day, subAccountId, vmId, model, ...x });
    const rep = (vmId: string, day: string, model: string, x: UsageTotals) => s.store.usageReported.replace(vmId, [{ day, model, ...x }], 1);
    return { ...s, alice, bob, a, b, free, add, rep };
  }
  const all = [...USAGE_DIMENSIONS];

  test('两份数字按四个维度并列：只有一边的行，管理端是全 0、上报是 null；没分配记 null', () => {
    const { store, alice, a, free, add, rep } = reportSetup();
    add('2026-12-01', alice, a, 'x', t(1, 2, 3, 4, 0.1));
    rep(a, '2026-12-01', 'x', t(10, 20, 30, 40, 0.2));
    rep(a, '2026-12-01', 'y', t(5, 0, 0, 0, null));
    add('2026-12-01', 0, free, 'x', t(7, 0, 0, 0, null));
    const rows = buildUsageReport(store, { groupBy: all });
    expect(rows).toEqual([
      { day: '2026-12-01', subAccountId: null, subAccountName: null, vmId: free, vmName: 'vm-3', model: 'x', manager: t(7, 0, 0, 0, null), reported: null },
      { day: '2026-12-01', subAccountId: alice, subAccountName: 'alice', vmId: a, vmName: 'vm-1', model: 'x', manager: t(1, 2, 3, 4, 0.1), reported: t(10, 20, 30, 40, 0.2) },
      { day: '2026-12-01', subAccountId: alice, subAccountName: 'alice', vmId: a, vmName: 'vm-1', model: 'y', manager: t(0, 0, 0, 0, null), reported: t(5, 0, 0, 0, null) },
    ]);
  });

  test('只按模型分组：其余维度为 null，美元有一格是数字就加起来', () => {
    const { store, alice, bob, a, b, add, rep } = reportSetup();
    add('2026-12-01', alice, a, 'x', t(1, 0, 0, 0, null));
    add('2026-12-02', bob, b, 'x', t(2, 0, 0, 0, 0.5));
    rep(a, '2026-12-01', 'x', t(3, 0, 0, 0, null));
    rep(b, '2026-12-01', 'x', t(4, 0, 0, 0, null));
    const rows = buildUsageReport(store, { groupBy: ['model'] });
    expect(rows).toEqual([
      { day: null, subAccountId: null, subAccountName: null, vmId: null, vmName: null, model: 'x', manager: t(3, 0, 0, 0, 0.5), reported: t(7, 0, 0, 0, null) },
    ]);
  });

  test('筛选：日期含两端；按子账号筛选时上报的只取分给他的 VM；按 VM、模型两份都照筛', () => {
    const { store, alice, bob, a, b, add, rep } = reportSetup();
    for (const d of ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']) {
      add(d, alice, a, 'x', t(1, 0, 0, 0, null));
      rep(b, d, 'y', t(1, 0, 0, 0, null));
    }
    const days = buildUsageReport(store, { fromDay: '2026-12-01', toDay: '2026-12-02', groupBy: ['day'] });
    expect(days.map((r) => [r.day, r.manager.input, r.reported?.input])).toEqual([
      ['2026-12-01', 1, 1],
      ['2026-12-02', 1, 1],
    ]);
    expect(buildUsageReport(store, { subAccountId: alice, groupBy: ['subAccount'] }).map((r) => [r.subAccountId, r.manager.input, r.reported])).toEqual([[alice, 4, null]]);
    expect(buildUsageReport(store, { subAccountId: bob, groupBy: ['subAccount'] }).map((r) => [r.subAccountId, r.manager.input, r.reported?.input])).toEqual([[bob, 0, 4]]);
    expect(buildUsageReport(store, { vmId: b, groupBy: ['vm'] }).map((r) => [r.vmId, r.manager.input, r.reported?.input])).toEqual([[b, 0, 4]]);
    expect(buildUsageReport(store, { model: 'x', groupBy: ['model'] }).map((r) => [r.model, r.manager.input, r.reported])).toEqual([['x', 4, null]]);
  });

  test('上报的子账号取 VM 的 assignedTo，VM 销毁后也保留', () => {
    const { store, alice, a, rep } = reportSetup();
    rep(a, '2026-12-01', 'x', t(1, 0, 0, 0, null));
    store.vms.update(a, { state: 'destroyed' });
    expect(buildUsageReport(store, { groupBy: ['subAccount'] }).map((r) => [r.subAccountId, r.subAccountName])).toEqual([[alice, 'alice']]);
  });

  test('子账号删掉后：管理端统计的那份保留 ID、名字为 null；上报的那份随 vms.assigned_to（ON DELETE SET NULL）变成没分配', () => {
    const { store, alice, a, add, rep } = reportSetup();
    add('2026-12-01', alice, a, 'x', t(1, 0, 0, 0, null));
    rep(a, '2026-12-01', 'x', t(2, 0, 0, 0, null));
    store.vms.update(a, { state: 'destroyed' });
    store.subAccounts.delete(alice);
    expect(buildUsageReport(store, { groupBy: ['subAccount'] }).map((r) => [r.subAccountId, r.subAccountName, r.manager.input, r.reported?.input ?? null])).toEqual([
      [null, null, 0, 2],
      [alice, null, 1, null],
    ]);
  });
});

describe('parseUsageQuery', () => {
  const p = (s: string) => parseUsageQuery(new URLSearchParams(s));

  test('默认四个维度都选；各参数照收', () => {
    expect(p('')).toEqual({ groupBy: ['day', 'subAccount', 'vm', 'model'] });
    expect(p('from=2026-12-01&to=2026-12-31&groupBy=vm,model&subAccountId=3&vmId=vm-0123456789ab&model=claude-x')).toEqual({
      fromDay: '2026-12-01',
      toDay: '2026-12-31',
      groupBy: ['vm', 'model'],
      subAccountId: 3,
      vmId: 'vm-0123456789ab',
      model: 'claude-x',
    });
  });

  test.each([
    'from=2026-13-01',
    'from=2026-02-30',
    'to=yesterday',
    'groupBy=',
    'groupBy=week',
    'groupBy=day,day',
    'groupBy=day,',
    'subAccountId=0',
    'subAccountId=abc',
    'subAccountId=99999999999999999',
    'vmId=vm-1',
    'model=',
    `model=${'m'.repeat(MAX_MODEL_NAME + 1)}`,
    'model=a%0Ab',
    'from=2026-12-01&from=2026-12-02',
    'unknown=1',
  ])('不合规：%s', (q) => {
    expect(p(q)).toBeNull();
  });

  test('模型名正好 MAX_MODEL_NAME 个码点可以', () => {
    expect(p(`model=${encodeURIComponent('😀'.repeat(MAX_MODEL_NAME))}`)?.model).toBe('😀'.repeat(MAX_MODEL_NAME));
  });
});
