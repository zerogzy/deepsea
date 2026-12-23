// 场景测试（桥接集成层）：desktop-client「不显示 Claude 账号信息和额度」的额度部分、「花费和 token 统计」的数据来源
// （p1c design.md 决策 5、10、14，tasks 12.1）。界面上的额度提示、统计页在 exec-cli.ui.test.ts、exec-stats.ui.test.ts。
//
// 造数据：
// - claude 用回放：single（一轮，带一条 status 为 allowed、有 resetsAt 和用量的 rate_limit_event）；
//   故障脚本 quota-rejected（基于 single，rate_limit_event 改成 rejected、带 resetsAt，依据见 faults/README.md）；
// - 直接构造 SessionBridge（bridgeEnv），断言它发出的 ev；
// - 重置时间和用量从录制里读：rate_limit_event 里所有 resetsAt 的值都不能出现在任何 ev 里。
import { expect, test } from 'vitest';
import { loadFaultScript } from '../../../../packages/test-kit/src/index.ts';
import { bridgeEnv, evType, FAST_QUIET_MS } from './chat-bridge.ts';
import type { BridgeCase } from './chat-bridge.ts';
import { allEmitted, expectReplayClean, outs, recording, results } from './chat-recording.ts';
import type { Json, TrackedReplay } from './chat-recording.ts';
import { findDeep, valuesOfKey } from './exec-fixtures.ts';

const env = bridgeEnv();

const isQuota = (ev: Json): boolean => ev.type === 'notice' && ev.kind === 'quota';

/** 回放实际吐出的唯一一条 rate_limit_event（故障在吐出时注入），以及它里面所有 resetsAt 的值。 */
function rateLimitEvent(replay: TrackedReplay): { event: Json; resets: number[] } {
  const lines = allEmitted(replay, (o) => o.type === 'rate_limit_event');
  expect(lines.length).toBe(1);
  const event = lines[0]!.obj;
  const resets = valuesOfKey(event, 'resetsAt').filter((v): v is number => typeof v === 'number');
  expect(resets.length).toBeGreaterThan(0);
  return { event, resets };
}

/** 桥接发出的所有 ev（序列化后）里都没有额度用量和重置时间。 */
function expectNoQuotaData(c: BridgeCase, resets: number[]): void {
  const all = JSON.stringify(c.out.map((o) => o.ev));
  for (const r of resets) {
    expect(all).not.toContain(String(r));
    // 毫秒形式的重置时间同样不行
    expect(all).not.toContain(String(r * 1000));
  }
  expect(all).not.toContain('resetsAt');
  expect(all).not.toContain('utilization');
  expect(all).not.toContain('rate_limit');
  expect(all).not.toContain('rateLimit');
}

// ---------- 不显示 Claude 账号信息和额度 ----------

test('不显示 Claude 账号信息和额度 / 收到额度事件：状态不是 rejected 时不发 quota，ev 里没有额度用量和重置时间', async () => {
  const script = recording('single');
  expect(outs(script).filter((l) => l.obj.type === 'rate_limit_event').length).toBe(1);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');

  const { event, resets } = rateLimitEvent(c.replay);
  // 录制的形态：status 是 allowed，带用量（unifiedWindows 里的 utilization）
  expect(event.rate_limit_info.status).toBe('allowed');
  expect(valuesOfKey(event, 'utilization').length).toBeGreaterThan(0);
  expect(c.evs().filter(isQuota)).toEqual([]);
  expectNoQuotaData(c, resets);
  expectReplayClean(c.replay);
});

test('不显示 Claude 账号信息和额度 / 额度用完：rate_limit_event 为 rejected 时发一条 notice quota，ev 里没有重置时间', async () => {
  const script = loadFaultScript('quota-rejected');
  // 故障脚本的形态：把 rate_limit_event 换成 rejected、带 resetsAt
  const fault = script.faults.find((f) => f.kind === 'replace' && f.with === 'rate_limit_rejected');
  expect(fault).toBeDefined();
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  const notice = await c.waitEv(isQuota, ' notice quota');
  await c.waitEv(evType('end'), ' end');

  // 回放实际吐出的：status 是 rejected，resetsAt 是故障给的值
  const { event, resets } = rateLimitEvent(c.replay);
  expect(event.rate_limit_info.status).toBe('rejected');
  expect(resets).toContain((fault as { resetsAt: number }).resetsAt);
  expect(notice.ev).toEqual({ type: 'notice', kind: 'quota' });
  expect(c.evs().filter(isQuota).length).toBe(1);
  expectNoQuotaData(c, resets);
  expectReplayClean(c.replay);
});

// ---------- 花费和 token 统计 ----------

test('花费和 token 统计 / 一轮之后的统计：一轮的 ev 带 result 里按模型的四类 token 和花费（modelUsage[M]）', async () => {
  const script = recording('single');
  const [result] = results(script);
  expect(results(script).length).toBe(1);
  // 录制的形态：只有一个模型，四类 token 和 costUSD 都是数字，costUSD 等于 total_cost_usd
  const modelUsage = result!.obj.modelUsage as Record<string, Json>;
  const models = Object.keys(modelUsage);
  expect(models.length).toBe(1);
  const m = models[0]!;
  const mu = modelUsage[m]!;
  for (const k of ['inputTokens', 'outputTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens', 'costUSD']) expect(typeof mu[k]).toBe('number');
  expect(mu.costUSD).toBe(result!.obj.total_cost_usd);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');

  const evs = c.evs();
  // 每轮的花费：取 total_cost_usd
  expect(evs.some((ev) => ev.cost === result!.obj.total_cost_usd)).toBe(true);
  // 统计用的按模型数据：某条 ev 里有以模型 M 为键的一项，里面有 a、b、c、d 四类 token 和花费 x
  // （字段名不限定：界面按 design.md 决策 10 取 modelUsage[*]，桥接可以原样转发也可以改名）
  const want = [mu.inputTokens, mu.outputTokens, mu.cacheCreationInputTokens, mu.cacheReadInputTokens, mu.costUSD] as number[];
  const perModel = findDeep(evs, (o) => {
    const x = o[m];
    if (x === null || typeof x !== 'object') return false;
    const nums = Object.values(x as Json).filter((v) => typeof v === 'number');
    return want.every((n) => nums.includes(n));
  });
  expect(perModel, `ev 里没有模型 ${m} 的四类 token 和花费：${JSON.stringify(evs.filter((e) => e.type === 'usage' || e.type === 'result'))}`).toBeDefined();
  expectReplayClean(c.replay);
});
