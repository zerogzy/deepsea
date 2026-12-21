// 令牌桶和连接限速（design.md 决策 11）。时间都是手动给的毫秒数。
import { describe, expect, test } from 'vitest';
import { ConnectionLimiter, TokenBucket } from '../src/rate-limit.ts';

describe('TokenBucket', () => {
  test('开始是满的，取完就不够，按每秒补充量恢复，最多恢复到容量', () => {
    const b = new TokenBucket(3, 2, 0);
    expect(b.tryTake(1, 0)).toBe(true);
    expect(b.tryTake(2, 0)).toBe(true);
    expect(b.tryTake(1, 0)).toBe(false);
    expect(b.tryTake(1, 499)).toBe(false); // 0.998 个
    expect(b.tryTake(1, 500)).toBe(true); // 正好 1 个
    expect(b.available(100_000)).toBe(3);
  });

  test('不够时不扣', () => {
    const b = new TokenBucket(10, 1, 0);
    expect(b.tryTake(11, 0)).toBe(false);
    expect(b.available(0)).toBe(10);
  });

  test('msUntil：够了是 0，不够时算出要等多久，超过容量是 Infinity', () => {
    const b = new TokenBucket(10, 4, 0);
    expect(b.msUntil(10, 0)).toBe(0);
    b.tryTake(10, 0);
    expect(b.msUntil(1, 0)).toBe(250);
    expect(b.msUntil(2, 100)).toBe(400); // 已有 0.4 个，还差 1.6 个
    expect(b.msUntil(11, 0)).toBe(Number.POSITIVE_INFINITY);
  });

  test('时间倒退时不补充也不出错', () => {
    const b = new TokenBucket(2, 1, 1000);
    b.tryTake(2, 1000);
    expect(b.available(500)).toBe(0);
    expect(b.available(2000)).toBe(1);
  });

  test.each([
    [0, 1],
    [1, 0],
    [-1, 1],
    [Number.NaN, 1],
    [1, Number.POSITIVE_INFINITY],
  ])('参数不合法时抛错：容量 %s、补充量 %s', (cap, rate) => {
    expect(() => new TokenBucket(cap, rate, 0)).toThrow(RangeError);
  });
});

describe('ConnectionLimiter', () => {
  const limit = { framesPerSec: 2, framesBurst: 3, bytesPerSec: 100, bytesBurst: 1000 };

  test('帧数超限报 frames', () => {
    const l = new ConnectionLimiter(limit, 0);
    for (let i = 0; i < 3; i++) expect(l.tryTake(1, 0)).toBeUndefined();
    expect(l.tryTake(1, 0)).toBe('frames');
    expect(l.tryTake(1, 500)).toBeUndefined();
  });

  test('字节超限报 bytes，且不扣帧令牌', () => {
    const l = new ConnectionLimiter(limit, 0);
    expect(l.tryTake(900, 0)).toBeUndefined();
    expect(l.tryTake(200, 0)).toBe('bytes');
    // 帧令牌没被上一次失败扣掉：还剩 2 个
    expect(l.tryTake(50, 0)).toBeUndefined();
    expect(l.tryTake(50, 0)).toBeUndefined();
    expect(l.tryTake(0, 0)).toBe('frames');
  });

  test('帧数不够时不扣字节令牌', () => {
    const l = new ConnectionLimiter({ ...limit, framesBurst: 1 }, 0);
    expect(l.tryTake(10, 0)).toBeUndefined();
    expect(l.tryTake(990, 0)).toBe('frames');
    expect(l.tryTake(990, 500)).toBeUndefined();
  });

  test('零字节的帧（如空消息）也占一个帧令牌', () => {
    const l = new ConnectionLimiter({ ...limit, framesBurst: 1 }, 0);
    expect(l.tryTake(0, 0)).toBeUndefined();
    expect(l.tryTake(0, 0)).toBe('frames');
  });

  test('msUntil 取两个桶里等得更久的那个', () => {
    const l = new ConnectionLimiter(limit, 0);
    l.tryTake(1000, 0);
    expect(l.msUntil(100, 0)).toBe(1000); // 字节要等 1 秒，帧令牌还有
    l.tryTake(0, 1000);
    l.tryTake(0, 1000);
    l.tryTake(0, 1000);
    expect(l.msUntil(0, 1000)).toBe(500); // 帧令牌要等 0.5 秒
  });
});
