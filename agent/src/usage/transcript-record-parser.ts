// 摘自 orca src/main/claude-usage/transcript-record-parser.ts @ cb8c17e9（MIT）
// 改动：只留逐行解析（parseClaudeUsageSourceRecord）和去重（dedupeClaudeUsageTurns）；断点续读、文件快照、
// cwd/gitBranch/sessionId 这些本仓库不用的字段去掉；token 数不是非负安全整数的当 0（VM 里的文件谁都能写，
// 不让一行坏数据把汇总变成 NaN、负数或小数，协议的 agent.usage 只收整数）；时间解析不了的行跳过；去重改成可以跨文件累积（Map 由调用方持有）。
// 代码风格改成本仓库的。
import { buildClaudeUsageDedupeKey } from './claude-usage-dedupe-key.ts';

/** 会话记录里的一条回应（去重之前）。 */
export interface UsageTurn {
  dedupeKey: string | null;
  /** 记录里的 ISO 时间（已确认能解析）。 */
  timestamp: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
}

interface ClaudeUsageSourceRecord {
  type?: unknown;
  timestamp?: unknown;
  requestId?: unknown;
  /** Stable row id when present; preserved across fork-copied history. */
  uuid?: unknown;
  message?: unknown;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function tokenCount(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** 一行会话记录里的用量；不是带用量的 assistant 行时为 null。 */
export function parseUsageLine(line: string): UsageTurn | null {
  // Skip large user/tool-result payloads before parsing; only assistant records carry usage.
  // Assumes serializers spell ASCII `assistant` literally; parsed.type remains authoritative.
  if (!line.includes('assistant')) return null;
  let parsed: ClaudeUsageSourceRecord | null;
  try {
    parsed = asObject(JSON.parse(line));
  } catch {
    return null;
  }
  if (parsed === null || parsed.type !== 'assistant') return null;
  const timestamp = parsed.timestamp;
  if (typeof timestamp !== 'string' || Number.isNaN(Date.parse(timestamp))) return null;

  const message = asObject(parsed.message);
  const usage = asObject(message?.usage);
  const inputTokens = tokenCount(usage?.input_tokens);
  const outputTokens = tokenCount(usage?.output_tokens);
  const cacheReadTokens = tokenCount(usage?.cache_read_input_tokens);
  const cacheWriteTokens = tokenCount(usage?.cache_creation_input_tokens);
  // Keep the implied 5m remainder nonnegative on partial rows.
  const cacheWrite1hTokens = Math.min(tokenCount(asObject(usage?.cache_creation)?.ephemeral_1h_input_tokens), cacheWriteTokens);
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) return null;

  return {
    // Forks rewrite sessionId; message IDs and UUID fallbacks preserve ownership across files.
    dedupeKey: buildClaudeUsageDedupeKey({
      uuid: stringOrNull(parsed.uuid),
      requestId: stringOrNull(parsed.requestId),
      message: { id: stringOrNull(message?.id) },
    }),
    timestamp,
    model: stringOrNull(message?.model),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
  };
}

/**
 * 把 turns 并进 out：同一个 dedupeKey 的只留第一条，各项 token 取最大（流式写出的后几行用量更全）；没有键的照收。
 * byKey 记着 out 里带键的那条，跨文件去重时由调用方在几次调用之间共用。
 */
export function dedupeUsageTurns(turns: readonly UsageTurn[], out: UsageTurn[], byKey: Map<string, UsageTurn>): void {
  for (const turn of turns) {
    if (turn.dedupeKey === null) {
      out.push(turn);
      continue;
    }
    const existing = byKey.get(turn.dedupeKey);
    if (existing === undefined) {
      const copy = { ...turn };
      byKey.set(turn.dedupeKey, copy);
      out.push(copy);
      continue;
    }
    // Later streaming rows can contain more complete usage for the same turn.
    existing.inputTokens = Math.max(existing.inputTokens, turn.inputTokens);
    existing.outputTokens = Math.max(existing.outputTokens, turn.outputTokens);
    existing.cacheReadTokens = Math.max(existing.cacheReadTokens, turn.cacheReadTokens);
    existing.cacheWriteTokens = Math.max(existing.cacheWriteTokens, turn.cacheWriteTokens);
    existing.cacheWrite1hTokens = Math.max(existing.cacheWrite1hTokens, turn.cacheWrite1hTokens);
  }
}
