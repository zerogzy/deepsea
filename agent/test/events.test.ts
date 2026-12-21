// 事件编号、环形缓冲、占位事件、订阅的单元测试（tasks 8.3）。
import { MAX_FRAME_BYTES, MAX_ID_LENGTH, MAX_JSON_DEPTH, encodeFrame } from '@moor/protocol';
import type { AgentSessionEvent } from '@moor/protocol';
import { describe, expect, test } from 'vitest';
import { RpcFailure } from '../src/connection.ts';
import { EventRing, SessionEvents, toEventMsg } from '../src/events.ts';

function nested(depth: number): Record<string, unknown> {
  // depth 层对象：{a:{a:...{}}}
  let v: Record<string, unknown> = {};
  for (let i = 1; i < depth; i++) v = { a: v };
  return v;
}

function failure(fn: () => unknown): RpcFailure {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RpcFailure);
    return e as RpcFailure;
  }
  throw new Error('没有抛错');
}

describe('EventRing', () => {
  test('序号从 1 开始连续', () => {
    const r = new EventRing(3);
    expect(r.lastSeq).toBe(0);
    expect(r.oldestSeq).toBe(1);
    expect(r.append({ type: 'a' }).seq).toBe(1);
    expect(r.append({ type: 'b' }).seq).toBe(2);
    expect(r.since(0).map((e) => e.seq)).toEqual([1, 2]);
    expect(r.since(1).map((e) => e.seq)).toEqual([2]);
    expect(r.since(2)).toEqual([]);
  });

  test('超过容量后丢掉最早的，since 仍按序', () => {
    const r = new EventRing(3);
    for (let i = 1; i <= 7; i++) r.append({ i });
    expect(r.lastSeq).toBe(7);
    expect(r.oldestSeq).toBe(5);
    expect(r.since(4).map((e) => e.seq)).toEqual([5, 6, 7]);
    expect(r.since(5).map((e) => e.seq)).toEqual([6, 7]);
    expect(r.since(6).map((e) => e.msg)).toEqual([{ i: 7 }]);
  });

  test('所有起点、所有长度都按序返回', () => {
    for (let cap = 1; cap <= 5; cap++) {
      const r = new EventRing(cap);
      for (let n = 1; n <= 12; n++) {
        r.append({ n });
        for (let after = r.oldestSeq - 1; after <= r.lastSeq; after++) {
          const want = [];
          for (let s = after + 1; s <= n; s++) want.push(s);
          expect(r.since(after).map((e) => e.seq)).toEqual(want);
        }
      }
    }
  });

  test('容量必须是正整数', () => {
    expect(() => new EventRing(0)).toThrow(RangeError);
    expect(() => new EventRing(Number.NaN)).toThrow(RangeError);
    expect(() => new EventRing(1.5)).toThrow(RangeError);
  });
});

describe('toEventMsg', () => {
  test('合格的消息原样返回同一个对象', () => {
    const m = { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } };
    expect(toEventMsg(m)).toBe(m);
  });

  test('msg 自身 63 层合格，64 层换成 too_deep，不带 bytes', () => {
    const ok = nested(MAX_JSON_DEPTH - 1);
    expect(toEventMsg(ok)).toBe(ok);
    expect(toEventMsg(nested(MAX_JSON_DEPTH))).toEqual({ type: 'moor_event_omitted', reason: 'too_deep' });
  });

  test('放进最长 cid 的事件帧后不超过上限的原样返回；超过的换成 too_large 并带原消息的 UTF-8 字节数', () => {
    const frameOf = (msg: object) =>
      Buffer.byteLength(
        encodeFrame({ ch: 'session', sid: 'x'.repeat(MAX_ID_LENGTH), seq: Number.MAX_SAFE_INTEGER, cid: 'x'.repeat(MAX_ID_LENGTH), msg }),
        'utf8',
      );
    const base = frameOf({ type: 'x', t: '' });
    const fits = { type: 'x', t: 'a'.repeat(MAX_FRAME_BYTES - base) };
    expect(frameOf(fits)).toBe(MAX_FRAME_BYTES);
    expect(toEventMsg(fits)).toBe(fits);
    const over = { type: 'x', t: 'a'.repeat(MAX_FRAME_BYTES - base + 1) };
    expect(toEventMsg(over)).toEqual({
      type: 'moor_event_omitted',
      reason: 'too_large',
      bytes: Buffer.byteLength(JSON.stringify(over), 'utf8'),
    });
  });

  test('bytes 按 UTF-8 计（多字节字符）', () => {
    const big = { type: 'x', t: '中'.repeat(MAX_FRAME_BYTES / 3 + 10) };
    const r = toEventMsg(big);
    expect(r).toMatchObject({ reason: 'too_large', bytes: Buffer.byteLength(JSON.stringify(big), 'utf8') });
    expect(r['bytes']).toBeGreaterThan(JSON.stringify(big).length);
  });
});

describe('SessionEvents', () => {
  function setup(capacity = 100) {
    const sent: AgentSessionEvent[] = [];
    const ev = new SessionEvents('sid-1', capacity, (e) => sent.push(e));
    const seqs = (cid: string) => sent.filter((e) => e.cid === cid).map((e) => e.seq);
    return { ev, sent, seqs };
  }

  test('补发后接着实时推送，不漏不重', () => {
    const { ev, seqs } = setup();
    ev.publish({ n: 1 });
    ev.publish({ n: 2 });
    ev.subscribe('c1', 1);
    ev.publish({ n: 3 });
    expect(seqs('c1')).toEqual([2, 3]);
  });

  test('订阅前没有订阅者时不发', () => {
    const { ev, sent } = setup();
    ev.publish({ n: 1 });
    expect(sent).toEqual([]);
  });

  test('afterSeq 大于最新序号回 BAD_REQUEST，不登记', () => {
    const { ev, sent } = setup();
    ev.publish({ n: 1 });
    expect(failure(() => ev.subscribe('c1', 2)).error.code).toBe('BAD_REQUEST');
    ev.publish({ n: 2 });
    expect(sent).toEqual([]);
  });

  test('afterSeq 等于最新序号：不补发，只收新的', () => {
    const { ev, seqs } = setup();
    ev.publish({});
    ev.subscribe('c1', 1);
    expect(seqs('c1')).toEqual([]);
    ev.publish({});
    expect(seqs('c1')).toEqual([2]);
  });

  test('早于保留范围回 STREAM_GAP 带 oldestSeq；正好在边界上的不算', () => {
    const { ev, seqs } = setup(3);
    for (let i = 0; i < 5; i++) ev.publish({ i });
    const f = failure(() => ev.subscribe('c1', 1));
    expect(f.error.code).toBe('STREAM_GAP');
    expect(f.error.data).toEqual({ oldestSeq: 3 });
    ev.subscribe('c2', 2);
    expect(seqs('c2')).toEqual([3, 4, 5]);
    ev.publish({});
    expect(seqs('c1')).toEqual([]);
  });

  test('同一 cid 重复订阅以最后一次为准，实时事件只收一份', () => {
    const { ev, seqs } = setup();
    ev.publish({});
    ev.publish({});
    ev.subscribe('c1', 0);
    ev.subscribe('c1', 1);
    expect(seqs('c1')).toEqual([1, 2, 2]);
    ev.publish({});
    expect(seqs('c1')).toEqual([1, 2, 2, 3]);
  });

  test('多个订阅者各自收到同一序号；取消一个不影响另一个', () => {
    const { ev, seqs } = setup();
    ev.subscribe('c1', 0);
    ev.subscribe('c2', 0);
    ev.publish({});
    ev.unsubscribe('c1');
    ev.publish({});
    expect(seqs('c1')).toEqual([1]);
    expect(seqs('c2')).toEqual([1, 2]);
    ev.unsubscribeAll();
    ev.publish({});
    expect(seqs('c2')).toEqual([1, 2]);
  });

  test('事件帧带 sid、cid、seq 和原样的 msg', () => {
    const { ev, sent } = setup();
    const m = { type: 'assistant', x: 1 };
    ev.subscribe('c1', 0);
    ev.publish(m);
    expect(sent).toEqual([{ ch: 'session', sid: 'sid-1', seq: 1, cid: 'c1', msg: m }]);
  });
});
