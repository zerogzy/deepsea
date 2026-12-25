// 中转端的流管理（规格 stream-channel 中转端的部分，p1b-files-and-streams design.md 决策 3、4）。
//
// 流按 (cid, streamId) 登记。打开流的处理函数（exec.stream、fs.download、fs.upload）一开始就同步调用 register
// 登记，状态是"打开中"；连接层在打开的 RPC 回了结果之后调 opened()，回了错误之后调 openFailed()。
//
// 数据方向：
// - 'out'（exec.stream、fs.download）：中转端发 DATA / DATA_STDERR，使用端补 CREDIT。只收 CREDIT、CANCEL。
// - 'in'（fs.upload）：使用端发 DATA，最后发 END，中转端补 CREDIT。只收 DATA、END、CANCEL。
//
// 额度（决策 3）：窗口 STREAM_WINDOW_BYTES，打开后双方直接按它开始。
// - 'out'：write 每发一帧前要有额度；额度不够就等 CREDIT。收到的额度合计超过已发总数，判违规。
// - 'in'：收到的数据合计超过窗口加已补总数，判违规。consumed(n) 记下已消费的字节，攒满
//   STREAM_CREDIT_BATCH_BYTES 补一次 CREDIT（END 之后不再补）。
//
// 发数据前看积压：每发一个 DATA / DATA_STDERR 之前，backlog() 不低于 STREAM_BACKLOG_PAUSE_BYTES 就每
// STREAM_BACKLOG_POLL_MS 再看一次，降下来再发。
//
// 帧的处理（handleFrame）：
// - 未登记的流的帧：丢弃，不写日志（流结束前后帧在路上交错是正常的）。
// - 已登记的流收到这个方向不该收的操作码、或额度违规：结束这个流，发 ERROR BAD_REQUEST，以 'violation' 收尾。
// - CANCEL：结束这个流，发 ERROR CANCELLED，以 'cancel' 收尾。
// - 打开中收到的 CANCEL：记下"已取消"，不发帧；处理函数打开完成时调 throwIfCancelled()，看到标记就以
//   'cancel' 收尾并抛 RpcFailure(CANCELLED)，打开的 RPC 以 CANCELLED 失败。
//   打开中收到的其他帧按违规记下，opened() 时（结果已经发出）立即发 ERROR BAD_REQUEST 并收尾。
//
// 终止帧：每个打开成功的流恰好一个 END 或 ERROR，发出后注销；之后 write 返回 false，end / fail 不再发帧。
// 打开成功之前（opened() 之前）write、end、fail 的帧先排着，opened() 之后按顺序发出：结果总在流帧之前。
//
// 收尾（onAbort 注册的回调，各调用一次）：
// - 'cancel'：使用端取消（已经发了 ERROR CANCELLED）；
// - 'violation'：违规（已经发了 ERROR BAD_REQUEST）；
// - 'client_gone'：这个 cid 的使用端断开（dropClient），不发帧；
// - 'disconnect'：和管理端的连接断开（dropAll），不发帧；
// - 'open_failed'：打开的 RPC 回了错误（openFailed），不发帧。
// 处理函数自己调 fail() 结束的流不调收尾回调（它自己知道要收什么）。
import {
  MAX_STREAMS_PER_CONNECTION,
  STREAM_CREDIT_BATCH_BYTES,
  STREAM_MAX_DATA_BYTES,
  STREAM_WINDOW_BYTES,
  rpcError,
  streamEndFrame,
  streamErrorFrame,
} from '@deepsea/protocol';
import type { AgentStreamFrame, RpcError, StreamFrame } from '@deepsea/protocol';
import { RpcFailure } from './connection.ts';
import type { AgentLogger } from './connection.ts';

/** 发数据前，到管理端的积压不低于这个值就先等（design.md 决策 4，沿用 events.ts 的 REPLAY_PAUSE_BYTES）。 */
export const STREAM_BACKLOG_PAUSE_BYTES = 1024 * 1024;
/** 积压高时再看一次的间隔。 */
export const STREAM_BACKLOG_POLL_MS = 5;

export type StreamDirection = 'out' | 'in';

export type AbortReason = 'cancel' | 'violation' | 'client_gone' | 'disconnect' | 'open_failed';

export interface StreamManagerOptions {
  /** 发一个流帧给管理端（带 cid）。没连上时返回 false。 */
  send(frame: AgentStreamFrame): boolean;
  /** 到管理端的发送积压（字节）。 */
  backlog(): number;
  logger?: AgentLogger;
}

/** 一个登记了的流，交给打开它的处理函数。 */
export interface StreamHandle {
  readonly cid: string;
  readonly streamId: number;
  readonly direction: StreamDirection;
  /** 已经结束（发了终止帧，或者已收尾）。 */
  readonly ended: boolean;
  /**
   * 收尾回调：流因为取消、违规、使用端断开、和管理端断开、打开失败而结束时调用一次。
   * 注册时流已经因此结束的，在微任务里调用。
   */
  onAbort(listener: (reason: AbortReason) => void): void;
  /** 打开完成时调用：打开中被取消了（或使用端已断开），就以 'cancel' 收尾，抛 RpcFailure(CANCELLED)。 */
  throwIfCancelled(): void;

  // --- 'out' 方向 ---
  /**
   * 发一块数据：按额度和 STREAM_MAX_DATA_BYTES 切成帧，每帧前等额度、看积压。stderr 为 true 时用 DATA_STDERR。
   * 同一个流上的 write、end、fail 按调用顺序排队发出。全部发出后完成，返回 true；流在此之前结束了返回 false。
   */
  write(data: Uint8Array, options?: { stderr?: boolean }): Promise<boolean>;

  // --- 'in' 方向 ---
  /** 收到使用端的数据（按顺序）。只能注册一个；注册之前收到的先存着。 */
  onData(listener: (data: Uint8Array) => void): void;
  /** 收到使用端的 END。只能注册一个。 */
  onEnd(listener: () => void): void;
  /** 记下已经消费（写进文件）的字节数，攒满 STREAM_CREDIT_BATCH_BYTES 补一次 CREDIT。 */
  consumed(bytes: number): void;

  // --- 结束 ---
  /** 成功结束：排在已有的 write 之后发 END（载荷为 value），然后注销。 */
  end(value?: Record<string, unknown>): Promise<void>;
  /** 失败结束：排在已有的 write 之后发 ERROR，然后注销。 */
  fail(error: RpcError): Promise<void>;
}

const key = (cid: string, streamId: number): string => `${cid}\u0000${streamId}`;

class Entry implements StreamHandle {
  readonly cid: string;
  readonly streamId: number;
  readonly direction: StreamDirection;
  state: 'opening' | 'open' | 'ended' = 'opening';
  /** 打开中收到了 CANCEL。 */
  cancelPending = false;
  /** 打开中收到了不该收的帧。 */
  violationPending = false;
  /** 以收尾结束时的原因（正常 end / fail 时为 undefined）。 */
  abortReason: AbortReason | undefined;
  /** 'out'：已发出的数据字节、收到的额度合计。 */
  sent = 0;
  credited = 0;
  /** 'in'：收到的数据字节、补出去的额度合计、已消费还没补的字节、是否收到了 END。 */
  received = 0;
  granted = 0;
  unacked = 0;
  inEnded = false;
  /** 登记它的那一次打开请求（连接层给的标记）；opened、openFailed 只认同一次请求的（统一审查第 1 轮 F-agent-2）。 */
  readonly openToken: object | undefined;
  private readonly owner: StreamManager;
  private readonly abortListeners: Array<(reason: AbortReason) => void> = [];
  private dataListener: ((data: Uint8Array) => void) | undefined;
  private endListener: (() => void) | undefined;
  private readonly early: Uint8Array[] = [];
  private earlyEnd = false;
  private tail: Promise<unknown> = Promise.resolve();
  private openedResolve!: () => void;
  private readonly openedP: Promise<void>;
  private wake: (() => void) | undefined;

  constructor(owner: StreamManager, cid: string, streamId: number, direction: StreamDirection, openToken?: object) {
    this.openToken = openToken;
    this.owner = owner;
    this.cid = cid;
    this.streamId = streamId;
    this.direction = direction;
    this.openedP = new Promise((r) => (this.openedResolve = r));
  }

  get ended(): boolean {
    return this.state === 'ended';
  }

  onAbort(listener: (reason: AbortReason) => void): void {
    if (this.state === 'ended') {
      const reason = this.abortReason;
      if (reason !== undefined) queueMicrotask(() => this.callAbort(listener, reason));
      return;
    }
    this.abortListeners.push(listener);
  }

  throwIfCancelled(): void {
    if (this.state === 'opening' && this.cancelPending) this.owner.abort(this, 'cancel');
    if (this.state === 'ended') throw new RpcFailure(rpcError('CANCELLED', 'stream cancelled'));
  }

  write(data: Uint8Array, options: { stderr?: boolean } = {}): Promise<boolean> {
    const op = options.stderr === true ? 'data_stderr' : 'data';
    return this.enqueue(async () => {
      await this.openedP;
      let off = 0;
      while (off < data.byteLength) {
        while (this.state === 'open' && this.sent >= STREAM_WINDOW_BYTES + this.credited) await this.waitCredit();
        while (this.state === 'open' && this.owner.backlog() >= STREAM_BACKLOG_PAUSE_BYTES) {
          await new Promise((r) => setTimeout(r, STREAM_BACKLOG_POLL_MS));
        }
        if (this.state !== 'open') return false;
        const n = Math.min(STREAM_WINDOW_BYTES + this.credited - this.sent, STREAM_MAX_DATA_BYTES, data.byteLength - off);
        this.owner.sendFrame(this.cid, { op, streamId: this.streamId, data: data.subarray(off, off + n) });
        this.sent += n;
        off += n;
      }
      return this.state === 'open';
    });
  }

  onData(listener: (data: Uint8Array) => void): void {
    this.dataListener = listener;
    for (const d of this.early.splice(0)) listener(d);
  }

  onEnd(listener: () => void): void {
    this.endListener = listener;
    if (this.earlyEnd) {
      this.earlyEnd = false;
      listener();
    }
  }

  consumed(bytes: number): void {
    if (this.state !== 'open' || this.inEnded) return;
    this.unacked += bytes;
    if (this.unacked < STREAM_CREDIT_BATCH_BYTES) return;
    const credit = Math.min(this.unacked, STREAM_WINDOW_BYTES);
    this.unacked -= credit;
    this.granted += credit;
    this.owner.sendFrame(this.cid, { op: 'credit', streamId: this.streamId, credit });
  }

  end(value?: Record<string, unknown>): Promise<void> {
    return this.enqueue(async () => {
      await this.openedP;
      if (this.state !== 'open') return;
      this.owner.finish(this, streamEndFrame(this.streamId, value));
    });
  }

  fail(error: RpcError): Promise<void> {
    return this.enqueue(async () => {
      await this.openedP;
      if (this.state !== 'open') return;
      this.owner.finish(this, streamErrorFrame(this.streamId, error));
    });
  }

  // --- StreamManager 用 ---

  markOpened(): void {
    this.state = 'open';
    this.openedResolve();
  }

  /** 结束：唤醒等着的发送，让排队的任务看到结束后返回。 */
  markEnded(reason: AbortReason | undefined): void {
    this.state = 'ended';
    this.abortReason = reason;
    this.openedResolve();
    this.creditArrived();
    if (reason === undefined) return;
    for (const l of this.abortListeners.splice(0)) this.callAbort(l, reason);
  }

  creditArrived(): void {
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  deliver(data: Uint8Array): void {
    // 解码出的数据可能是收到的消息的视图，交出去之前拷贝
    const copy = Uint8Array.from(data);
    if (this.dataListener !== undefined) this.dataListener(copy);
    else this.early.push(copy);
  }

  deliverEnd(): void {
    if (this.endListener !== undefined) this.endListener();
    else this.earlyEnd = true;
  }

  private waitCredit(): Promise<void> {
    return new Promise((r) => (this.wake = r));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private callAbort(listener: (reason: AbortReason) => void, reason: AbortReason): void {
    try {
      listener(reason);
    } catch {
      this.owner.logError();
    }
  }
}

export class StreamManager {
  private readonly streams = new Map<string, Entry>();
  private readonly options: StreamManagerOptions;

  constructor(options: StreamManagerOptions) {
    this.options = options;
  }

  /**
   * 登记一个流，状态为"打开中"。同一个 cid 上已有这个 streamId、或已有 MAX_STREAMS_PER_CONNECTION 个未结束的流时，
   * 抛 RpcFailure(BAD_REQUEST)（管理端已经拦过，这里是第二道）。
   */
  register(cid: string, streamId: number, direction: StreamDirection, openToken?: object): StreamHandle {
    if (this.streams.has(key(cid, streamId))) throw new RpcFailure(rpcError('BAD_REQUEST', 'duplicate stream id'));
    let count = 0;
    for (const e of this.streams.values()) if (e.cid === cid) count++;
    if (count >= MAX_STREAMS_PER_CONNECTION) throw new RpcFailure(rpcError('BAD_REQUEST', 'too many streams'));
    const entry = new Entry(this, cid, streamId, direction, openToken);
    this.streams.set(key(cid, streamId), entry);
    return entry;
  }

  /**
   * 打开的 RPC 已经回了结果：排着的帧按顺序发出。打开中记下的取消、违规在这里处理。
   * 给了 openToken 时只处理同一次请求登记的流：同一个键上可能是别的请求登记的（ID 重复被拒、管理端重启后 cid 重用）。
   */
  opened(cid: string, streamId: number, openToken?: object): void {
    const entry = this.streams.get(key(cid, streamId));
    if (entry === undefined || entry.state !== 'opening') return;
    if (openToken !== undefined && entry.openToken !== openToken) return;
    entry.markOpened();
    if (entry.cancelPending) this.abort(entry, 'cancel');
    else if (entry.violationPending) this.abort(entry, 'violation');
  }

  /**
   * 打开的 RPC 回了错误：以 'open_failed' 收尾并注销，不发帧。只处理还在打开中的流；给了 openToken 时只处理
   * 同一次请求登记的流：register 因 streamId 重复失败时，同 ID 的那个流（不论打开中还是已打开）不受影响。
   */
  openFailed(cid: string, streamId: number, openToken?: object): void {
    const entry = this.streams.get(key(cid, streamId));
    if (openToken !== undefined && entry?.openToken !== openToken) return;
    if (entry !== undefined && entry.state === 'opening') this.abort(entry, 'open_failed');
  }

  /** 处理管理端转来的一个流帧（见文件头"帧的处理"）。 */
  handleFrame(frame: AgentStreamFrame): void {
    const entry = this.streams.get(key(frame.cid, frame.streamId));
    if (entry === undefined) return;
    if (entry.state === 'opening') {
      if (frame.op === 'cancel') entry.cancelPending = true;
      else entry.violationPending = true;
      return;
    }
    if (frame.op === 'cancel') {
      this.abort(entry, 'cancel');
      return;
    }
    if (entry.direction === 'out') {
      if (frame.op !== 'credit') return this.violate(entry, 'unexpected_op');
      entry.credited += frame.credit;
      if (entry.credited > entry.sent) return this.violate(entry, 'credit_exceeds_sent');
      entry.creditArrived();
      return;
    }
    if (frame.op === 'data' && !entry.inEnded) {
      entry.received += frame.data.byteLength;
      if (entry.received > STREAM_WINDOW_BYTES + entry.granted) return this.violate(entry, 'window_exceeded');
      entry.deliver(frame.data);
      return;
    }
    if (frame.op === 'end' && !entry.inEnded) {
      entry.inEnded = true;
      entry.deliverEnd();
      return;
    }
    this.violate(entry, 'unexpected_op');
  }

  /** 使用端断开：这个 cid 的全部流以 'client_gone' 收尾，不发帧。 */
  dropClient(cid: string): void {
    for (const e of [...this.streams.values()]) if (e.cid === cid) this.abort(e, 'client_gone');
  }

  /** 和管理端断开：全部流以 'disconnect' 收尾，不发帧。 */
  dropAll(): void {
    for (const e of [...this.streams.values()]) this.abort(e, 'disconnect');
  }

  /** 未结束的流的个数（测试用）。 */
  get size(): number {
    return this.streams.size;
  }

  // --- Entry 用 ---

  backlog(): number {
    return this.options.backlog();
  }

  sendFrame(cid: string, frame: StreamFrame): void {
    this.options.send({ ...frame, cid } as AgentStreamFrame);
  }

  /** 发终止帧并注销（正常结束，不调收尾回调）。 */
  finish(entry: Entry, frame: StreamFrame): void {
    if (entry.state === 'ended') return;
    this.streams.delete(key(entry.cid, entry.streamId));
    this.sendFrame(entry.cid, frame);
    entry.markEnded(undefined);
  }

  /** 收尾：注销；已打开的流在取消、违规时发 ERROR；然后调收尾回调。 */
  abort(entry: Entry, reason: AbortReason): void {
    if (entry.state === 'ended') return;
    this.streams.delete(key(entry.cid, entry.streamId));
    if (entry.state === 'open') {
      if (reason === 'cancel') this.sendFrame(entry.cid, streamErrorFrame(entry.streamId, rpcError('CANCELLED', 'stream cancelled')));
      else if (reason === 'violation') {
        this.sendFrame(entry.cid, streamErrorFrame(entry.streamId, rpcError('BAD_REQUEST', 'stream protocol violation')));
      }
    }
    entry.markEnded(reason);
  }

  logError(): void {
    this.options.logger?.error('internal_error', { method: 'stream_abort', errorName: 'Error' });
  }

  private violate(entry: Entry, reason: string): void {
    // 不记载荷
    this.options.logger?.warn('stream_violation', { cid: entry.cid, streamId: entry.streamId, reason });
    this.abort(entry, 'violation');
  }
}
