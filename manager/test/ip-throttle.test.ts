// 单元测试：按来源地址的令牌桶（p3b-vm-access 任务 16.2；design.md 决策 8「按 IP 限制登录尝试」；
// 规格 sub-accounts「按来源地址限制登录尝试」的"IPv6 地址按 /64 归并"）。
//
// 本机的 IPv6 回环只有 ::1 一个地址，集成层造不出同一 /64 里的两个来源，所以 /64 归并在这里按 addressKey 和 IpThrottle 测。
// addressKey 的输出格式没有约定，只断言哪些地址归成同一个键、哪些不归。
import { describe, expect, test } from 'vitest';
import { createFakeClock } from '../../packages/test-kit/src/index.ts';
import { addressKey, IP_THROTTLE_MAX_ENTRIES, IpThrottle } from '../src/accounts/ip-throttle.ts';

describe('addressKey', () => {
  test('IPv4 原样；IPv4 映射的 IPv6 归成那个 IPv4', () => {
    expect(addressKey('127.0.0.9')).toBe('127.0.0.9');
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey('::ffff:127.0.0.9')).toBe(addressKey('127.0.0.9'));
    expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(addressKey('127.0.0.9')).not.toBe(addressKey('127.0.0.10'));
  });

  test('IPv6 按 /64 归并：前 64 位相同的归成一个键，写法不同（压缩、补零、大小写）也一样', () => {
    const a = addressKey('2001:db8:1:2::1');
    expect(addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe(a);
    expect(addressKey('2001:0db8:0001:0002:0000:0000:0000:0001')).toBe(a);
    expect(addressKey('2001:DB8:1:2:FFFF::')).toBe(a);
    // 前 64 位不同的不归并
    expect(addressKey('2001:db8:1:3::1')).not.toBe(a);
    expect(addressKey('2001:db8:2:2::1')).not.toBe(a);
    // 不会和某个 IPv4 撞上
    expect(addressKey('::1')).not.toBe(addressKey('0.0.0.1'));
  });
});

describe('IpThrottle', () => {
  test('容量是每分钟次数，每 60/perMinute 秒补 1 个；没有令牌时给出向上取整的 retryAfterSec', () => {
    const clock = createFakeClock();
    const t = new IpThrottle({ clock, perMinute: 10 });
    for (let i = 1; i <= 10; i++) expect(t.take('127.0.0.9'), `第 ${i} 次`).toEqual({ ok: true });
    const r = t.take('127.0.0.9');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.retryAfterSec).toBe(6);
    clock.advance(5_500);
    const r2 = t.take('127.0.0.9');
    if (r2.ok) throw new Error('5.5 秒时还不该补上');
    expect(r2.retryAfterSec).toBe(1);
    clock.advance(500);
    expect(t.take('127.0.0.9')).toEqual({ ok: true });
    expect(t.take('127.0.0.9').ok).toBe(false);
  });

  test('被拒绝的请求不消耗令牌：连续被拒绝不推迟补上的时刻', () => {
    const clock = createFakeClock();
    const t = new IpThrottle({ clock, perMinute: 10 });
    for (let i = 0; i < 10; i++) t.take('a');
    for (let i = 0; i < 20; i++) expect(t.take('a').ok).toBe(false);
    clock.advance(6_000);
    expect(t.take('a')).toEqual({ ok: true });
  });

  test('补满后不超过容量', () => {
    const clock = createFakeClock();
    const t = new IpThrottle({ clock, perMinute: 10 });
    t.take('a');
    clock.advance(60 * 60_000);
    for (let i = 1; i <= 10; i++) expect(t.take('a'), `第 ${i} 次`).toEqual({ ok: true });
    expect(t.take('a').ok).toBe(false);
  });

  test('同一 /64 的 IPv6 地址共用一个桶；别的地址各自一个', () => {
    const clock = createFakeClock();
    const t = new IpThrottle({ clock, perMinute: 2 });
    expect(t.take('2001:db8:1:2::1')).toEqual({ ok: true });
    expect(t.take('2001:db8:1:2::2')).toEqual({ ok: true });
    expect(t.take('2001:db8:1:2:ffff::9').ok).toBe(false);
    expect(t.take('2001:db8:1:3::1')).toEqual({ ok: true });
    // IPv4 映射的 IPv6 和 IPv4 共用
    expect(t.take('127.0.0.9')).toEqual({ ok: true });
    expect(t.take('::ffff:127.0.0.9')).toEqual({ ok: true });
    expect(t.take('127.0.0.9').ok).toBe(false);
  });

  test('被拒绝时同一地址每分钟只有一次 audit: true', () => {
    const clock = createFakeClock();
    const t = new IpThrottle({ clock, perMinute: 1 });
    expect(t.take('a')).toEqual({ ok: true });
    const audits: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const r = t.take('a');
      if (r.ok) throw new Error('不该放行');
      audits.push(r.audit);
      clock.advance(1_000);
    }
    expect(audits).toEqual([true, false, false, false, false]);
    // 另一个地址各记各的
    expect(t.take('b')).toEqual({ ok: true });
    const rb = t.take('b');
    expect(rb.ok === false && rb.audit).toBe(true);
  });

  test('setPerMinute 立即生效：调小时已有的桶截到新容量', () => {
    const clock = createFakeClock();
    const t = new IpThrottle({ clock, perMinute: 10 });
    t.take('a');
    t.setPerMinute(2);
    expect(t.take('a')).toEqual({ ok: true });
    expect(t.take('a')).toEqual({ ok: true });
    const r = t.take('a');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.retryAfterSec).toBe(30);
    // 新地址按新容量
    expect(t.take('b')).toEqual({ ok: true });
    expect(t.take('b')).toEqual({ ok: true });
    expect(t.take('b').ok).toBe(false);
  });

  test('默认最多记 10000 个地址', () => {
    expect(IP_THROTTLE_MAX_ENTRIES).toBe(10_000);
  });

  test('记着的地址超过上限时淘汰最久没用的：size 不超过上限，最久没用的那个的桶被重置', () => {
    const clock = createFakeClock();
    const max = 5;
    // 每分钟 2 次：每个地址取一次后还剩 1 个，能看出桶是不是从满的重新开始
    const t = new IpThrottle({ clock, perMinute: 2, maxEntries: max });
    for (let i = 1; i <= max; i++) expect(t.take(`10.0.0.${i}`)).toEqual({ ok: true });
    expect(t.size).toBe(max);
    // 再用一次 10.0.0.1（剩 0 个），最久没用的变成 10.0.0.2
    expect(t.take('10.0.0.1')).toEqual({ ok: true });
    expect(t.take('10.0.0.6')).toEqual({ ok: true });
    expect(t.size).toBe(max);
    // 10.0.0.2 被淘汰，桶从满的开始：能再取 2 次（没被淘汰的话只剩 1 个）
    expect(t.take('10.0.0.2')).toEqual({ ok: true });
    expect(t.take('10.0.0.2')).toEqual({ ok: true });
    expect(t.size).toBe(max);
    // 10.0.0.1 最近用过，还记着，仍没有令牌
    expect(t.take('10.0.0.1').ok).toBe(false);
    expect(t.size).toBe(max);
  });

  test('上限是 10000 时也不超过：一万多个地址各取一次', () => {
    const clock = createFakeClock();
    const t = new IpThrottle({ clock, perMinute: 1 });
    for (let i = 0; i < IP_THROTTLE_MAX_ENTRIES + 50; i++) t.take(`10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`);
    expect(t.size).toBe(IP_THROTTLE_MAX_ENTRIES);
    // 最早的那个被淘汰：重新从满桶开始
    expect(t.take('10.0.0.0')).toEqual({ ok: true });
    // 最近的那个还记着
    const last = IP_THROTTLE_MAX_ENTRIES + 49;
    expect(t.take(`10.${(last >> 16) & 255}.${(last >> 8) & 255}.${last & 255}`).ok).toBe(false);
  });
});
