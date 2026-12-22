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
} from '@moor/protocol';
import type { AgentStreamFrame, RpcError } from '@moor/protocol';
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
   * 注册时流已经结束的，立即（在微任务里）调用。
   */
  onAbort(listener: (reason: AbortReason) => void): void;
  /** 打开完成时调用：打开中被取消了就以 'cancel' 收尾，抛 RpcFailure(CANCELLED)。 */
  throwIfCancelled(): void;

  // --- 'out' 方向 ---
  /**
   * 发一块数据：按额度和 STREAM_MAX_DATA_BYTES 切成帧，每帧前等额度、看积压。stderr 为 true 时用 DATA_STDERR。
   * 同一个流上的 write、end、fail 按调用顺序排队发出。全部发出后完成，返回 true；流在此之前结束了返回 false。
   */
  write(data: Uint8Array, options?: { stderr?: boolean }): Promise<boolean>;

  // --- 'in' 方向 ---
  /** 收到使用端的数据（按顺序）。只能注册一个。 */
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

export class StreamManager {
  constructor(options: StreamManagerOptions) {
    void options;
    void [MAX_STREAMS_PER_CONNECTION, STREAM_CREDIT_BATCH_BYTES, STREAM_MAX_DATA_BYTES, STREAM_WINDOW_BYTES];
  }

  /**
   * 登记一个流，状态为"打开中"。同一个 cid 上已有这个 streamId、或已有 MAX_STREAMS_PER_CONNECTION 个未结束的流时，
   * 抛 RpcFailure(BAD_REQUEST)（管理端已经拦过，这里是第二道）。
   */
  register(cid: string, streamId: number, direction: StreamDirection): StreamHandle {
    void cid;
    void streamId;
    void direction;
    throw new Error('not implemented');
  }

  /** 打开的 RPC 已经回了结果：排着的帧按顺序发出。打开中记下的违规在这里处理。 */
  opened(cid: string, streamId: number): void {
    void cid;
    void streamId;
    throw new Error('not implemented');
  }

  /** 打开的 RPC 回了错误：以 'open_failed' 收尾并注销，不发帧。 */
  openFailed(cid: string, streamId: number): void {
    void cid;
    void streamId;
    throw new Error('not implemented');
  }

  /** 处理管理端转来的一个流帧（见文件头"帧的处理"）。 */
  handleFrame(frame: AgentStreamFrame): void {
    void frame;
    throw new Error('not implemented');
  }

  /** 使用端断开：这个 cid 的全部流以 'client_gone' 收尾，不发帧。 */
  dropClient(cid: string): void {
    void cid;
    throw new Error('not implemented');
  }

  /** 和管理端断开：全部流以 'disconnect' 收尾，不发帧。 */
  dropAll(): void {
    throw new Error('not implemented');
  }

  /** 未结束的流的个数（测试用）。 */
  get size(): number {
    throw new Error('not implemented');
  }
}
