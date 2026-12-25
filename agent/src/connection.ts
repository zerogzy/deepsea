// 中转端到管理端的连接（规格 agent-connection，design.md 决策 6、7、13）。
//
// - 中转端主动连 `<managerUrl>`（wss://.../agent），握手时带 `Authorization: Bearer <token>`。
//   只信任配置的 CA（ws 的 ca 选项），按地址里的主机名或 IP 校验证书；证书校验失败时 TLS 握手就失败，
//   HTTP 升级请求（含 token）根本不会发出。不监听任何端口。
// - 连接失败或断开后按 backoff.ts 的规则重连；连上后失败次数清零。鉴权失败（HTTP 401）也照常退避重试，
//   日志记一条 auth_rejected，不记 token。
// - 心跳：每 intervalMs 发 ping，timeoutMs 内没收到管理端的任何数据（含 ping、pong）就判定连接失效，
//   断开后按退避重连。
// - 收到的帧用 decodeAtAgent 解码，上限 FORWARDED_FRAME_MAX_BYTES（ws 的 maxPayload 也是它）：
//   非法帧丢弃，连接保持；带合法 id 的非法请求回 BAD_REQUEST / UNKNOWN_METHOD；超大帧由 ws 关闭连接后重连。
//   合格的流帧交给 onStreamFrame，和请求、client_gone 按收到的顺序处理（都排进微任务）；
//   client_flow 交给 onClientFlow(cid, paused)，同样排进这条微任务队列。
// - 打开流的请求（exec.stream、fs.download、fs.upload）：响应发出之后调 onStreamOpened(cid, streamId, ok, openToken)；
//   openToken 是这一次请求的标记，也放进 ctx 交给处理函数，登记流时带上。
// - 合法请求按 method 交给 handlers 里对应的函数，结果作为响应发回同一个 id：
//   - 函数抛 RpcFailure：回它携带的错误（错误码、message、data 原样）；
//   - 抛其他任何异常，或者 handlers 里没有这个方法：回 INTERNAL，message 固定，不带异常内容；
//   - 响应编码后超过 MAX_FRAME_BYTES 时改回 INTERNAL。
//   同一连接上的请求并发处理，响应按完成顺序发出。
// - 管理端专用方法 agent.*（p2-manager design.md 决策 9）：解码时已核对 cid 为 mgr（cid 不对回 UNKNOWN_METHOD，
//   不到这里），交给 mgrHandlers；没有对应函数同样回 INTERNAL。
// - 收到 client_gone 时调用 onClientGone(cid)，和请求按收到的顺序处理（都排进微任务）。
// - sendEvent 发出带 cid 的会话事件；发出的帧不超过 MAX_FRAME_BYTES（超过的不发，返回 false）。
// - 发送积压（design.md 决策 9「资源的最小防护」）：发帧前 bufferedAmount 加上这一帧超过 SEND_BUFFER_LIMIT_BYTES
//   时不发，terminate 这条连接（日志 send_buffer_full），之后照常退避重连。
import {
  FORWARDED_FRAME_MAX_BYTES,
  MAX_FRAME_BYTES,
  decodeAtAgent,
  encodeFrame,
  encodeStreamFrame,
  errorFrame,
  internalError,
  isManagerMethod,
  isStreamMethod,
  resultFrame,
} from '@deepsea/protocol';
import type { AgentMgrRequest, ManagerMethod, ManagerParamsOf, ManagerResultOf } from '@deepsea/protocol';
import type { AgentRpcRequest, AgentSessionEvent, AgentStreamFrame, AgentSubscriptionLostCtl, Method, ParamsOf, ResultOf, RpcError, RpcResponse } from '@deepsea/protocol';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { DEFAULT_BACKOFF, backoffDelay } from '@deepsea/protocol';
import type { BackoffOptions } from '@deepsea/protocol';

/** 处理方法时预料之中的失败（会话不存在、cwd 不存在等），原样回给请求方。 */
export class RpcFailure extends Error {
  readonly error: RpcError;
  constructor(error: RpcError) {
    super(error.message);
    this.name = 'RpcFailure';
    this.error = error;
  }
}

export interface RequestContext {
  /** 发起请求的使用端连接（管理端分配的连接 ID）。 */
  cid: string;
  /** 打开流的请求：这一次请求的标记，处理函数登记流时带上，onStreamOpened 时原样交回。 */
  openToken?: object;
}

export type MethodHandlers = {
  [M in Method]: (params: ParamsOf<M>, ctx: RequestContext) => Promise<ResultOf<M>> | ResultOf<M>;
};

/** 管理端专用方法的处理函数（p2-manager design.md 决策 9）；ctx.cid 总是 'mgr'。 */
export type ManagerHandlers = {
  [M in ManagerMethod]: (params: ManagerParamsOf<M>, ctx: RequestContext) => Promise<ManagerResultOf<M>> | ManagerResultOf<M>;
};

/** 日志：一条事件名加字段。字段里不得放 token 等凭据。 */
export interface AgentLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface AgentConnectionOptions {
  /** 管理端的中转端接入地址，wss://<主机>:<端口>/agent。只接受 wss。 */
  url: string;
  /** 信任的 CA 证书 PEM。 */
  ca: string;
  /** 接入 token（明文，只用于握手头）。 */
  token: string;
  handlers: Partial<MethodHandlers>;
  /** 管理端专用方法（agent.*，cid 为 mgr）的处理函数；没有对应函数时回 INTERNAL，和 handlers 相同。 */
  mgrHandlers?: Partial<ManagerHandlers>;
  onClientGone?: (cid: string) => void;
  /** 收到 client_flow 时调用（p1b design.md 决策 10），和请求、client_gone 按收到的顺序处理（都排进微任务）。 */
  onClientFlow?: (cid: string, paused: boolean) => void;
  /**
   * 收到合格的流帧（带 cid）时调用，和请求、client_gone 按收到的顺序处理（都排进微任务）。
   */
  onStreamFrame?: (frame: AgentStreamFrame) => void;
  /**
   * 打开流的请求（exec.stream、fs.download、fs.upload）的响应发出之后调用：ok 为 true 表示回的是结果
   * （之后才能发这个流的帧），false 表示回的是错误或没发出去。
   */
  onStreamOpened?: (cid: string, streamId: number, ok: boolean, openToken: object) => void;
  /** 每次连上（握手成功）时调用。 */
  onConnected?: () => void;
  /** 每次连接断开时调用。 */
  onDisconnected?: () => void;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  backoff?: Partial<BackoffOptions>;
  logger?: AgentLogger;
}

/**
 * 中转端写的日志事件（场景测试按 event 名查找）：
 *   connected      连上管理端
 *   disconnected   连接断开：code（关闭码，没有时为 null）
 *   connect_failed 连接失败（含 TLS 校验失败）：reason（错误码，如 UNABLE_TO_VERIFY_LEAF_SIGNATURE）
 *   auth_rejected  握手被拒绝：status（HTTP 状态码）
 *   heartbeat_timeout 心跳超时
 *   reconnect_scheduled 安排重连：delayMs、attempt
 *   frame_dropped  丢弃的帧：reason
 *   internal_error 处理方法时的未预料异常：method、errorName（不记 message 和堆栈）
 */
export interface AgentConnection {
  /** 当前是否已连上。 */
  readonly connected: boolean;
  /** 当前连接的发送积压字节数（ws 的 bufferedAmount）；没连上时为 0。 */
  readonly bufferedAmount: number;
  /** 发一条会话事件；没连上或编码后超过 MAX_FRAME_BYTES 时不发，返回 false。 */
  sendEvent(event: AgentSessionEvent): boolean;
  /** 发一个流帧（二进制消息，带 cid）；没连上时不发，返回 false。积压超限的处理同 sendEvent。 */
  sendStream(frame: AgentStreamFrame): boolean;
  /** 发 subscription_lost（带 cid，p1b design.md 决策 10）；没连上时不发，返回 false。积压超限的处理同 sendEvent。 */
  sendSubscriptionLost(ctl: AgentSubscriptionLostCtl): boolean;
  /** 停止重连，关闭当前连接。 */
  close(): Promise<void>;
}

export const DEFAULT_AGENT_HEARTBEAT = { intervalMs: 15_000, timeoutMs: 30_000 };

const NOOP_LOGGER: AgentLogger = { info: () => {}, warn: () => {}, error: () => {} };

/** 只取异常的类型名，不取 message 和堆栈（里面可能有路径、凭据）。 */
function errorName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'Error';
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

/** 发往管理端的积压上限（design.md 决策 9）。 */
export const SEND_BUFFER_LIMIT_BYTES = 2 * MAX_FRAME_BYTES;

/** 开始连接（立即发起第一次连接，之后自动重连）。url 不是 wss:// 时抛错。 */
export function startAgentConnection(options: AgentConnectionOptions): AgentConnection {
  if (new URL(options.url).protocol !== 'wss:') throw new Error('manager url must use wss://');
  const backoff: BackoffOptions = { ...DEFAULT_BACKOFF, ...options.backoff };
  const hb = { ...DEFAULT_AGENT_HEARTBEAT, ...options.heartbeat };
  const log = options.logger ?? NOOP_LOGGER;
  let ws: WebSocket | undefined;
  let connected = false;
  let stopped = false;
  let attempt = 0;
  let retryTimer: NodeJS.Timeout | undefined;

  /** 发出一帧（字符串是文本消息，Uint8Array 是二进制消息）；积压超限时不发并断开连接，返回 false。 */
  const transmit = (sock: WebSocket, data: string | Uint8Array): boolean => {
    const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
    if (sock.bufferedAmount + bytes > SEND_BUFFER_LIMIT_BYTES) {
      log.warn('send_buffer_full', { bufferedBytes: sock.bufferedAmount });
      sock.terminate();
      return false;
    }
    sock.send(data, { binary: typeof data !== 'string' });
    return true;
  };

  /** 发一条响应；返回发出去的是不是结果（不是错误、也没因为超大改成 INTERNAL）。 */
  const send = (sock: WebSocket, frame: RpcResponse): boolean => {
    if (sock.readyState !== WebSocket.OPEN) return false; // 请求所在的连接已断开，管理端也已忘了这个 id
    let text = encodeFrame(frame);
    let ok = 'result' in frame;
    if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
      log.warn('frame_too_large', { what: 'response' });
      text = encodeFrame(errorFrame(frame.id, internalError()));
      ok = false;
    }
    return transmit(sock, text) && ok;
  };

  /** 在微任务里调一个回调，异常只记类型名。 */
  const later = (what: string, fn: () => void): void => {
    void Promise.resolve().then(() => {
      try {
        fn();
      } catch (err) {
        log.error('internal_error', { method: what, errorName: errorName(err) });
      }
    });
  };

  const dispatch = (sock: WebSocket, req: AgentRpcRequest | AgentMgrRequest): void => {
    // 管理端专用方法：解码时已核对 cid 是 mgr（codec.ts），这里只从 mgrHandlers 里找
    const handler = (isManagerMethod(req.method) ? options.mgrHandlers?.[req.method] : options.handlers[req.method as Method]) as
      | ((params: unknown, ctx: RequestContext) => Promise<unknown> | unknown)
      | undefined;
    // 打开流的请求：响应发出之后才告诉流管理，结果总在这个流的帧之前（design.md 决策 4）
    const streamId = !isManagerMethod(req.method) && isStreamMethod(req.method) ? (req.params as { streamId: number }).streamId : undefined;
    const openToken = {};
    const opened = (ok: boolean): void => {
      if (streamId === undefined) return;
      try {
        options.onStreamOpened?.(req.cid, streamId, ok, openToken);
      } catch (err) {
        log.error('internal_error', { method: 'stream_opened', errorName: errorName(err) });
      }
    };
    Promise.resolve()
      .then(() => {
        if (handler === undefined) throw new Error('no handler');
        return handler(req.params, streamId === undefined ? { cid: req.cid } : { cid: req.cid, openToken });
      })
      .then((result) => resultFrame(req.id, result))
      .then(
        (frame) => opened(send(sock, frame)),
        (err: unknown) => {
          if (err instanceof RpcFailure) {
            send(sock, errorFrame(req.id, err.error));
            opened(false);
            return;
          }
          log.error('internal_error', { method: req.method, errorName: errorName(err) });
          send(sock, errorFrame(req.id, internalError()));
          opened(false);
        },
      );
  };

  const onMessage = (sock: WebSocket, data: RawData, isBinary: boolean): void => {
    const decoded = decodeAtAgent({ data: toBytes(data), binary: isBinary }, { maxBytes: FORWARDED_FRAME_MAX_BYTES });
    switch (decoded.kind) {
      case 'close':
        log.warn('frame_dropped', { reason: decoded.reason });
        sock.close(1009, 'frame too large');
        return;
      case 'drop':
        log.warn('frame_dropped', { reason: decoded.reason });
        return;
      case 'reply':
        send(sock, errorFrame(decoded.id, decoded.error));
        return;
      case 'ok': {
        const frame = decoded.frame;
        if (frame.ch === 'rpc') dispatch(sock, frame);
        else if (frame.type === 'client_gone') {
          // 和请求一样排进微任务：请求的处理函数在微任务里才执行，client_gone 若当场处理，
          // 同一次读取里排在它前面的 session.subscribe 会在它之后才登记，留下取消不掉的订阅
          const cid = frame.cid;
          later('client_gone', () => options.onClientGone?.(cid));
        }
        else {
          // client_flow：同一条微任务队列，和 client_gone 的先后不乱
          const { cid, paused } = frame;
          later('client_flow', () => options.onClientFlow?.(cid, paused));
        }
        return;
      }
      case 'stream': {
        // 和请求、client_gone 走同一条微任务队列：同一次读取里排在 CANCEL 前面的打开请求，处理函数先登记流
        const frame = decoded.frame;
        later('stream_frame', () => options.onStreamFrame?.(frame));
        return;
      }
    }
  };

  const scheduleReconnect = (): void => {
    if (stopped || retryTimer !== undefined) return;
    const delayMs = backoffDelay(attempt, backoff);
    attempt++;
    log.info('reconnect_scheduled', { delayMs, attempt });
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, delayMs);
  };

  function connect(): void {
    if (stopped) return;
    // 只信任配置的 CA；证书校验失败时 TLS 握手就失败，带 token 的升级请求不会发出
    const sock = new WebSocket(options.url, {
      ca: options.ca,
      headers: { authorization: `Bearer ${options.token}` },
      maxPayload: FORWARDED_FRAME_MAX_BYTES,
      perMessageDeflate: false,
      handshakeTimeout: hb.timeoutMs,
      followRedirects: false,
    });
    ws = sock;
    let opened = false;
    let lastSeen = Date.now();
    let hbTimer: NodeJS.Timeout | undefined;
    const seen = (): void => {
      lastSeen = Date.now();
    };

    sock.on('open', () => {
      opened = true;
      connected = true;
      attempt = 0;
      seen();
      log.info('connected');
      hbTimer = setInterval(() => {
        if (Date.now() - lastSeen > hb.timeoutMs) {
          log.warn('heartbeat_timeout');
          sock.terminate();
          return;
        }
        if (sock.readyState === WebSocket.OPEN) sock.ping();
      }, hb.intervalMs);
      try {
        options.onConnected?.();
      } catch (err) {
        log.error('internal_error', { method: 'onConnected', errorName: errorName(err) });
      }
    });
    sock.on('unexpected-response', (req, res) => {
      // 握手被拒绝（如 401）。只记状态码，不记请求头
      log.warn('auth_rejected', { status: res.statusCode ?? 0 });
      res.resume();
      req.destroy();
      sock.terminate();
    });
    sock.on('error', (err: NodeJS.ErrnoException) => {
      if (!opened) log.warn('connect_failed', { reason: typeof err.code === 'string' ? err.code : 'error' });
    });
    sock.on('ping', seen);
    sock.on('pong', seen);
    sock.on('message', (data: RawData, isBinary: boolean) => {
      seen();
      onMessage(sock, data, isBinary);
    });
    sock.on('close', (code: number) => {
      if (hbTimer !== undefined) clearInterval(hbTimer);
      if (ws === sock) ws = undefined;
      if (opened) {
        connected = false;
        log.info('disconnected', { code: code || null });
        try {
          options.onDisconnected?.();
        } catch (err) {
          log.error('internal_error', { method: 'onDisconnected', errorName: errorName(err) });
        }
      }
      scheduleReconnect();
    });
  }

  connect();

  return {
    get connected() {
      return connected;
    },
    get bufferedAmount() {
      return ws?.bufferedAmount ?? 0;
    },
    sendEvent(event: AgentSessionEvent): boolean {
      const sock = ws;
      if (!connected || sock === undefined || sock.readyState !== WebSocket.OPEN) return false;
      const text = encodeFrame(event);
      if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
        log.warn('frame_too_large', { what: 'event' });
        return false;
      }
      return transmit(sock, text);
    },
    sendStream(frame: AgentStreamFrame): boolean {
      const sock = ws;
      if (!connected || sock === undefined || sock.readyState !== WebSocket.OPEN) return false;
      return transmit(sock, encodeStreamFrame(frame, frame.cid));
    },
    sendSubscriptionLost(ctl: AgentSubscriptionLostCtl): boolean {
      const sock = ws;
      if (!connected || sock === undefined || sock.readyState !== WebSocket.OPEN) return false;
      return transmit(sock, encodeFrame(ctl));
    },
    async close() {
      stopped = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      retryTimer = undefined;
      const sock = ws;
      if (sock === undefined || sock.readyState === WebSocket.CLOSED) return;
      const closed = new Promise<void>((r) => sock.once('close', () => r()));
      if (sock.readyState === WebSocket.OPEN) sock.close(1000, 'agent stopping');
      const timer = setTimeout(() => sock.terminate(), 1000);
      if (sock.readyState === WebSocket.CONNECTING) sock.terminate();
      await closed;
      clearTimeout(timer);
    },
  };
}
