// 按来源地址限制登录尝试（p3b-vm-access design.md 决策 8；规格 sub-accounts「按来源地址限制登录尝试」）。
//
// 对 POST /client/api/login 和 POST /client/api/password 各用一个实例：每个地址一个令牌桶，容量 perMinute，每 60/perMinute 秒
// 补 1 个。没有令牌时调用方回 429 {error:'too_many_attempts', retryAfterSec}，在算 scrypt、记用户名的失败次数之前返回。
// IPv6 按 /64 归并（IPv4 映射的 IPv6 按 IPv4）。最多记 maxEntries 个地址，满了淘汰最久没用的。都在内存里，时钟注入。
// 被限制的请求每个地址每分钟最多让调用方记一条审计（audit: true）。
import net from 'node:net';
import type { Clock } from '../clock.ts';

export const IP_THROTTLE_MAX_ENTRIES = 10_000;
export const DEFAULT_IP_ATTEMPTS_PER_MINUTE = 10;
/** 被限制时同一地址的审计间隔。 */
export const RATE_LIMITED_AUDIT_MS = 60_000;

export type IpTakeResult = { ok: true } | { ok: false; retryAfterSec: number; audit: boolean };

export interface IpThrottleOptions {
  clock: Clock;
  perMinute: number;
  maxEntries?: number;
}

/** 归并后的地址键：IPv4 原样，IPv6 取前 64 位，IPv4 映射的 IPv6 取出 IPv4；认不出的原样。 */
export function addressKey(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped !== null) return mapped[1]!;
  if (net.isIPv4(address)) return address;
  if (!net.isIPv6(address)) return address;
  // 展开成 8 组再取前 4 组（去掉 zone id）
  const bare = address.split('%')[0]!;
  const [head, tail] = bare.includes('::') ? (bare.split('::') as [string, string]) : [bare, undefined];
  const h = head === '' ? [] : head.split(':');
  const t = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

interface Bucket {
  tokens: number;
  /** 上次补令牌的时间。 */
  at: number;
  /** 上次为被限制的请求记审计的时间。 */
  auditedAt: number;
}

export class IpThrottle {
  readonly #clock: Clock;
  readonly #maxEntries: number;
  #perMinute: number;
  /** 插入顺序就是"最近用过"的顺序：每次用到先删再放回末尾。 */
  readonly #buckets = new Map<string, Bucket>();

  constructor(options: IpThrottleOptions) {
    this.#clock = options.clock;
    this.#perMinute = options.perMinute;
    this.#maxEntries = options.maxEntries ?? IP_THROTTLE_MAX_ENTRIES;
  }

  /** 每补一个令牌的毫秒数。 */
  get #refillMs(): number {
    return 60_000 / this.#perMinute;
  }

  /** 给这个地址取一个令牌。 */
  take(address: string): IpTakeResult {
    const key = addressKey(address);
    const now = this.#clock.now();
    let b = this.#buckets.get(key);
    if (b === undefined) {
      b = { tokens: this.#perMinute, at: now, auditedAt: Number.NEGATIVE_INFINITY };
    } else {
      this.#buckets.delete(key);
      const add = Math.floor((now - b.at) / this.#refillMs);
      if (add > 0) {
        b.tokens = Math.min(this.#perMinute, b.tokens + add);
        b.at = b.tokens >= this.#perMinute ? now : b.at + add * this.#refillMs;
      }
    }
    this.#buckets.set(key, b);
    while (this.#buckets.size > this.#maxEntries) this.#buckets.delete(this.#buckets.keys().next().value!);
    if (b.tokens >= 1) {
      // 桶满时从现在起算补令牌的时间
      if (b.tokens >= this.#perMinute) b.at = now;
      b.tokens -= 1;
      return { ok: true };
    }
    const retryAfterSec = Math.max(1, Math.ceil((b.at + this.#refillMs - now) / 1000));
    const audit = now - b.auditedAt >= RATE_LIMITED_AUDIT_MS;
    if (audit) b.auditedAt = now;
    return { ok: false, retryAfterSec, audit };
  }

  /** 改每分钟次数（设置立即生效）：已有的桶截到新容量。 */
  setPerMinute(perMinute: number): void {
    this.#perMinute = perMinute;
    for (const b of this.#buckets.values()) b.tokens = Math.min(b.tokens, perMinute);
  }

  /** 现在记着的地址数（测试看上限用）。 */
  get size(): number {
    return this.#buckets.size;
  }
}
