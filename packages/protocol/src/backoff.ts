// 重连退避（规格 agent-connection「断线后按退避自动重连」）：从 1 秒开始，每次失败加倍，最长 30 秒，加随机抖动。
// 连接成功后由调用方把失败次数清零。

export interface BackoffOptions {
  /** 第一次重连的基准间隔，默认 1000。 */
  initialMs: number;
  /** 间隔上限，默认 30000。抖动之后也不超过它。 */
  maxMs: number;
  /** 抖动比例，默认 0.2：实际间隔在基准的 [1 - 0.2, 1 + 0.2] 倍之间均匀分布。 */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { initialMs: 1000, maxMs: 30_000, jitter: 0.2 };

/**
 * 第 attempt 次失败之后（从 0 数起）应等待的毫秒数。random 返回 [0, 1)，测试里可以换成固定值。
 * 基准是 initialMs × 2^attempt，封顶 maxMs；乘上抖动后再封顶 maxMs，并且不小于 0。
 */
export function backoffDelay(attempt: number, options: BackoffOptions = DEFAULT_BACKOFF, random: () => number = Math.random): number {
  const n = Number.isSafeInteger(attempt) && attempt > 0 ? Math.min(attempt, 30) : 0;
  const base = Math.min(options.maxMs, options.initialMs * 2 ** n);
  const factor = 1 - options.jitter + 2 * options.jitter * random();
  return Math.max(0, Math.min(options.maxMs, Math.round(base * factor)));
}
