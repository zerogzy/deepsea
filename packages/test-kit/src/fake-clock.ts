// 假时钟（p2-manager design.md 决策 18）：实现管理端的 Clock（manager/src/clock.ts），时间只在测试调 advance 时前进。
//
//   const clock = createFakeClock();          // 起点默认 2026-12-24T00:00:00Z
//   startTestManager({ clock });
//   clock.advance(15 * 60_000);               // 依次执行到期的计时器
//   await clock.advanceAsync(60_000);         // 同上，每执行一个计时器后让出事件循环，回调里的 await 能走完
//
// 到期顺序：按到期时刻，同一时刻按登记顺序。回调里新登记的计时器，到期时刻在这次 advance 的终点之内的，这次也执行。
// 执行某个计时器时 now() 等于它的到期时刻，全部执行完后 now() 等于终点。
// setTimeout 的时长超过 2^31-1 毫秒时抛错（真的 setTimeout 会改成 1 毫秒立刻触发）。
import type { Clock, TimerHandle } from '../../../manager/src/clock.ts';

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

export interface FakeClock extends Clock {
  /** 时间前进 ms 毫秒，同步执行这期间到期的计时器。 */
  advance(ms: number): void;
  /** 同 advance，但每执行一个计时器后让出几轮事件循环（setImmediate），回调里异步的后续能先跑完。 */
  advanceAsync(ms: number): Promise<void>;
  /** 还没执行、也没取消的计时器个数。 */
  pending(): number;
}

export const FAKE_CLOCK_START = Date.parse('2026-12-24T00:00:00.000Z');
/** 真的 setTimeout 能接受的最长时长（2^31-1 毫秒，约 24.8 天）。 */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** 让出 n 轮事件循环。 */
async function yieldLoop(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

export function createFakeClock(start = FAKE_CLOCK_START): FakeClock {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, Timer>();
  const handles = new WeakMap<object, number>();

  const due = (end: number): Timer | undefined => {
    let best: Timer | undefined;
    for (const t of timers.values()) {
      if (t.at > end) continue;
      if (best === undefined || t.at < best.at || (t.at === best.at && t.id < best.id)) best = t;
    }
    return best;
  };

  const runOne = (end: number): boolean => {
    const t = due(end);
    if (t === undefined) return false;
    timers.delete(t.id);
    now = Math.max(now, t.at);
    t.fn();
    return true;
  };

  const check = (ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`advance: ms must be a non-negative number, got ${ms}`);
  };

  return {
    now: () => now,
    setTimeout(fn, ms) {
      // 真的 setTimeout 把超过 2^31-1 的时长改成 1 毫秒（立刻触发）：被测代码这样用就是 bug，这里直接报出来
      if (ms > MAX_TIMEOUT_MS) throw new Error(`setTimeout: ${ms} ms exceeds ${MAX_TIMEOUT_MS} ms; a real timer would fire after 1 ms`);
      const id = nextId++;
      const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
      timers.set(id, { id, at: now + delay, fn });
      const handle: TimerHandle = { fakeTimer: id };
      handles.set(handle, id);
      return handle;
    },
    clearTimeout(handle) {
      const id = handles.get(handle);
      if (id !== undefined) timers.delete(id);
    },
    advance(ms) {
      check(ms);
      const end = now + ms;
      while (runOne(end));
      now = end;
    },
    async advanceAsync(ms) {
      check(ms);
      const end = now + ms;
      await yieldLoop();
      while (runOne(end)) await yieldLoop();
      now = end;
      await yieldLoop();
    },
    pending: () => timers.size,
  };
}
