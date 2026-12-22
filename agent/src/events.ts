// 会话事件：编号、占位事件、环形缓冲、订阅（规格 session-event-stream，design.md 决策 9）。
//
// - 每个会话一个 SessionEvents：事件序号从 1 开始连续编号，最近 capacity 条留在内存的环形缓冲里。
// - 放进缓冲之前检查 claude 的消息：msg 嵌套超过 MAX_JSON_DEPTH - 1 层的换成 too_deep 占位事件（不编码）；
//   深度合格后编码，放进事件帧（cid 按最长 ID 估算）超过 MAX_FRAME_BYTES 的换成 too_large 占位事件，带原消息的字节数。
// - subscribe 按发送积压分批补发（design.md 决策 9）：同步登记为"补发中"，游标从 afterSeq + 1 开始逐条写出，
//   每写一条前看发送积压，不低于 REPLAY_PAUSE_BYTES 就过 REPLAY_RETRY_MS 再看。游标追上最新序号时同步转为
//   实时订阅者，返回的 Promise 随之完成（订阅的响应因此在补发的事件之后）。补发中的订阅不收实时推送，新事件
//   由游标按序取到，所以不漏不重。等待期间游标指向的事件被淘汰时，取消订阅、以 STREAM_GAP 失败。
//   同一 cid 重复订阅以最后一次为准：先取消旧的（旧的补发停止，它的 Promise 正常完成）。
//   会话被释放时补发中的订阅以 NO_SUCH_SESSION 失败（规格 agent-session「已结束的会话最多保留 16 个」）。
//
// 游标推送（p1b-files-and-streams design.md 决策 10）：订阅有三种状态（SubscriptionState）：
// - 'replaying' 补发中：游标逐条发，subscribe 的 Promise 在追上后完成；
// - 'live' 实时：publish 时直接发；
// - 'lagging' 落后：游标逐条发，没有 Promise。
// publish 对每个实时订阅者先看 flow.isPaused(cid) 和 flow.backlog()：暂停或积压不低于 REPLAY_PAUSE_BYTES 时转为
// 落后，游标停在这条事件。补发中和落后共用 pump：cid 暂停时停下等 flow.onResume，积压高时每 REPLAY_RETRY_MS
// 再看，追上最新序号时转为实时。publish 追加之后检查淘汰：补发中的以 STREAM_GAP 失败；落后的取消订阅并调
// onLost(cid, oldestSeq)，由调用方发 subscription_lost。
//
// 调用方依赖的前提（任务 8.1 grep 的结论，引入落后状态后仍成立）：
// - publish 同步分配并返回序号：sessions.ts 的 publish() 用它记 event_omitted 日志。是否立即发给某个订阅者不影响返回值。
// - session.subscribe 的响应在补发完成后才回：SessionManager.subscribe 等 subscribe 的 Promise。补发中被暂停只让
//   游标停下，Promise 照样等到追上最新序号才完成；落后状态没有 Promise，不影响任何响应。
// - subscriberCount（P1a 无人值守的计时）：实时、补发中、落后的都算。落后的因淘汰被取消（subscription_lost）后
//   不再算，这时这个连接确实收不到事件，开始计时是对的。
// - unsubscribe / unsubscribeAll（client_gone、和管理端断开、会话被释放）：三种状态一样取消；落后的没有 Promise 要完成。
import { MAX_FRAME_BYTES, MAX_ID_LENGTH, MAX_JSON_DEPTH, encodeFrame, rpcError, valueDepthExceeds } from '@moor/protocol';
import type { AgentSessionEvent, EventOmittedEvent } from '@moor/protocol';
import { RpcFailure } from './connection.ts';
import { backlogOnlyFlow } from './flow-control.ts';
import type { FlowControl } from './flow-control.ts';

export type EventMsg = Record<string, unknown>;

export interface StoredEvent {
  seq: number;
  msg: EventMsg;
}

/** 发送积压不低于这个值时补发停下等待（design.md 决策 9）。 */
export const REPLAY_PAUSE_BYTES = 1024 * 1024;
/** 补发停下后多久再看一次积压。 */
export const REPLAY_RETRY_MS = 5;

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

  /** 序号为 seq 的事件；调用方先确认它在保留范围内。 */
  get(seq: number): StoredEvent {
    return this.items[(this.start + (seq - this.oldestSeq)) % this.items.length]!;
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

/** 订阅的状态（决策 10）。 */
export type SubscriptionState = 'replaying' | 'live' | 'lagging';

/** 落后的订阅因下一条要发的事件被淘汰而取消时调用：oldestSeq 是当前保留的最早序号。 */
export type SubscriptionLostListener = (cid: string, oldestSeq: number) => void;

interface Replay {
  /** 下一条要补发的序号。 */
  cursor: number;
  timer: NodeJS.Timeout | undefined;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/**
 * 一个会话的事件：缓冲加订阅者。send 发一条事件帧给一个 cid；backlog 返回到管理端连接的发送积压字节数。
 */
export class SessionEvents {
  readonly sid: string;
  private readonly ring: EventRing;
  /** 实时订阅者。 */
  private readonly subscribers = new Set<string>();
  /** 补发中的订阅。 */
  private readonly replays = new Map<string, Replay>();
  private readonly send: (event: AgentSessionEvent) => void;
  private readonly backlog: () => number;
  private readonly flow: FlowControl;
  private readonly onLost: SubscriptionLostListener;
  /** 订阅者数（实时的加补发中的）变化时调用（p1a design.md 决策 4：无人值守的计时）。 */
  onSubscribersChanged: ((count: number) => void) | undefined;
  private notifiedCount = 0;

  /**
   * flow：整个中转端共用的流控（暂停的 cid、到管理端的积压），默认从不暂停、积压为 0。
   * onLost：落后的订阅被淘汰时调用（见 SubscriptionLostListener）。
   */
  constructor(
    sid: string,
    capacity: number,
    send: (event: AgentSessionEvent) => void,
    flow: FlowControl = backlogOnlyFlow(() => 0),
    onLost: SubscriptionLostListener = () => {},
  ) {
    this.sid = sid;
    this.ring = new EventRing(capacity);
    this.send = send;
    this.flow = flow;
    this.onLost = onLost;
    this.backlog = () => flow.backlog();
  }

  /** cid 的订阅状态；没有订阅时为 undefined。 */
  stateOf(cid: string): SubscriptionState | undefined {
    if (this.subscribers.has(cid)) return 'live';
    if (this.replays.has(cid)) return 'replaying';
    return undefined;
  }

  get lastSeq(): number {
    return this.ring.lastSeq;
  }

  /** 订阅者数：实时订阅和补发中的都算。 */
  get subscriberCount(): number {
    return this.subscribers.size + this.replays.size;
  }

  private notify(): void {
    const n = this.subscriberCount;
    if (n === this.notifiedCount) return;
    this.notifiedCount = n;
    this.onSubscribersChanged?.(n);
  }

  /** 编号、存入缓冲、推给当前的订阅者。返回分配的序号。 */
  publish(msg: EventMsg): number {
    const ev = this.ring.append(msg);
    for (const cid of this.subscribers) this.send({ ch: 'session', sid: this.sid, seq: ev.seq, cid, msg: ev.msg });
    return ev.seq;
  }

  /**
   * afterSeq 大于最新序号抛 BAD_REQUEST；早于保留范围抛 STREAM_GAP（data 为 {oldestSeq}）。这两项检查和
   * "补发中"的登记都是同步的。返回的 Promise 在补发完成、转为实时订阅者时完成；补发中被淘汰时以
   * STREAM_GAP 失败；被取消时正常完成（会话被释放时以 NO_SUCH_SESSION 失败，见 unsubscribe）。
   */
  subscribe(cid: string, afterSeq: number): Promise<void> {
    if (afterSeq > this.ring.lastSeq) throw new RpcFailure(rpcError('BAD_REQUEST', 'afterSeq is beyond the latest event'));
    const oldest = this.ring.oldestSeq;
    if (afterSeq < oldest - 1) {
      throw new RpcFailure(rpcError('STREAM_GAP', 'requested events are no longer retained', { oldestSeq: oldest }));
    }
    this.drop(cid);
    const done = new Promise<void>((resolve, reject) => {
      const replay: Replay = { cursor: afterSeq + 1, timer: undefined, resolve, reject };
      this.replays.set(cid, replay);
      this.pump(cid, replay);
    });
    this.notify();
    return done;
  }

  private pump(cid: string, replay: Replay): void {
    replay.timer = undefined;
    if (this.replays.get(cid) !== replay) return;
    for (;;) {
      if (replay.cursor > this.ring.lastSeq) {
        this.replays.delete(cid);
        this.subscribers.add(cid);
        replay.resolve();
        return;
      }
      const oldest = this.ring.oldestSeq;
      if (replay.cursor < oldest) {
        this.replays.delete(cid);
        replay.reject(new RpcFailure(rpcError('STREAM_GAP', 'requested events are no longer retained', { oldestSeq: oldest })));
        this.notify();
        return;
      }
      if (this.backlog() >= REPLAY_PAUSE_BYTES) {
        replay.timer = setTimeout(() => this.pump(cid, replay), REPLAY_RETRY_MS);
        replay.timer.unref();
        return;
      }
      const ev = this.ring.get(replay.cursor);
      replay.cursor++;
      this.send({ ch: 'session', sid: this.sid, seq: ev.seq, cid, msg: ev.msg });
    }
  }

  /**
   * 取消 cid 的订阅（实时的或补发中的）；补发中的停止补发，它的 Promise 正常完成，给了 failure 时以它失败。
   */
  unsubscribe(cid: string, failure?: RpcFailure): void {
    this.drop(cid, failure);
    this.notify();
  }

  private drop(cid: string, failure?: RpcFailure): void {
    this.subscribers.delete(cid);
    const replay = this.replays.get(cid);
    if (replay !== undefined) {
      this.replays.delete(cid);
      if (replay.timer !== undefined) clearTimeout(replay.timer);
      if (failure === undefined) replay.resolve();
      else replay.reject(failure);
    }
  }

  /** 取消全部订阅；failure 的含义同 unsubscribe（会话被释放时，补发中的订阅以 NO_SUCH_SESSION 失败）。 */
  unsubscribeAll(failure?: RpcFailure): void {
    this.subscribers.clear();
    for (const cid of [...this.replays.keys()]) this.drop(cid, failure);
    this.notify();
  }
}
