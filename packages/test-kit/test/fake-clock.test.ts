// 假时钟（p2-manager 任务 2.5）。
import { describe, expect, test } from 'vitest';
import { createFakeClock, FAKE_CLOCK_START } from '../src/fake-clock.ts';

describe('createFakeClock', () => {
  test('advance 按到期顺序执行，同一时刻按登记顺序；执行时 now() 是它的到期时刻', () => {
    const clock = createFakeClock();
    const seen: string[] = [];
    clock.setTimeout(() => seen.push(`c@${clock.now() - FAKE_CLOCK_START}`), 300);
    clock.setTimeout(() => seen.push(`a@${clock.now() - FAKE_CLOCK_START}`), 100);
    clock.setTimeout(() => seen.push(`b1@${clock.now() - FAKE_CLOCK_START}`), 200);
    clock.setTimeout(() => seen.push(`b2@${clock.now() - FAKE_CLOCK_START}`), 200);
    clock.advance(250);
    expect(seen).toEqual(['a@100', 'b1@200', 'b2@200']);
    expect(clock.now()).toBe(FAKE_CLOCK_START + 250);
    clock.advance(50);
    expect(seen).toEqual(['a@100', 'b1@200', 'b2@200', 'c@300']);
  });

  test('clearTimeout 后不执行', () => {
    const clock = createFakeClock();
    let ran = 0;
    const h = clock.setTimeout(() => ran++, 10);
    clock.setTimeout(() => ran++, 20);
    clock.clearTimeout(h);
    clock.advance(100);
    expect(ran).toBe(1);
    expect(clock.pending()).toBe(0);
  });

  test('回调里新登记、落在这次终点之内的计时器这次也执行；之外的留到下次', () => {
    const clock = createFakeClock();
    const at: number[] = [];
    const tick = () => {
      at.push(clock.now() - FAKE_CLOCK_START);
      clock.setTimeout(tick, 60_000);
    };
    clock.setTimeout(tick, 60_000);
    clock.advance(180_000);
    expect(at).toEqual([60_000, 120_000, 180_000]);
    expect(clock.pending()).toBe(1);
  });

  test('advanceAsync：回调里 await 之后的部分在下一个计时器之前跑完', async () => {
    const clock = createFakeClock();
    const seen: string[] = [];
    clock.setTimeout(() => {
      void (async () => {
        await Promise.resolve();
        await new Promise((r) => setImmediate(r));
        seen.push('first-done');
      })();
    }, 10);
    clock.setTimeout(() => seen.push('second'), 20);
    await clock.advanceAsync(30);
    expect(seen).toEqual(['first-done', 'second']);
  });

  test('负数和非数字的 advance 抛错', () => {
    const clock = createFakeClock();
    expect(() => clock.advance(-1)).toThrow();
    expect(() => clock.advance(Number.NaN)).toThrow();
  });

  // 第 1 轮审查 E10：真的 setTimeout 遇到超过 2^31-1 毫秒的时长会改成 1 毫秒立刻触发，假时钟不能替被测代码掩盖这个问题
  test('setTimeout 的时长超过 2^31-1 毫秒抛错，正好 2^31-1 照常登记', () => {
    const clock = createFakeClock();
    expect(() => clock.setTimeout(() => {}, 2 ** 31)).toThrow(/2147483647/);
    expect(() => clock.setTimeout(() => {}, Number.POSITIVE_INFINITY)).toThrow(/2147483647/);
    expect(clock.pending()).toBe(0);
    let fired = false;
    clock.setTimeout(() => (fired = true), 2 ** 31 - 1);
    expect(clock.pending()).toBe(1);
    clock.advance(2 ** 31 - 2);
    expect(fired).toBe(false);
    clock.advance(1);
    expect(fired).toBe(true);
  });
});
