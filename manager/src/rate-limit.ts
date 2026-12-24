// 每条连接的接收限速（design.md 决策 11）：两个令牌桶，一个按帧数、一个按字节数。
// 时间由调用方传入（毫秒），方便单元测试。
import type { RateLimit } from './config.ts';

/** 令牌桶：最多积累 capacity 个令牌，每秒补充 refillPerSec 个。开始时是满的。 */
function checkRate(capacity: number, refillPerSec: number): void {
  if (!(capacity > 0) || !(refillPerSec > 0) || !Number.isFinite(capacity) || !Number.isFinite(refillPerSec)) {
    throw new RangeError('capacity and refillPerSec must be positive finite numbers');
  }
}

export class TokenBucket {
  private cap: number;
  private rate: number;
  private tokens: number;
  private last: number;

  constructor(capacity: number, refillPerSec: number, now: number) {
    checkRate(capacity, refillPerSec);
    this.cap = capacity;
    this.rate = refillPerSec;
    this.tokens = capacity;
    this.last = now;
  }

  get capacity(): number {
    return this.cap;
  }

  get refillPerSec(): number {
    return this.rate;
  }

  /**
   * 换上新的上限（设置立即生效，p2-manager design.md 决策 5）：先按旧速率补到 now，再把已有的积累量截到新容量。
   * 不往上补：新容量更大时，从现有的量开始按新速率积累。
   */
  reconfigure(capacity: number, refillPerSec: number, now: number): void {
    checkRate(capacity, refillPerSec);
    this.refill(now);
    this.cap = capacity;
    this.rate = refillPerSec;
    this.tokens = Math.min(this.tokens, capacity);
  }

  private refill(now: number): void {
    if (now > this.last) {
      this.tokens = Math.min(this.cap, this.tokens + ((now - this.last) * this.rate) / 1000);
      this.last = now;
    }
  }

  /** 当前令牌数（先按时间补充）。 */
  available(now: number): number {
    this.refill(now);
    return this.tokens;
  }

  /** 够 n 个就扣掉并返回 true，不够不扣、返回 false。 */
  tryTake(n: number, now: number): boolean {
    this.refill(now);
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }

  /** 攒够 n 个还要多少毫秒；n 超过容量时返回 Infinity。 */
  msUntil(n: number, now: number): number {
    this.refill(now);
    if (n > this.capacity) return Number.POSITIVE_INFINITY;
    if (this.tokens >= n) return 0;
    return Math.ceil(((n - this.tokens) * 1000) / this.refillPerSec);
  }

  /** 补满还要多少毫秒。 */
  msUntilFull(now: number): number {
    return this.msUntil(this.capacity, now);
  }
}

export type LimitKind = 'frames' | 'bytes';

/** 一条连接的接收限速：一帧要同时拿到 1 个帧令牌和"字节数"个字节令牌。 */
export class ConnectionLimiter {
  private readonly frames: TokenBucket;
  private readonly bytes: TokenBucket;

  constructor(limit: RateLimit, now: number) {
    this.frames = new TokenBucket(limit.framesBurst, limit.framesPerSec, now);
    this.bytes = new TokenBucket(limit.bytesBurst, limit.bytesPerSec, now);
  }

  /**
   * 尝试为一帧扣令牌。两个桶都够才一起扣，返回 undefined；不够时都不扣，返回不够的是哪一种
   * （两种都不够时报 frames）。
   */
  tryTake(byteLength: number, now: number): LimitKind | undefined {
    if (this.frames.available(now) < 1) return 'frames';
    if (this.bytes.available(now) < byteLength) return 'bytes';
    this.frames.tryTake(1, now);
    this.bytes.tryTake(byteLength, now);
    return undefined;
  }

  /** 换上新的上限，已有的积累量截到新上限（见 TokenBucket.reconfigure）。 */
  reconfigure(limit: RateLimit, now: number): void {
    this.frames.reconfigure(limit.framesBurst, limit.framesPerSec, now);
    this.bytes.reconfigure(limit.bytesBurst, limit.bytesPerSec, now);
  }

  /** 两个桶都够处理这一帧还要多少毫秒。 */
  msUntil(byteLength: number, now: number): number {
    return Math.max(this.frames.msUntil(1, now), this.bytes.msUntil(byteLength, now));
  }

  /** 两个桶都补满还要多少毫秒。 */
  msUntilFull(now: number): number {
    return Math.max(this.frames.msUntilFull(now), this.bytes.msUntilFull(now));
  }
}
