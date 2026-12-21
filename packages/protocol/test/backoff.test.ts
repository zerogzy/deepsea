// 重连退避（agent-connection / 断线后按退避自动重连）。
import { describe, expect, test } from 'vitest';
import { backoffDelay, DEFAULT_BACKOFF } from '../src/backoff.ts';

const mid = () => 0.5; // 抖动为 0

describe('backoffDelay', () => {
  test('从 1 秒开始每次加倍，到 30 秒封顶', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 10].map((a) => backoffDelay(a, DEFAULT_BACKOFF, mid))).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
    ]);
  });

  test('抖动在基准的 ±20% 以内，封顶后也不超过 30 秒', () => {
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 0)).toBe(800);
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 0.999999)).toBe(1200);
    expect(backoffDelay(10, DEFAULT_BACKOFF, () => 0)).toBe(24000);
    expect(backoffDelay(10, DEFAULT_BACKOFF, () => 0.999999)).toBe(30000);
  });

  test('用真随机数时落在范围内，而且不是每次都一样', () => {
    const xs = Array.from({ length: 200 }, () => backoffDelay(2));
    for (const x of xs) {
      expect(x).toBeGreaterThanOrEqual(3200);
      expect(x).toBeLessThanOrEqual(4800);
    }
    expect(new Set(xs).size).toBeGreaterThan(1);
  });

  test('次数很大、负数、不是整数时不溢出也不出错', () => {
    expect(backoffDelay(10_000, DEFAULT_BACKOFF, mid)).toBe(30000);
    expect(backoffDelay(-1, DEFAULT_BACKOFF, mid)).toBe(1000);
    expect(backoffDelay(Number.NaN, DEFAULT_BACKOFF, mid)).toBe(1000);
  });

  test('可以调小用于测试', () => {
    expect(backoffDelay(3, { initialMs: 10, maxMs: 50, jitter: 0 })).toBe(50);
  });
});
