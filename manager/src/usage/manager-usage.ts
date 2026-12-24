// 管理端自己统计用量（p2-manager design.md 决策 14；规格 usage-report「管理端自己统计用量」）。
//
// - 来源是审计订阅收到的 result（subscriber 的 onResult）。审计游标只挡住内存里处理过的，重启后可能重收几条，
//   所以按（VM、会话、序号）另记一次：usage_counted 里已统计到的序号不大于它的跳过。
// - 按收到时刻的 UTC 日期归到某一天；子账号取这一刻 VM 分配给的人，没分配（或已销毁、查不到）记 0。
// - modelUsage 里每个模型取 inputTokens、outputTokens、cacheReadInputTokens、cacheCreationInputTokens、costUSD，加到
//   （日期、子账号、VM、模型）这一格上。没有 modelUsage（或它不是对象、一个模型也没有）时，用 usage 的 input_tokens、
//   output_tokens、cache_read_input_tokens、cache_creation_input_tokens 和 total_cost_usd 记在 unknown 那一格上。
// - 不是非负安全整数的 token 数按 0 算，不是有限非负数的美元按没有（null）算；模型名为空的记 unknown，超过
//   MAX_MODEL_NAME 个字符的截断。四类 token 全是 0、又没有美元的那一格不记。
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';

export const UNKNOWN_MODEL = 'unknown';
export const MAX_MODEL_NAME = 128;
/** 一条 result 里最多记几个模型（modelUsage 来自 VM，不让一条消息写出成千上万格）。 */
export const MAX_MODELS_PER_RESULT = 32;

export interface ManagerUsageDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
}

interface Cell {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
}

function asObject(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function count(v: unknown): number {
  return Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : 0;
}

function cost(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function modelName(name: string): string {
  if (name.length === 0) return UNKNOWN_MODEL;
  // 按码点截断，不把代理对切成半个
  return name.length <= MAX_MODEL_NAME ? name : Array.from(name).slice(0, MAX_MODEL_NAME).join('');
}

/** 一条 result 里要记的各格（不含日期、子账号、VM）。 */
export function cellsOf(msg: Record<string, unknown>): Cell[] {
  const modelUsage = asObject(msg.modelUsage);
  const entries = modelUsage === null ? [] : Object.entries(modelUsage).slice(0, MAX_MODELS_PER_RESULT);
  const cells: Cell[] = [];
  if (entries.length > 0) {
    for (const [name, raw] of entries) {
      const u = asObject(raw);
      cells.push({
        model: modelName(name),
        input: count(u?.inputTokens),
        output: count(u?.outputTokens),
        cacheRead: count(u?.cacheReadInputTokens),
        cacheWrite: count(u?.cacheCreationInputTokens),
        costUsd: cost(u?.costUSD),
      });
    }
  } else {
    const u = asObject(msg.usage);
    cells.push({
      model: UNKNOWN_MODEL,
      input: count(u?.input_tokens),
      output: count(u?.output_tokens),
      cacheRead: count(u?.cache_read_input_tokens),
      cacheWrite: count(u?.cache_creation_input_tokens),
      costUsd: cost(msg.total_cost_usd),
    });
  }
  return cells.filter((c) => c.input + c.output + c.cacheRead + c.cacheWrite > 0 || c.costUsd !== null);
}

/**
 * 把会话 sid 里序号为 seq 的一条 result 记进用量（审计订阅的 onResult）。这个（VM、会话）已统计到 seq 或更后面的
 * 就跳过（usage_counted，和累加在同一个事务里写；第 1 轮审查 B6）。
 */
export function recordResult(deps: ManagerUsageDeps, vmId: string, sid: string, seq: number, msg: Record<string, unknown>): void {
  const cells = cellsOf(msg);
  if (cells.length === 0) return;
  const day = new Date(deps.clock.now()).toISOString().slice(0, 10);
  const vm = deps.store.vms.get(vmId);
  const subAccountId = vm === undefined || vm.state === 'destroyed' ? 0 : (vm.assignedTo ?? 0);
  deps.store.usageManager.addOnce(
    vmId,
    sid,
    seq,
    cells.map((c) => ({ day, subAccountId, vmId, ...c })),
  );
}
