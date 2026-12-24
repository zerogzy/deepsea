// 登录锁定和 scrypt 的并发限制（p2-manager design.md 决策 4）。
//
// LoginThrottle（子账号和管理员各一份，都在内存里）：
// - 按用户名的比较键记连续失败次数，用户名存不存在都记；
// - 第 MAX_FAILURES 次失败时锁 LOCK_MS；锁定期间不校验密码，直接回 423 和 retryAfterSec；
// - 期满或成功后清零；改密码时旧密码不对同样计数；
// - 最多记 MAX_ENTRIES 个用户名，满了先淘汰没锁定的里最旧的（都锁着时淘汰最早到期的）。
//
// ScryptGate：同时进行的 scrypt 最多 MAX_CONCURRENT 个，排队超过 MAX_QUEUE 个时 run 抛 BusyError（回 503 busy），
// 免得有人靠猜密码把 CPU 打满。
import type { Clock } from '../clock.ts';

export const MAX_FAILURES = 5;
export const LOCK_MS = 15 * 60 * 1000;
export const MAX_ENTRIES = 10_000;

export type ThrottleCheck = { locked: false } | { locked: true; retryAfterSec: number };

interface Entry {
  failures: number;
  /** 锁到什么时候；没锁时为 undefined。 */
  lockedUntil?: number;
}

export class LoginThrottle {
  readonly #clock: Clock;
  readonly #maxEntries: number;
  /** Map 的顺序就是最后一次更新的先后（更新时删掉重插），最前面的最旧。 */
  readonly #entries = new Map<string, Entry>();

  constructor(clock: Clock, options: { maxEntries?: number } = {}) {
    this.#clock = clock;
    this.#maxEntries = options.maxEntries ?? MAX_ENTRIES;
  }

  /** 取出还有效的记录；锁定期满的删掉（清零）。 */
  #current(key: string): Entry | undefined {
    const e = this.#entries.get(key);
    if (e?.lockedUntil !== undefined && this.#clock.now() >= e.lockedUntil) {
      this.#entries.delete(key);
      return undefined;
    }
    return e;
  }

  #locked(e: Entry | undefined): ThrottleCheck {
    if (e?.lockedUntil === undefined) return { locked: false };
    const retryAfterSec = Math.max(1, Math.ceil((e.lockedUntil - this.#clock.now()) / 1000));
    return { locked: true, retryAfterSec };
  }

  /** 校验密码之前调：锁着时返回 retryAfterSec（向上取整，至少 1）。 */
  check(key: string): ThrottleCheck {
    return this.#locked(this.#current(key));
  }

  /** 记一次失败；这一次让它锁上时返回 locked。 */
  fail(key: string): ThrottleCheck {
    const prev = this.#current(key);
    if (prev?.lockedUntil !== undefined) return this.#locked(prev);
    const e: Entry = { failures: (prev?.failures ?? 0) + 1 };
    if (e.failures >= MAX_FAILURES) e.lockedUntil = this.#clock.now() + LOCK_MS;
    this.#entries.delete(key);
    if (this.#entries.size >= this.#maxEntries) this.#evict();
    this.#entries.set(key, e);
    return this.#locked(e);
  }

  /** 满了：先淘汰没锁定的里最旧的；都锁着时淘汰最早到期的。 */
  #evict(): void {
    let victim: string | undefined;
    let earliest = Infinity;
    for (const [k, e] of this.#entries) {
      if (e.lockedUntil === undefined) {
        victim = k;
        break;
      }
      if (e.lockedUntil < earliest) {
        earliest = e.lockedUntil;
        victim = k;
      }
    }
    if (victim !== undefined) this.#entries.delete(victim);
  }

  /** 成功：清零。 */
  succeed(key: string): void {
    this.#entries.delete(key);
  }

  /** 记着的用户名数（测试用）。 */
  get size(): number {
    return this.#entries.size;
  }
}

export const MAX_CONCURRENT = 4;
export const MAX_QUEUE = 64;

export class BusyError extends Error {
  override name = 'BusyError';
}

export interface ScryptGateOptions {
  maxConcurrent?: number;
  maxQueue?: number;
  /** 拿到名额以后、算 scrypt 之前等它。只给测试用。 */
  hold?: () => Promise<void>;
}

export class ScryptGate {
  readonly #maxConcurrent: number;
  readonly #maxQueue: number;
  #active = 0;
  readonly #queue: Array<() => void> = [];

  /** 拿到名额以后、算 scrypt 之前等它（测试用它把名额占住，p3b-vm-access 任务 16.2）。 */
  readonly #hold: (() => Promise<void>) | undefined;

  constructor(options: ScryptGateOptions = {}) {
    this.#maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT;
    this.#maxQueue = options.maxQueue ?? MAX_QUEUE;
    this.#hold = options.hold;
  }

  /** 排队执行 fn；排队的已满时立即以 BusyError 拒绝。 */
  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#maxConcurrent && this.#queue.length >= this.#maxQueue) {
      return Promise.reject(new BusyError('scrypt queue full'));
    }
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.#active++;
        let p: Promise<T>;
        try {
          const hold = this.#hold;
          p = hold === undefined ? fn() : hold().then(fn);
        } catch (err) {
          p = Promise.reject(err);
        }
        // 先让出位置再交回结果：调用方拿到结果后马上再排队时，位置已经空出来了
        const done = (): void => {
          this.#active--;
          this.#queue.shift()?.();
        };
        p.then(
          (v) => {
            done();
            resolve(v);
          },
          (e: unknown) => {
            done();
            reject(e);
          },
        );
      };
      if (this.#active < this.#maxConcurrent) start();
      else this.#queue.push(start);
    });
  }
}
