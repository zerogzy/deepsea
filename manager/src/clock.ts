// 时钟（p2-manager design.md 决策 1）：创建超时、锁定、票据过期、会话期限、健康和用量的轮询、审计清理都经它取时间、定计时器，
// 测试注入 test-kit 的假时钟（fake-clock.ts），不靠真实的等待。

/** 计时器的句柄，只交回给同一个时钟的 clearTimeout。 */
export type TimerHandle = object;

export interface Clock {
  /** 当前时间，毫秒（同 Date.now()）。 */
  now(): number;
  /** ms 毫秒后调一次 fn。 */
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** 真实的时钟。计时器 unref，不拦着进程退出。 */
export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimeout(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};
