// 使用端的流（规格 stream-channel 使用端的部分，p1b-files-and-streams design.md 决策 2、3、4、11）。
//
// MoorClient 的 execStream、download、upload 建在这里的 StreamTable 上，client.ts 负责收发帧和连接状态：
// - 收到的合格流帧交给 handleFrame；连接断开时调 disconnected()；客户端关闭时调 closed()。
// - 发帧走 transport.send（二进制消息，不带 cid）；打开流用 transport.call 发打开的 RPC。
//
// 约定（决策 4、11）：
// - 流 ID：同一条连接上还没结束的流不重复。每个客户端从 1 起递增分配，到 MAX_STREAM_ID 后回到 1，跳过还在用的。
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
import type { Readable } from 'node:stream';
import type { Method, ParamsOf, ResultOf, StreamFrame } from '@moor/protocol';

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
  cancel(): void;
}

export interface DownloadHandle {
  size: number;
  mtimeMs: number;
  data: Readable;
  result: Promise<{ bytes: number }>;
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
  void transport;
  // 桩（任务 9.1）
  return {
    execStream: () => Promise.reject(new Error('not implemented')),
    download: () => Promise.reject(new Error('not implemented')),
    upload: () => {
      const result = Promise.reject(new Error('not implemented'));
      result.catch(() => {});
      return { result, cancel: () => {} };
    },
    handleFrame: () => {},
    disconnected: () => {},
    closed: () => {},
  };
}
