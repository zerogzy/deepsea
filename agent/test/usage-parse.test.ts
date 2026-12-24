// 会话记录逐行解析、去重键、去重和价格估算（摘自 orca 后改写的三个文件）。
import { expect, test } from 'vitest';
import { estimateTurnCostUsd, normalizeModelForPricing } from '../src/usage/claude-model-pricing.ts';
import type { TokenTotals } from '../src/usage/claude-model-pricing.ts';
import { buildClaudeUsageDedupeKey } from '../src/usage/claude-usage-dedupe-key.ts';
import { dedupeUsageTurns, parseUsageLine } from '../src/usage/transcript-record-parser.ts';
import type { UsageTurn } from '../src/usage/transcript-record-parser.ts';

function line(fields: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-12-01T10:00:00.000Z',
    requestId: 'req_1',
    message: { id: 'msg_1', model: 'claude-sonnet-4-5-20250929', usage: { input_tokens: 10, output_tokens: 20 } },
    ...fields,
  });
}

function tokens(partial: Partial<TokenTotals>): TokenTotals {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, ...partial };
}

test('解析 assistant 行的四类 token、模型和去重键', () => {
  const turn = parseUsageLine(
    line({
      message: {
        id: 'msg_1',
        model: 'claude-opus-4-6',
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 4,
          cache_creation: { ephemeral_1h_input_tokens: 9 },
        },
      },
    }),
  );
  expect(turn).toEqual({
    dedupeKey: 'msg_1:req_1',
    timestamp: '2026-12-01T10:00:00.000Z',
    model: 'claude-opus-4-6',
    inputTokens: 1,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 4,
    // 1 小时缓存写不超过缓存写总数。
    cacheWrite1hTokens: 4,
  });
});

test('不是 assistant、不是 JSON、没有用量、时间解析不了的行都跳过', () => {
  expect(parseUsageLine(line({ type: 'user' }))).toBeNull();
  expect(parseUsageLine('{"type":"assistant",')).toBeNull();
  expect(parseUsageLine('"assistant"')).toBeNull();
  expect(parseUsageLine('null assistant')).toBeNull();
  expect(parseUsageLine(line({ message: { id: 'm', usage: { input_tokens: 0 } } }))).toBeNull();
  expect(parseUsageLine(line({ message: { id: 'm' } }))).toBeNull();
  expect(parseUsageLine(line({ timestamp: 'not a time' }))).toBeNull();
  expect(parseUsageLine(line({ timestamp: 12345 }))).toBeNull();
});

test('token 数不是非负安全整数的当 0，字段类型不对不抛错', () => {
  const turn = parseUsageLine(
    line({
      requestId: 5,
      uuid: { x: 1 },
      message: { id: ['x'], model: 7, usage: { input_tokens: '100', output_tokens: -5, cache_read_input_tokens: 3, cache_creation_input_tokens: null } },
    }),
  );
  expect(turn).toMatchObject({ dedupeKey: null, model: null, inputTokens: 0, outputTokens: 0, cacheReadTokens: 3, cacheWriteTokens: 0 });
  const odd = parseUsageLine(line({ message: { id: 'm', usage: { input_tokens: 1.5, output_tokens: 2 ** 60, cache_read_input_tokens: 4 } } }));
  expect(odd).toMatchObject({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 4 });
});

test('去重键：message.id + requestId，其次 message.id，再其次 uuid', () => {
  expect(buildClaudeUsageDedupeKey({ message: { id: 'm' }, requestId: 'r', uuid: 'u' })).toBe('m:r');
  expect(buildClaudeUsageDedupeKey({ message: { id: 'm' }, uuid: 'u' })).toBe('msg:m');
  expect(buildClaudeUsageDedupeKey({ message: { id: ' ' }, requestId: 'r', uuid: 'u' })).toBe('uuid:u');
  expect(buildClaudeUsageDedupeKey({})).toBeNull();
});

test('去重：同一个键只留一条、各项取最大，跨几次调用共用 Map；没有键的照收', () => {
  const a: UsageTurn = { dedupeKey: 'k', timestamp: 't', model: null, inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 2, cacheWrite1hTokens: 0 };
  const b: UsageTurn = { ...a, inputTokens: 3, outputTokens: 9 };
  const c: UsageTurn = { ...a, dedupeKey: null };
  const out: UsageTurn[] = [];
  const byKey = new Map<string, UsageTurn>();
  dedupeUsageTurns([a, c], out, byKey);
  dedupeUsageTurns([b, c], out, byKey);
  expect(out).toHaveLength(3);
  expect(out[0]).toMatchObject({ inputTokens: 5, outputTokens: 9 });
  // 输入的对象不被改。
  expect(a.outputTokens).toBe(1);
});

test('模型名归一：带日期、点号、旧式写法都认，价格表里没有的为 null', () => {
  expect(normalizeModelForPricing('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5');
  expect(normalizeModelForPricing('claude-opus-4.6')).toBe('claude-opus-4-6');
  expect(normalizeModelForPricing('claude-3-5-sonnet-20241022')).toBe('claude-sonnet-3-5');
  expect(normalizeModelForPricing('claude-sonnet-4-0')).toBe('claude-sonnet-4');
  expect(normalizeModelForPricing('claude-opus-9-9')).toBeNull();
  expect(normalizeModelForPricing('gpt-4')).toBeNull();
  expect(normalizeModelForPricing(null)).toBeNull();
});

test('估算：四类 token 分别计价，1 小时缓存写按 1 小时价', () => {
  // claude-opus-4-6：输入 5、输出 25、缓存读 0.5、缓存写 6.25、1 小时缓存写 10（每百万 token 美元）。
  const cost = estimateTurnCostUsd(
    'claude-opus-4-6',
    tokens({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 2_000_000, cacheWrite1hTokens: 1_000_000 }),
  );
  expect(cost).toBeCloseTo(5 + 25 + 0.5 + 6.25 + 10, 9);
  expect(estimateTurnCostUsd('claude-opus-9-9', tokens({ inputTokens: 1 }))).toBeNull();
  expect(estimateTurnCostUsd(null, tokens({ inputTokens: 1 }))).toBeNull();
});

test('估算：提示部分超过长上下文门槛的整条按长上下文价，等于门槛的按标准价', () => {
  // claude-sonnet-4-5 门槛 200000：标准输入 3、输出 15；长上下文输入 6、输出 22.5。
  const over = estimateTurnCostUsd('claude-sonnet-4-5', tokens({ inputTokens: 100_000, cacheReadTokens: 100_001, outputTokens: 1_000 }));
  expect(over).toBeCloseTo((100_000 * 6 + 100_001 * 0.6 + 1_000 * 22.5) / 1_000_000, 12);
  const at = estimateTurnCostUsd('claude-sonnet-4-5', tokens({ inputTokens: 200_000, outputTokens: 1_000 }));
  expect(at).toBeCloseTo((200_000 * 3 + 1_000 * 15) / 1_000_000, 12);
  // 没有长上下文价的模型一律标准价。
  const sonnet46 = estimateTurnCostUsd('claude-sonnet-4-6', tokens({ inputTokens: 500_000 }));
  expect(sonnet46).toBeCloseTo(1.5, 12);
});
