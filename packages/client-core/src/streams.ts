// 使用端的流（规格 stream-channel 使用端的部分，p1b-files-and-streams design.md 决策 2、3、4、11）。
//
// DeepSeaClient 的 execStream、download、upload 建在这里的 StreamTable 上，client.ts 负责收发帧和连接状态：
// - 收到的合格流帧交给 handleFrame；连接断开时调 disconnected()；客户端关闭时调 closed()。
// - 发帧走 transport.send（二进制消息，不带 cid）；打开流用 transport.call 发打开的 RPC。
//
// 约定（决策 4、11）：
// - 流 ID：同一条连接上还没结束的流不重复。每条连接从 1 起递增分配（断开后重新从 1 起），到 MAX_STREAM_ID 后
//   回到 1，跳过还在用的。
//   一个流从发出打开请求起占用 ID 和名额，直到收到终止帧（END、ERROR）、打开失败、或连接断开才释放。
// - 同时超过 MAX_STREAMS_PER_CONNECTION 个流时本地排队，有名额释放时按顺序发出打开请求。
// - 外层的 Promise 在打开的 RPC 有结果时完成；打开失败时以 RpcCallError（中转端或管理端的错误）或 ClientError 失败。
// - 打开的 RPC 超时（ClientError('timeout')）：对这个流发 CANCEL，让中转端收尾，再以 'timeout' 失败。
// - result 在 END 到来时完成（END 的载荷用 parseStreamEnd 按方法校验）；ERROR 转成 RpcCallError（带错误码、data）；
//   连接断开以 ClientError('disconnected') 失败；客户端关闭以 ClientError('closed') 失败。
// - 违规（中转端超出额度、收到这个方向不该收的操作码、终止帧的载荷不合格）：发 CANCEL，以 ClientError('bad_response') 失败。
// - 下载和执行的数据交给 Readable：数据被读走后补额度，攒满 STREAM_CREDIT_BATCH_BYTES 补一次。用 'data' 事件读
//   就是读一块补一块；不读时额度用完，中转端停下。
// - 上传等打开成功后，按额度从 source 取数据，切成不超过 STREAM_MAX_DATA_BYTES 的块发出，source 读完后发 END，
//   再等中转端的 END。source 抛错时发 CANCEL，result 以该错误失败。
// - cancel()：还没结束的流发 CANCEL（排队中的直接移出队列），result（以及还没完成的外层 Promise）立即以
//   ClientError('cancelled') 失败，之后收到的这个流的数据丢弃；ID 和名额照上面的规则释放。已结束的流什么也不做。
// - 调用方要注意（统一审查第 1 轮 F-client-2、3、5、6）：
//   - 不读了要调 cancel()。只销毁 Readable 时，之后到达的数据被丢掉、不补额度，中转端停住，result 和 closed 不完成，
//     名额一直占着，直到连接断开。
//   - exec 的 stdout、stderr 共用一个流的额度，两路都要读（或 resume()）。只读一路时，另一路积满约一个窗口后整个流停住。
//   - 打开超时后本地立即释放名额，但管理端要等中转端回应打开的 RPC 才注销登记；中转端的打开卡住时，本地再开满
//     MAX_STREAMS_PER_CONNECTION 个流，最后一个会被管理端以 BAD_REQUEST 拒绝。
//   - 上传的 source 的 next() 一直不返回时，cancel()、断开、ERROR 都不会让它退出，source 的资源要等 next() 返回才释放；
//     result 和 closed 照常完成。
// - closed：ID 和名额释放时完成（终止帧、打开失败、排队中被取消、断开、关闭），不会失败。cancel() 之后用它等
//   中转端回应 CANCEL 的终止帧。
import { Readable } from 'node:stream';
import {
  MAX_STREAMS_PER_CONNECTION,
  MAX_STREAM_ID,
  STREAM_CREDIT_BATCH_BYTES,
  STREAM_MAX_DATA_BYTES,
  STREAM_WINDOW_BYTES,
  parseStreamEnd,
  parseStreamEndPayload,
  parseStreamErrorPayload,
} from '@deepsea/protocol';
import type { Method, ParamsOf, ResultOf, StreamFrame } from '@deepsea/protocol';
import { ClientError, RpcCallError } from './client.ts';

export interface ExecStreamParams {
  command: string;
  stdin?: string;
  cwd?: string;
  /** 命令的超时（毫秒），不给就不超时；范围同 exec。 */
  timeoutMs?: number;
}

export interface ExecStreamResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
}

export interface ExecStreamHandle {
  stdout: Readable;
  stderr: Readable;
  result: Promise<ExecStreamResult>;
  /** 这个流的 ID 和名额释放时完成，不会失败（见文件头）。 */
  closed: Promise<void>;
  cancel(): void;
}

export interface DownloadHandle {
  size: number;
  mtimeMs: number;
  data: Readable;
  result: Promise<{ bytes: number }>;
  /** 这个流的 ID 和名额释放时完成，不会失败（见文件头）。 */
  closed: Promise<void>;
  cancel(): void;
}

export interface UploadOptions {
  overwrite?: boolean;
  /** 每发出一块数据后调用，参数是累计发出的字节数。 */
  onProgress?: (bytes: number) => void;
}

export interface UploadHandle {
  /** 打开失败时也以它失败（上传没有外层的 Promise）。 */
  result: Promise<{ bytes: number }>;
  /** 这个流的 ID 和名额释放时完成，不会失败（见文件头）。 */
  closed: Promise<void>;
  cancel(): void;
}

export interface StreamTransport {
  /** 发一个流帧（不带 cid）；没连上时不发，返回 false。 */
  send(frame: StreamFrame): boolean;
  /** 发 RPC（client.ts 的 call）。 */
  call<M extends Method>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
}

export interface StreamTable {
  execStream(params: ExecStreamParams): Promise<ExecStreamHandle>;
  download(path: string): Promise<DownloadHandle>;
  upload(path: string, source: AsyncIterable<Uint8Array>, options?: UploadOptions): UploadHandle;
  /** 收到的合格流帧。 */
  handleFrame(frame: StreamFrame): void;
  /** 连接断开：未结束的流和排队中的流以 ClientError('disconnected') 失败。 */
  disconnected(): void;
  /** 客户端关闭：未结束的流和排队中的流以 ClientError('closed') 失败。 */
  closed(): void;
}

export function createStreamTable(transport: StreamTransport): StreamTable {
  /** 已发出打开请求、还占着 ID 和名额的流。 */
  const active = new Map<number, Entry>();
  /** 等名额的流，按调用顺序。 */
  const queue: Entry[] = [];
  let lastId = 0;

  const allocateId = (): number => {
    for (;;) {
      lastId = lastId >= MAX_STREAM_ID ? 1 : lastId + 1;
      if (!active.has(lastId)) return lastId;
    }
  };

  const send = (frame: StreamFrame): void => {
    transport.send(frame);
  };

  /** 释放 ID 和名额，按顺序发出排队的打开请求。 */
  const release = (e: Entry): void => {
    if (e.id !== 0 && active.get(e.id) === e) active.delete(e.id);
    e.markClosed();
    while (queue.length > 0 && active.size < MAX_STREAMS_PER_CONNECTION) startOpen(queue.shift()!);
  };

  const schedule = (e: Entry): void => {
    if (active.size < MAX_STREAMS_PER_CONNECTION && queue.length === 0) startOpen(e);
    else queue.push(e);
  };

  const startOpen = (e: Entry): void => {
    e.state = 'opening';
    e.id = allocateId();
    active.set(e.id, e);
    transport.call(e.method, { ...e.params, streamId: e.id } as never).then(
      (result) => {
        if (e.state === 'opening') e.state = 'open';
        // 打开中被取消：中转端已经打开了，发 CANCEL 让它收尾；ID 等终止帧再释放
        if (e.cancelled && e.awaitingTerminal) send({ op: 'cancel', streamId: e.id });
        // 终止帧可能先于这里到达（同一批收到的消息里，结果后面紧跟着 DATA、END）：外层照常完成，结论看 result
        e.opened(result as Record<string, unknown>);
      },
      (err: unknown) => {
        const error = err instanceof Error ? err : new ClientError('bad_response');
        // 外层一律以失败结束：打开中先收到违规帧或终止帧时 result 已经有了结论，外层还在等（统一审查 S-client-1）
        e.fail(error, true);
        // 终止帧已经到了、或连接已断开：ID 已经释放
        if (active.get(e.id) !== e) return;
        if (error instanceof ClientError && error.kind === 'bad_response') {
          // 中转端回了结果但不合格：它那边流已经打开，发 CANCEL，等终止帧再释放（统一审查 F-client-1）
          e.awaitingTerminal = true;
          send({ op: 'cancel', streamId: e.id });
          return;
        }
        // 打开超时：中转端可能已经打开了，发 CANCEL 让它收尾；不等回应，直接释放
        if (error instanceof ClientError && error.kind === 'timeout') send({ op: 'cancel', streamId: e.id });
        e.awaitingTerminal = false;
        release(e);
      },
    );
  };

  const violate = (e: Entry): void => {
    send({ op: 'cancel', streamId: e.id });
    // 终止帧之前的违规：ID 等中转端回应 CANCEL 的终止帧再释放
    e.fail(new ClientError('bad_response'));
  };

  const handleFrame = (frame: StreamFrame): void => {
    const e = active.get(frame.streamId);
    if (e === undefined || e.state === 'queued') return;
    if (frame.op === 'end' || frame.op === 'error') {
      e.awaitingTerminal = false;
      if (e.state !== 'done') {
        if (frame.op === 'error') {
          const r = parseStreamErrorPayload(frame.payload);
          if (r.ok) e.fail(new RpcCallError(r.error.code, r.error.message, r.error.data));
          else violate(e);
        } else {
          const r = parseStreamEndPayload(frame.payload);
          const end = r.ok ? parseStreamEnd(e.method, r.value) : { ok: false as const };
          if (end.ok) e.finish(end.end);
          else violate(e);
          // 违规时 violate 发了 CANCEL；中转端那边已经结束，不会再回终止帧
          e.awaitingTerminal = false;
        }
      }
      release(e);
      return;
    }
    if (e.state === 'done') return; // 取消或失败之后的数据丢弃
    if (e.direction === 'in') {
      if (frame.op !== 'credit') return violate(e);
      e.credited += frame.credit;
      if (e.credited > e.sent) return violate(e);
      e.creditArrived();
      return;
    }
    if (frame.op === 'data' || (frame.op === 'data_stderr' && e.method === 'exec.stream')) {
      e.received += frame.data.byteLength;
      if (e.received > STREAM_WINDOW_BYTES + e.granted) return violate(e);
      e.deliver(frame.op === 'data_stderr' ? 'stderr' : 'stdout', Buffer.from(frame.data));
      return;
    }
    violate(e);
  };

  const failAll = (kind: 'disconnected' | 'closed'): void => {
    const all = [...queue, ...active.values()];
    queue.length = 0;
    active.clear();
    // 流 ID 按连接从 1 起分配（决策 2）
    lastId = 0;
    for (const e of all) {
      e.awaitingTerminal = false;
      e.fail(new ClientError(kind), true);
      e.markClosed();
    }
  };

  const open = <M extends StreamMethodName>(method: M, params: Record<string, unknown>, direction: 'out' | 'in'): Entry => {
    const e = new Entry(method, params, direction, {
      sendCredit: (credit) => send({ op: 'credit', streamId: e.id, credit }),
      cancel: () => {
        if (e.state === 'done') return;
        const wasState = e.state;
        e.cancelled = true;
        if (wasState === 'queued') {
          const i = queue.indexOf(e);
          if (i >= 0) queue.splice(i, 1);
          e.fail(new ClientError('cancelled'), true);
          e.markClosed();
          return;
        }
        // 打开中的：打开成功后再发 CANCEL（见 startOpen）；已打开的：现在发
        e.awaitingTerminal = true;
        if (wasState === 'open') send({ op: 'cancel', streamId: e.id });
        e.fail(new ClientError('cancelled'), true);
      },
    });
    schedule(e);
    return e;
  };

  return {
    async execStream(params) {
      const e = open('exec.stream', { ...params }, 'out');
      await e.openedPromise;
      return { stdout: e.stdout, stderr: e.stderr, result: e.result as Promise<ExecStreamResult>, closed: e.closed, cancel: () => e.cancel() };
    },
    async download(path) {
      const e = open('fs.download', { path }, 'out');
      const r = (await e.openedPromise) as { size: number; mtimeMs: number };
      return { size: r.size, mtimeMs: r.mtimeMs, data: e.stdout, result: e.result as Promise<{ bytes: number }>, closed: e.closed, cancel: () => e.cancel() };
    },
    upload(path, source, options = {}) {
      const params: Record<string, unknown> = { path };
      if (options.overwrite !== undefined) params['overwrite'] = options.overwrite;
      const e = open('fs.upload', params, 'in');
      e.openedPromise.then(
        () => void pumpUpload(e, source, options.onProgress),
        () => {},
      );
      return { result: e.result as Promise<{ bytes: number }>, closed: e.closed, cancel: () => e.cancel() };
    },
    handleFrame,
    disconnected: () => failAll('disconnected'),
    closed: () => failAll('closed'),
  };

  /** 上传：按额度从 source 取数据，切块发出，读完发 END。 */
  async function pumpUpload(e: Entry, source: AsyncIterable<Uint8Array>, onProgress?: (bytes: number) => void): Promise<void> {
    const it = source[Symbol.asyncIterator]();
    try {
      for (;;) {
        if (isDone(e)) return;
        const next = await it.next();
        if (isDone(e)) return;
        if (next.done === true) break;
        const chunk = next.value;
        let off = 0;
        while (off < chunk.byteLength) {
          while (!isDone(e) && e.sent >= STREAM_WINDOW_BYTES + e.credited) await e.waitCredit();
          if (isDone(e)) return;
          const n = Math.min(STREAM_WINDOW_BYTES + e.credited - e.sent, STREAM_MAX_DATA_BYTES, chunk.byteLength - off);
          send({ op: 'data', streamId: e.id, data: chunk.subarray(off, off + n) });
          e.sent += n;
          off += n;
          try {
            onProgress?.(e.sent);
          } catch {
            // 回调的异常不影响上传
          }
        }
      }
      send({ op: 'end', streamId: e.id, payload: new Uint8Array() });
    } catch (err) {
      if (isDone(e)) return;
      // source 出错：发 CANCEL 让中转端删临时文件；ID 等终止帧再释放
      e.awaitingTerminal = true;
      send({ op: 'cancel', streamId: e.id });
      e.fail(err instanceof Error ? err : new Error('upload source failed'));
    } finally {
      if (isDone(e)) await it.return?.().catch(() => undefined);
    }
  }
}

/** 读当前状态（await 之后状态可能变了，不让类型收窄）。 */
const isDone = (e: Entry): boolean => e.state === 'done';

type StreamMethodName = 'exec.stream' | 'fs.download' | 'fs.upload';

interface EntryHooks {
  sendCredit(credit: number): void;
  cancel(): void;
}

/** 一个流的状态。 */
class Entry {
  readonly method: StreamMethodName;
  readonly params: Record<string, unknown>;
  readonly direction: 'out' | 'in';
  id = 0;
  /** done：result 已经有了结论（成功、失败、取消）。 */
  state: 'queued' | 'opening' | 'open' | 'done' = 'queued';
  /** 已经发了（或打开成功后要发）CANCEL、在等中转端的终止帧。 */
  awaitingTerminal = false;
  /** 调用方 cancel() 过。 */
  cancelled = false;
  // 'out'：收到的、补出去的、已消费还没补的
  received = 0;
  granted = 0;
  private unacked = 0;
  // 'in'：已发的、收到的额度
  sent = 0;
  credited = 0;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly result: Promise<unknown>;
  readonly openedPromise: Promise<unknown>;
  /** ID 和名额释放时完成。 */
  readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  private resolveResult!: (v: unknown) => void;
  private rejectResult!: (e: Error) => void;
  private resolveOpened!: (v: unknown) => void;
  private rejectOpened!: (e: Error) => void;
  private openedSettled = false;
  private wake: (() => void) | undefined;
  private readonly hooks: EntryHooks;
  private readonly outputs: Record<'stdout' | 'stderr', Output>;

  constructor(method: StreamMethodName, params: Record<string, unknown>, direction: 'out' | 'in', hooks: EntryHooks) {
    this.method = method;
    this.params = params;
    this.direction = direction;
    this.hooks = hooks;
    this.result = new Promise((res, rej) => {
      this.resolveResult = res;
      this.rejectResult = rej;
    });
    this.openedPromise = new Promise((res, rej) => {
      this.resolveOpened = res;
      this.rejectOpened = rej;
    });
    this.closed = new Promise((res) => (this.resolveClosed = res));
    // 调用方不看的 Promise 不算未处理的拒绝
    this.result.catch(() => {});
    this.openedPromise.catch(() => {});
    this.outputs = { stdout: new Output((n) => this.consumed(n)), stderr: new Output((n) => this.consumed(n)) };
    this.stdout = this.outputs.stdout.readable;
    this.stderr = this.outputs.stderr.readable;
  }

  cancel(): void {
    this.hooks.cancel();
  }

  markClosed(): void {
    this.resolveClosed();
  }

  opened(result: Record<string, unknown>): void {
    if (this.openedSettled) return;
    this.openedSettled = true;
    this.resolveOpened(result);
  }

  deliver(which: 'stdout' | 'stderr', data: Buffer): void {
    this.outputs[which].push(data);
  }

  /** 成功结束：输出在读完已收到的数据后结束。 */
  finish(value: unknown): void {
    if (this.state === 'done') return;
    this.state = 'done';
    this.outputs.stdout.end();
    this.outputs.stderr.end();
    this.resolveResult(value);
    this.creditArrived();
  }

  /**
   * 失败结束。failOpen：外层的 Promise 还没完成时也以它失败（本地取消、断开、打开失败）；流上的 ERROR 和违规
   * 不传，外层仍等打开的 RPC 的结果。
   */
  fail(error: Error, failOpen = false): void {
    if (failOpen && !this.openedSettled) {
      this.openedSettled = true;
      this.rejectOpened(error);
    }
    if (this.state === 'done') return;
    this.state = 'done';
    // 不带错误销毁：调用方没挂 'error' 监听时不会抛出；失败原因看 result
    this.outputs.stdout.destroy();
    this.outputs.stderr.destroy();
    this.rejectResult(error);
    this.creditArrived();
  }

  creditArrived(): void {
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  waitCredit(): Promise<void> {
    return new Promise((r) => (this.wake = r));
  }

  /** 数据交给了读的一方：攒满 STREAM_CREDIT_BATCH_BYTES 补一次额度。 */
  private consumed(n: number): void {
    if (this.state === 'done') return;
    this.unacked += n;
    if (this.unacked < STREAM_CREDIT_BATCH_BYTES) return;
    const credit = Math.min(this.unacked, STREAM_WINDOW_BYTES);
    this.unacked -= credit;
    this.granted += credit;
    this.hooks.sendCredit(credit);
  }
}

/**
 * 一路输出：收到的数据先放在自己的队列里，Readable 要数据（_read）时才交给它，交出去的字节算"被读走"，
 * 补额度。Readable 自己的缓冲不超过 highWaterMark，所以不读时额度很快用完，中转端停下。
 */
class Output {
  readonly readable: Readable;
  private readonly pending: Buffer[] = [];
  private ended = false;
  private wanting = false;
  private readonly onConsumed: (n: number) => void;

  constructor(onConsumed: (n: number) => void) {
    this.onConsumed = onConsumed;
    this.readable = new Readable({
      highWaterMark: STREAM_MAX_DATA_BYTES,
      read: () => {
        this.wanting = true;
        this.flush();
      },
    });
  }

  push(data: Buffer): void {
    if (this.ended || this.readable.destroyed) return;
    this.pending.push(data);
    if (this.wanting) this.flush();
  }

  end(): void {
    this.ended = true;
    if (this.wanting) this.flush();
  }

  destroy(): void {
    this.pending.length = 0;
    if (!this.readable.destroyed) this.readable.destroy();
  }

  private flush(): void {
    while (this.wanting) {
      const chunk = this.pending.shift();
      if (chunk === undefined) {
        if (this.ended) {
          this.wanting = false;
          this.readable.push(null);
        }
        return;
      }
      this.onConsumed(chunk.byteLength);
      this.wanting = this.readable.push(chunk);
    }
  }
}
