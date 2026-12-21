// 会话事件：编号、占位事件、环形缓冲、订阅（规格 session-event-stream，design.md 决策 9）。
//
// - 每个会话一个 SessionEvents：事件序号从 1 开始连续编号，最近 capacity 条留在内存的环形缓冲里。
// - 放进缓冲之前检查 claude 的消息：msg 嵌套超过 MAX_JSON_DEPTH - 1 层的换成 too_deep 占位事件（不编码）；
//   深度合格后编码，放进事件帧（cid 按最长 ID 估算）超过 MAX_FRAME_BYTES 的换成 too_large 占位事件，带原消息的字节数。
// - subscribe 先按序补发 afterSeq 之后的事件，再把 cid 登记为实时订阅者，中间不让出执行权，所以不漏不重。
//   同一 cid 重复订阅以最后一次为准（登记用集合，不会收到两份实时事件）。
import { MAX_FRAME_BYTES, MAX_ID_LENGTH, MAX_JSON_DEPTH, encodeFrame, rpcError, valueDepthExceeds } from '@moor/protocol';
import type { AgentSessionEvent, EventOmittedEvent } from '@moor/protocol';
import { RpcFailure } from './connection.ts';

export type EventMsg = Record<string, unknown>;

export interface StoredEvent {
  seq: number;
  msg: EventMsg;
}

/** 事件帧里 msg 以外部分的字节数上界：sid、cid 按最长 ID，seq 按最大的安全整数。 */
const FRAME_OVERHEAD_BYTES =
  Buffer.byteLength(
    encodeFrame({
      ch: 'session',
      sid: 'x'.repeat(MAX_ID_LENGTH),
      seq: Number.MAX_SAFE_INTEGER,
      cid: 'x'.repeat(MAX_ID_LENGTH),
      msg: {},
    }),
    'utf8',
  ) - 2; // 去掉 "{}"

/**
 * 把 claude 的一条消息换成可以放进事件帧的 msg：合格的原样返回（同一个对象，不复制、不改动），
 * 超限的返回占位事件。
 */
export function toEventMsg(msg: EventMsg): EventMsg {
  // 先查深度再编码：深层对象的 JSON.stringify 耗时随深度平方增长
  if (valueDepthExceeds(msg, MAX_JSON_DEPTH - 1)) {
    const omitted: EventOmittedEvent = { type: 'moor_event_omitted', reason: 'too_deep' };
    return omitted;
  }
  const bytes = Buffer.byteLength(JSON.stringify(msg), 'utf8');
  if (bytes + FRAME_OVERHEAD_BYTES > MAX_FRAME_BYTES) {
    const omitted: EventOmittedEvent = { type: 'moor_event_omitted', reason: 'too_large', bytes };
    return omitted;
  }
  return msg;
}

/** 固定容量的环形缓冲，按序号存事件。 */
export class EventRing {
  readonly capacity: number;
  private readonly items: StoredEvent[] = [];
  private start = 0;
  private last = 0;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new RangeError('capacity must be a positive integer');
    this.capacity = capacity;
  }

  /** 最新的序号，还没有事件时为 0。 */
  get lastSeq(): number {
    return this.last;
  }

  /** 保留的最早序号；还没有事件时为 1。 */
  get oldestSeq(): number {
    return this.last - this.items.length + 1;
  }

  /** 分配下一个序号并存入，返回存入的事件。 */
  append(msg: EventMsg): StoredEvent {
    const ev: StoredEvent = { seq: this.last + 1, msg };
    this.last = ev.seq;
    if (this.items.length < this.capacity) this.items.push(ev);
    else {
      this.items[this.start] = ev;
      this.start = (this.start + 1) % this.capacity;
    }
    return ev;
  }

  /** 序号大于 afterSeq 的全部事件，按序。调用方先确认 afterSeq 在保留范围内。 */
  since(afterSeq: number): StoredEvent[] {
    const out: StoredEvent[] = [];
    const n = this.items.length;
    const skip = Math.max(0, afterSeq - this.oldestSeq + 1);
    for (let i = skip; i < n; i++) out.push(this.items[(this.start + i) % n]!);
    return out;
  }
}

/** 一个会话的事件：缓冲加订阅者。send 发一条事件帧给一个 cid。 */
export class SessionEvents {
  readonly sid: string;
  private readonly ring: EventRing;
  private readonly subscribers = new Set<string>();
  private readonly send: (event: AgentSessionEvent) => void;

  constructor(sid: string, capacity: number, send: (event: AgentSessionEvent) => void) {
    this.sid = sid;
    this.ring = new EventRing(capacity);
    this.send = send;
  }

  get lastSeq(): number {
    return this.ring.lastSeq;
  }

  /** 编号、存入缓冲、推给当前的订阅者。返回分配的序号。 */
  publish(msg: EventMsg): number {
    const ev = this.ring.append(msg);
    for (const cid of this.subscribers) this.send({ ch: 'session', sid: this.sid, seq: ev.seq, cid, msg: ev.msg });
    return ev.seq;
  }

  /**
   * afterSeq 大于最新序号抛 BAD_REQUEST；早于保留范围抛 STREAM_GAP（data 为 {oldestSeq}）。
   * 否则补发后登记为实时订阅者（同步完成，中间不让出执行权）。
   */
  subscribe(cid: string, afterSeq: number): void {
    if (afterSeq > this.ring.lastSeq) throw new RpcFailure(rpcError('BAD_REQUEST', 'afterSeq is beyond the latest event'));
    const oldest = this.ring.oldestSeq;
    if (afterSeq < oldest - 1) {
      throw new RpcFailure(rpcError('STREAM_GAP', 'requested events are no longer retained', { oldestSeq: oldest }));
    }
    // 重复订阅：先取消，补发从新的 afterSeq 开始，再重新登记
    this.subscribers.delete(cid);
    for (const ev of this.ring.since(afterSeq)) this.send({ ch: 'session', sid: this.sid, seq: ev.seq, cid, msg: ev.msg });
    this.subscribers.add(cid);
  }

  unsubscribe(cid: string): void {
    this.subscribers.delete(cid);
  }

  unsubscribeAll(): void {
    this.subscribers.clear();
  }
}
