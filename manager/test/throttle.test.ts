// 单元测试：登录锁定和 scrypt 并发限制（p2-manager 任务 5.5，design.md 决策 4）。
import { describe, expect, test } from 'vitest';
import { createFakeClock } from '../../packages/test-kit/src/index.ts';
import { BusyError, LOCK_MS, LoginThrottle, MAX_ENTRIES, MAX_FAILURES, ScryptGate } from '../src/accounts/throttle.ts';

describe('LoginThrottle', () => {
  test('第 5 次失败锁上，retryAfterSec 向上取整；期满后清零', () => {
    const clock = createFakeClock();
    const t = new LoginThrottle(clock);
    for (let i = 1; i < MAX_FAILURES; i++) expect(t.fail('a')).toEqual({ locked: false });
    expect(t.fail('a')).toEqual({ locked: true, retryAfterSec: LOCK_MS / 1000 });
    clock.advance(1500);
    expect(t.check('a')).toEqual({ locked: true, retryAfterSec: LOCK_MS / 1000 - 1 });
    clock.advance(LOCK_MS - 1500 - 1);
    expect(t.check('a')).toEqual({ locked: true, retryAfterSec: 1 });
    clock.advance(1);
    expect(t.check('a')).toEqual({ locked: false });
    // 期满后从零开始数
    expect(t.fail('a')).toEqual({ locked: false });
    expect(t.size).toBe(1);
  });

  test('锁着时再失败不延长锁定', () => {
    const clock = createFakeClock();
    const t = new LoginThrottle(clock);
    for (let i = 0; i < MAX_FAILURES; i++) t.fail('a');
    clock.advance(LOCK_MS - 1000);
    expect(t.fail('a')).toEqual({ locked: true, retryAfterSec: 1 });
    clock.advance(1000);
    expect(t.check('a')).toEqual({ locked: false });
  });

  test('成功清零；各个键互不影响', () => {
    const t = new LoginThrottle(createFakeClock());
    for (let i = 1; i < MAX_FAILURES; i++) t.fail('a');
    t.fail('b');
    t.succeed('a');
    expect(t.size).toBe(1);
    for (let i = 1; i < MAX_FAILURES; i++) expect(t.fail('a')).toEqual({ locked: false });
  });

  test(`默认最多记 ${MAX_ENTRIES} 个；满了先淘汰没锁定的里最旧的`, () => {
    const t = new LoginThrottle(createFakeClock());
    for (let i = 0; i < MAX_FAILURES; i++) t.fail('locked-first');
    for (let i = 1; i < MAX_ENTRIES; i++) t.fail(`k${i}`);
    expect(t.size).toBe(MAX_ENTRIES);
    // k1 最近又失败一次，变成最新的
    t.fail('k1');
    t.fail('new-1');
    expect(t.size).toBe(MAX_ENTRIES);
    // 最旧的锁定项留着，被淘汰的是没锁定的里最旧的 k2
    expect(t.check('locked-first').locked).toBe(true);
    // k1 的计数还在（已有 2 次）：再 2 次没锁，第 5 次锁上
    expect(t.fail('k1').locked).toBe(false);
    expect(t.fail('k1').locked).toBe(false);
    expect(t.fail('k1').locked).toBe(true);
    // k2 被淘汰过，从零开始：前 4 次都没锁（没被淘汰的话第 4 次就是第 5 次失败）
    for (let i = 1; i < MAX_FAILURES; i++) expect(t.fail('k2').locked, `k2 第 ${i} 次`).toBe(false);
    expect(t.fail('k2').locked).toBe(true);
  });

  test('都锁着时淘汰最早到期的', () => {
    const clock = createFakeClock();
    const t = new LoginThrottle(clock, { maxEntries: 2 });
    for (let i = 0; i < MAX_FAILURES; i++) t.fail('a');
    clock.advance(1000);
    for (let i = 0; i < MAX_FAILURES; i++) t.fail('b');
    t.fail('c');
    expect(t.size).toBe(2);
    expect(t.check('a').locked).toBe(false);
    expect(t.check('b').locked).toBe(true);
  });
});

describe('ScryptGate', () => {
  const deferred = (): { promise: Promise<void>; resolve: () => void } => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
  };

  test('同时最多 maxConcurrent 个，排队超过 maxQueue 个时拒绝 BusyError，空出来后排队的依次执行', async () => {
    const gate = new ScryptGate({ maxConcurrent: 2, maxQueue: 1 });
    let running = 0;
    let peak = 0;
    const blockers = [deferred(), deferred(), deferred()];
    const job = (d: { promise: Promise<void> }) => async (): Promise<string> => {
      running++;
      peak = Math.max(peak, running);
      await d.promise;
      running--;
      return 'ok';
    };
    const p1 = gate.run(job(blockers[0]!));
    const p2 = gate.run(job(blockers[1]!));
    const p3 = gate.run(job(blockers[2]!));
    await expect(gate.run(async () => 'x')).rejects.toBeInstanceOf(BusyError);
    expect(running).toBe(2);
    blockers[0]!.resolve();
    await expect(p1).resolves.toBe('ok');
    blockers[1]!.resolve();
    blockers[2]!.resolve();
    await expect(Promise.all([p2, p3])).resolves.toEqual(['ok', 'ok']);
    expect(peak).toBe(2);
  });

  test('拿到结果时位置已经让出：紧接着再排队不会 busy', async () => {
    const gate = new ScryptGate({ maxConcurrent: 1, maxQueue: 0 });
    let release!: () => void;
    const held = gate.run(() => new Promise<void>((r) => (release = r)));
    release();
    await held;
    await expect(gate.run(async () => 'next')).resolves.toBe('next');
  });

  test('fn 抛错或拒绝时原样传出，并让出位置', async () => {
    const gate = new ScryptGate({ maxConcurrent: 1, maxQueue: 0 });
    await expect(
      gate.run(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(gate.run(() => Promise.reject(new Error('nope')))).rejects.toThrow('nope');
    await expect(gate.run(async () => 1)).resolves.toBe(1);
  });
});
