// 事件编号、环形缓冲、占位事件、订阅的单元测试（tasks 8.3）。
import { MAX_FRAME_BYTES, MAX_ID_LENGTH, MAX_JSON_DEPTH, encodeFrame } from '@deepsea/protocol';
import type { AgentSessionEvent } from '@deepsea/protocol';
import { describe, expect, test } from 'vitest';
import { RpcFailure } from '../src/connection.ts';
import { EventRing, REPLAY_PAUSE_BYTES, SessionEvents, toEventMsg } from '../src/events.ts';
import { backlogOnlyFlow } from '../src/flow-control.ts';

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
    expect(toEventMsg(nested(MAX_JSON_DEPTH))).toEqual({ type: 'deepsea_event_omitted', reason: 'too_deep' });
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
      type: 'deepsea_event_omitted',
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

// design.md 决策 9：补发按发送积压分批（统一审查第 2 轮安全-1、功能-1）。
describe('SessionEvents 按积压分批补发', () => {
  function setup(capacity = 100) {
    const sent: AgentSessionEvent[] = [];
    let backlog = 0;
    const ev = new SessionEvents('sid-1', capacity, (e) => sent.push(e), backlogOnlyFlow(() => backlog));
    const seqs = (cid: string) => sent.filter((e) => e.cid === cid).map((e) => e.seq);
    return { ev, sent, seqs, setBacklog: (n: number) => (backlog = n) };
  }
  const settled = async (p: Promise<unknown>) => {
    let state = 'pending';
    p.then(() => (state = 'resolved'), () => (state = 'rejected'));
    await new Promise((r) => setTimeout(r, 0));
    return state;
  };

  test('积压低于上限时同步补发完并转为实时订阅者', async () => {
    const { ev, seqs } = setup();
    for (let i = 0; i < 5; i++) ev.publish({ i });
    const p = ev.subscribe('c1', 0);
    expect(seqs('c1')).toEqual([1, 2, 3, 4, 5]);
    await expect(p).resolves.toBeUndefined();
    ev.publish({});
    expect(seqs('c1')).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('积压达到上限就停下；降下来后接着补发，期间的新事件按序接在后面，不缺不重', async () => {
    const { ev, sent, seqs, setBacklog } = setup();
    for (let i = 0; i < 3; i++) ev.publish({ i });
    setBacklog(REPLAY_PAUSE_BYTES);
    const p = ev.subscribe('c1', 0);
    expect(sent).toEqual([]);
    ev.publish({ live: 1 });
    ev.publish({ live: 2 });
    expect(sent).toEqual([]);
    expect(await settled(p)).toBe('pending');
    setBacklog(REPLAY_PAUSE_BYTES - 1);
    await expect(p).resolves.toBeUndefined();
    expect(seqs('c1')).toEqual([1, 2, 3, 4, 5]);
    ev.publish({});
    expect(seqs('c1')).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('每写一条之前都看积压：中途积压升高就停在当前位置', async () => {
    const sent: AgentSessionEvent[] = [];
    let backlog = 0;
    const ev = new SessionEvents(
      'sid-1',
      100,
      (e) => {
        sent.push(e);
        if (sent.length === 3) backlog = REPLAY_PAUSE_BYTES;
      },
      backlogOnlyFlow(() => backlog),
    );
    for (let i = 0; i < 6; i++) ev.publish({ i });
    const p = ev.subscribe('c1', 0);
    expect(sent.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(await settled(p)).toBe('pending');
    backlog = 0;
    await expect(p).resolves.toBeUndefined();
    expect(sent.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('等待期间游标指向的事件被淘汰：取消订阅，以 STREAM_GAP 失败，带当时的 oldestSeq', async () => {
    const { ev, sent, setBacklog } = setup(3);
    for (let i = 0; i < 3; i++) ev.publish({ i });
    setBacklog(REPLAY_PAUSE_BYTES);
    const p = ev.subscribe('c1', 0);
    // p1b design.md 决策 10：淘汰在 publish 追加之后就检查（暂停期间没有 pump 在跑），第 1 条被挤出的那一刻
    // 就失败，oldestSeq 是那时保留的最早序号 2（P1a 时在 pump 恢复后才检查，那时是 4）
    ev.publish({ more: 0 });
    expect(await settled(p)).toBe('rejected');
    const err = await p.then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RpcFailure);
    expect((err as RpcFailure).error.code).toBe('STREAM_GAP');
    expect((err as RpcFailure).error.data).toEqual({ oldestSeq: 2 });
    for (let i = 1; i < 3; i++) ev.publish({ more: i });
    setBacklog(0);
    await new Promise((r) => setTimeout(r, 30));
    ev.publish({});
    expect(sent).toEqual([]);
  });

  test('补发中取消（unsubscribe、unsubscribeAll）：停止补发，Promise 正常完成，之后不再收事件', async () => {
    const { ev, sent, setBacklog } = setup();
    for (let i = 0; i < 3; i++) ev.publish({ i });
    setBacklog(REPLAY_PAUSE_BYTES);
    const p1 = ev.subscribe('c1', 0);
    const p2 = ev.subscribe('c2', 0);
    ev.unsubscribe('c1');
    await expect(p1).resolves.toBeUndefined();
    ev.unsubscribeAll();
    await expect(p2).resolves.toBeUndefined();
    setBacklog(0);
    await new Promise((r) => setTimeout(r, 30));
    ev.publish({});
    expect(sent).toEqual([]);
  });

  test('unsubscribeAll 带失败原因（会话被释放）：补发中的订阅以它失败，实时订阅者照常取消', async () => {
    const { ev, sent, setBacklog } = setup();
    for (let i = 0; i < 3; i++) ev.publish({ i });
    ev.subscribe('live', 3);
    setBacklog(REPLAY_PAUSE_BYTES);
    const p = ev.subscribe('c1', 0);
    const failure = new RpcFailure({ code: 'NO_SUCH_SESSION', message: 'no such session' });
    ev.unsubscribeAll(failure);
    await expect(p).rejects.toBe(failure);
    setBacklog(0);
    ev.publish({});
    expect(sent).toEqual([]);
  });

  test('补发中同一 cid 重新订阅：旧的补发停止并正常完成，从新的 afterSeq 补发，实时事件只收一份', async () => {
    const { ev, seqs, setBacklog } = setup();
    for (let i = 0; i < 4; i++) ev.publish({ i });
    setBacklog(REPLAY_PAUSE_BYTES);
    const p1 = ev.subscribe('c1', 0);
    const p2 = ev.subscribe('c1', 2);
    await expect(p1).resolves.toBeUndefined();
    setBacklog(0);
    await expect(p2).resolves.toBeUndefined();
    expect(seqs('c1')).toEqual([3, 4]);
    ev.publish({});
    expect(seqs('c1')).toEqual([3, 4, 5]);
  });

  test('检查不通过时同步抛出，不登记', () => {
    const { ev, sent, setBacklog } = setup();
    ev.publish({});
    setBacklog(REPLAY_PAUSE_BYTES);
    expect(failure(() => ev.subscribe('c1', 5)).error.code).toBe('BAD_REQUEST');
    setBacklog(0);
    ev.publish({});
    expect(sent).toEqual([]);
  });
});

describe('订阅者数不算审计订阅（p2-manager 任务 10.3，决策 15）', () => {
  test('cid 为 mgr 的订阅不算；它来去不触发 onSubscribersChanged，普通订阅照常算', async () => {
    const ev = new SessionEvents('sid-1', 10, () => {});
    const changes: number[] = [];
    ev.onSubscribersChanged = (n) => changes.push(n);
    await ev.subscribe('mgr', 0);
    expect(ev.stateOf('mgr')).toBe('live');
    expect(ev.subscriberCount).toBe(0);
    expect(changes).toEqual([]);
    await ev.subscribe('c1', 0);
    expect(ev.subscriberCount).toBe(1);
    ev.unsubscribe('mgr');
    expect(ev.subscriberCount).toBe(1);
    ev.unsubscribe('c1');
    expect(ev.subscriberCount).toBe(0);
    expect(changes).toEqual([1, 0]);
  });

  test('补发中的 mgr 订阅（游标）也不算', async () => {
    const sent: AgentSessionEvent[] = [];
    let backlog = REPLAY_PAUSE_BYTES; // 积压超限：订阅停在补发中
    const ev = new SessionEvents('sid-1', 10, (e) => sent.push(e), backlogOnlyFlow(() => backlog));
    ev.publish({ type: 'x' });
    const p = ev.subscribe('mgr', 0);
    expect(ev.stateOf('mgr')).toBe('replaying');
    expect(ev.subscriberCount).toBe(0);
    backlog = 0;
    ev.unsubscribe('mgr');
    await p.catch(() => {});
  });
});
