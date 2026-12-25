// 场景测试：usage-report / 中转端上报的用量（中转端这一侧）
// 依据：openspec/changes/p2-manager/specs/usage-report/spec.md「中转端上报的用量」的"扫到 exec 里跑的 claude"（agent.usage 的
// 结果里包含它；"管理端自己统计的那份里没有"在 manager/test/scenarios/usage-report/report.int.test.ts）、"同一条记录出现两次"。
// design.md「### 14. 用量」（扫 <配置目录>/projects 下全部 *.jsonl；按（UTC 日期、模型）汇总四类 token；同一条回应
// （message.id + requestId）只算一次；价格表里没有的模型 costUsd 为 null；只返回最近 400 天）、决策 9（agent.* 只以 cid mgr 调）。
//
// 中转端用 startTestAgent 整体起来，连测试自己的最小"管理端"（session-idle-reclaim/helpers.ts 的 setupDirect），
// 测试站在管理端的位置以 cid mgr 发 agent.usage。会话记录放在 TestAgent.claudeConfigDir/projects/<目录>/<对话 ID>.jsonl。
//
// 会话记录来自 packages/test-kit/fixtures/transcripts/（开发 VM 上 claude 2.1.330 真实录下、脱敏）。改动和理由：
// - 时间戳的日期部分换成今天（UTC），时刻不变：录制在 2026-12-22，原样放进去，过了 400 天就会被"只返回最近 400 天"滤掉；
// - "exec 里跑的 claude -p"：基于 bg-after.jsonl，把 entrypoint 从 sdk-ts 改成 sdk-cli（claude -p 写下的会话记录就是这个值，
//   其余格式相同）；没有经过任何会话（中转端没起过 claude 会话）。
// 期望值一律从会话记录里算（按 message.id + requestId 去重后求和），不手抄。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESERVED_CID } from '@deepsea/protocol';
import type { AgentUsageDay } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups } from '../agent-connection/helpers.ts';
import { rpc, setupDirect } from '../session-idle-reclaim/helpers.ts';
import type { DirectEnv } from '../session-idle-reclaim/helpers.ts';

/** agent.usage 一次扫描的期限（几份小文件）。 */
const USAGE_RPC_MS = 10_000;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRANSCRIPTS_DIR = path.resolve(HERE, '..', '..', '..', '..', 'packages', 'test-kit', 'fixtures', 'transcripts');
const MODEL = 'claude-haiku-5-5';

type Entry = Record<string, any>;

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 今天（UTC）的 YYYY-MM-DD。 */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** 读一份录下的会话记录，时间戳的日期部分换成 day（时刻不变）。 */
function transcript(name: string, day = todayUtc()): Entry[] {
  return readFileSync(path.join(TRANSCRIPTS_DIR, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const e = JSON.parse(l) as Entry;
      if (typeof e.timestamp === 'string') e.timestamp = `${day}${e.timestamp.slice(10)}`;
      return e;
    });
}

const sessionIdOf = (entries: Entry[]): string => {
  const ids = new Set(entries.map((e) => e.sessionId).filter((x): x is string => typeof x === 'string'));
  if (ids.size !== 1) throw new Error(`transcript has ${ids.size} session ids`);
  return [...ids][0]!;
};

/** 按 claude 的布局放进配置目录：projects/<目录>/<对话 ID>.jsonl。返回文件路径。 */
function place(env: DirectEnv, projectDir: string, entries: Entry[], fileName = `${sessionIdOf(entries)}.jsonl`): string {
  const dir = path.join(env.agent.claudeConfigDir, 'projects', projectDir);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, fileName);
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

interface Sum {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

const keyOf = (e: Entry): string => `${String(e.message?.id)}:${String(e.requestId)}`;
const assistants = (entries: Entry[]): Entry[] => entries.filter((e) => e.type === 'assistant' && e.message?.usage !== undefined);

/** 几份会话记录里的 assistant 回应，按 message.id + requestId 去重后四类 token 的和。 */
function expectedSum(...files: Entry[][]): Sum {
  const seen = new Map<string, Entry>();
  for (const e of files.flatMap(assistants)) if (!seen.has(keyOf(e))) seen.set(keyOf(e), e);
  const out: Sum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const e of seen.values()) {
    const u = e.message.usage;
    out.inputTokens += u.input_tokens ?? 0;
    out.outputTokens += u.output_tokens ?? 0;
    out.cacheReadTokens += u.cache_read_input_tokens ?? 0;
    out.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
  }
  return out;
}

/** 不去重直接求和（用来确认去重确实有东西可去）。 */
function naiveSum(...files: Entry[][]): Sum {
  const out: Sum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const e of files.flatMap(assistants)) {
    const u = e.message.usage;
    out.inputTokens += u.input_tokens ?? 0;
    out.outputTokens += u.output_tokens ?? 0;
    out.cacheReadTokens += u.cache_read_input_tokens ?? 0;
    out.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
  }
  return out;
}

async function setup(): Promise<DirectEnv> {
  return setupDirect(cleanups, { claude: loadRecording('single') });
}

/** 以 cid mgr 调一次 agent.usage，断言成功，返回 days。 */
async function usage(env: DirectEnv): Promise<AgentUsageDay[]> {
  const res = await rpc(env.link, RESERVED_CID, 'agent.usage', {}, USAGE_RPC_MS);
  expect(res.error, `agent.usage failed: ${JSON.stringify(res.error)}`).toBeUndefined();
  expect(Array.isArray(res.result?.days), `agent.usage result: ${JSON.stringify(res.result)}`).toBe(true);
  return res.result.days as AgentUsageDay[];
}

/** 结果里某一天、某个模型的那一项（只认一项）。 */
function dayOf(days: AgentUsageDay[], day: string, model: string): AgentUsageDay {
  const hits = days.filter((d) => d.day === day && d.model === model);
  expect(hits.length, `${day} ${model}：应正好一项，实际 ${JSON.stringify(days)}`).toBe(1);
  return hits[0]!;
}

const tokensOf = (d: AgentUsageDay): Sum => ({ inputTokens: d.inputTokens, outputTokens: d.outputTokens, cacheReadTokens: d.cacheReadTokens, cacheWriteTokens: d.cacheWriteTokens });

describe('usage-report / 中转端上报的用量 / 扫到 exec 里跑的 claude', () => {
  test('VM 里有一段 claude -p 留下的会话记录（没有经过任何会话事件）：agent.usage 的结果里有它今天、claude-haiku-5-5 的四类 token，美元是正数', async () => {
    const env = await setup();
    const day = todayUtc();
    const entries = transcript('bg-after', day).map((e) => (e.entrypoint === undefined ? e : { ...e, entrypoint: 'sdk-cli' }));
    // 前提：改过之后是 claude -p 的样子，且有几条带 usage 的 assistant 回应
    expect(entries.filter((e) => e.entrypoint !== undefined).every((e) => e.entrypoint === 'sdk-cli')).toBe(true);
    expect(assistants(entries).length).toBeGreaterThanOrEqual(2);
    place(env, '-home-deepsea-work', entries);

    const days = await usage(env);
    // 中转端没起过 claude 会话：这些数字只能来自扫会话记录
    expect(env.agent.claudes).toHaveLength(0);
    const d = dayOf(days, day, MODEL);
    expect(tokensOf(d)).toEqual(expectedSum(entries));
    expect(typeof d.costUsd).toBe('number');
    expect(d.costUsd as number).toBeGreaterThan(0);
    expect(days).toHaveLength(1);
  });

  test('补充（决策 14）：只返回最近 400 天：401 天前的记录不在结果里，399 天前的在', async () => {
    const env = await setup();
    const dayAgo = (n: number): string => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const old = transcript('thinking', dayAgo(401));
    const recent = transcript('midturn', dayAgo(399));
    place(env, '-home-deepsea-old', old);
    place(env, '-home-deepsea-recent', recent);

    const days = await usage(env);
    expect(days.filter((d) => d.day === dayAgo(401))).toEqual([]);
    expect(tokensOf(dayOf(days, dayAgo(399), MODEL))).toEqual(expectedSum(recent));
  });
});

describe('usage-report / 中转端上报的用量 / 同一条记录出现两次', () => {
  test('同一条 assistant 回应接续写了两遍（midturn 里原本就有分块重复的一条，文件末尾再把最后一条回应原样接续写一遍）：agent.usage 只算一次', async () => {
    const env = await setup();
    const day = todayUtc();
    const base = transcript('midturn', day);
    const last = assistants(base).at(-1)!;
    const entries = [...base, { ...last }];
    // 前提：确实有同一个 message.id + requestId 出现多次，不去重的和比去重的大
    const keys = assistants(entries).map(keyOf);
    expect(new Set(keys).size).toBeLessThan(keys.length);
    expect(naiveSum(entries).outputTokens).toBeGreaterThan(expectedSum(entries).outputTokens);
    place(env, '-home-deepsea-work', entries);

    const days = await usage(env);
    expect(tokensOf(dayOf(days, day, MODEL))).toEqual(expectedSum(entries));
  });

  test('fork 复制：fork-1.jsonl、fork-2.jsonl 两个文件里有同一条回应（msg_REDACTED_29）：agent.usage 只算一次', async () => {
    const env = await setup();
    const day = todayUtc();
    const f1 = transcript('fork-1', day);
    const f2 = transcript('fork-2', day);
    // 前提：两个文件确实有相同 message.id + requestId 的回应，文件名（对话 ID）不同
    const shared = assistants(f1)
      .map(keyOf)
      .filter((k) => assistants(f2).map(keyOf).includes(k));
    expect(shared.length).toBeGreaterThanOrEqual(1);
    expect(sessionIdOf(f1)).not.toBe(sessionIdOf(f2));
    place(env, '-home-deepsea-work', f1);
    place(env, '-home-deepsea-work', f2);

    const both = await usage(env);
    const d = dayOf(both, day, MODEL);
    expect(tokensOf(d)).toEqual(expectedSum(f1, f2));
    expect(tokensOf(d)).not.toEqual(naiveSum(f1, f2));
    expect(typeof d.costUsd).toBe('number');
  });
});
