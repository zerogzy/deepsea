// 客户端连接核心（design.md 决策 14，规格 cli-client「断线自动重连并补发」）。命令行客户端和以后的使用端共用。
//
// 连接：
// - 连 options.url（wss://<主机>:<端口>/client），握手带 `Authorization: Bearer <token>`，只信任 options.ca，
//   按地址里的主机名或 IP 校验证书，没有关闭校验的选项。ws 的 maxPayload 和解码上限都是 FORWARDED_FRAME_MAX_BYTES。
// - 创建后立即开始连接。连接失败或断开后按 protocol 包的 backoffDelay 退避重连，连上后失败次数清零。
// - 鉴权失败（握手回 HTTP 401）不重连：发出 auth_failed 状态事件，客户端进入关闭状态，waitConnected 以
//   ClientError('auth_failed') 失败。
// - 连接没建立起来（握手之前失败）时发出 connect_error 状态事件，只带类别：TLS 证书校验失败为 tls，其他为 network
//   （p1c design.md 决策 3：使用端的登录页要区分"证书校验失败"）；错误对象本身不往外传（里面可能带地址）。之后照常重连。
// - token 是函数时每次连接前调一次（p2-manager design.md 决策 16）：以 TokenError auth / no_vm 失败时停止重连、发出
//   token_unavailable；其他失败按连接失败处理，照常退避。握手回 409（没有分配 VM）同样停止，reason 为 no_vm。
// - 连上之后被管理端以 4001 到 4003 关闭：先发 closed_by_manager，再发 disconnected；4001 停止重连，4002、4003
//   立即重连一次（不等退避、不发 reconnect_scheduled），这一次失败后按退避走。
// - 心跳：每 intervalMs 发 ping，timeoutMs 内没收到服务端的任何数据就断开重连。
// - 收到的帧用 decodeAtClient 解码：非法帧和不合格的二进制消息丢弃，连接保持；超大帧关闭连接（之后照常重连）。
//   合格的流帧交给 streams.ts 的 StreamTable；连接断开、客户端关闭时通知它。
//
// RPC：
// - call 发出的请求帧编码后超过 MAX_FRAME_BYTES 时不发，以 ClientError('too_large') 失败。
// - 没连上时立即以 ClientError('disconnected') 失败；等响应期间断开也以 'disconnected' 失败；
//   超过 timeoutMs（默认 rpcTimeoutMs，30000）以 'timeout' 失败；客户端关闭后以 'closed' 失败。
// - 错误响应以 RpcCallError 失败，带错误码、message、data。
// - 成功响应的 result 用 parseResult 校验，不合格的以 ClientError('bad_response') 失败，不交给调用方。
//
// 订阅：
// - subscribe 先在本地登记，再发 session.subscribe(sid, afterSeq)。该 sid 的事件交给 onEvent；
//   seq 不大于已收到的最后序号的事件丢弃（兜底去重）。lastSeq 初始为 afterSeq。
// - 重新订阅：重连成功、或收到 {agent_status, online:true} 时，所有未关闭的订阅自动以 afterSeq = lastSeq 再订阅一次。
// - session.subscribe 回 STREAM_GAP 时：data 用 parseStreamGapData 校验，先调 onGap(oldestSeq)，
//   把 lastSeq 置为 oldestSeq - 1，再以它订阅。data 不合格按其他错误处理。
//   例外：等响应期间已经收到了 oldestSeq - 1 及之后的事件（同一订阅有两个请求在途时会出现），
//   其实没有丢事件：不调 onGap、不调低 lastSeq，以当前的 lastSeq 再订阅。
// - 其他错误（含 NO_SUCH_SESSION、AGENT_OFFLINE、disconnected）交给 onError，订阅保持登记，下次重连或上线时再试。
// - 同一个 sid 同时只能有一个未关闭的订阅，再订阅抛错；关掉旧的之后可以再订阅（design.md 决策 14）。
//   同一连接上的订阅在中转端共用一个 cid，中转端以最后一次订阅为准，两个订阅会互相截断补发。
// - 收到 subscription_lost（p1b design.md 决策 10、11：中转端按游标推送时事件被挤出缓冲，订阅已被取消）：
//   按 STREAM_GAP 同样处理：先调 onGap(oldestSeq)，把 lastSeq 置为 oldestSeq - 1，再以它订阅。
//   已经收到了 oldestSeq - 1 及之后的事件时不调 onGap、不调低 lastSeq（同 STREAM_GAP 的例外）。
//   再订阅时又遇到 STREAM_GAP 的，按上面的规则接着处理。没有这个 sid 的未关闭订阅时忽略。
//
// 流（streams.ts，p1b design.md 决策 11）：execStream、download、upload，约定见 streams.ts 文件头。
import {
  DEFAULT_BACKOFF,
  FORWARDED_FRAME_MAX_BYTES,
  MAX_FRAME_BYTES,
  backoffDelay,
  decodeAtClient,
  encodeFrame,
  encodeStreamFrame,
  parseResult,
  parseStreamGapData,
} from '@deepsea/protocol';
import type { BackoffOptions, ClientInbound, ErrorCode, Method, ParamsOf, ResultOf } from '@deepsea/protocol';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { createStreamTable } from './streams.ts';
import type { DownloadHandle, ExecStreamHandle, ExecStreamParams, UploadHandle, UploadOptions } from './streams.ts';

export interface ClientOptions {
  /** wss://<主机>:<端口>/client。只接受 wss。 */
  url: string;
  /** 信任的 CA 证书 PEM。 */
  ca: string;
  /**
   * 握手用的凭据（明文，只用于握手头）：
   * - 字符串：每次连接都用它（命令行客户端）；
   * - 函数：每次连接前调一次，用它返回的连接票据（p2-manager design.md 决策 16）。以 TokenError 失败时：
   *   network 按连接失败处理、照常退避重连；auth、no_vm 停止重连，发出 token_unavailable。
   */
  token: string | (() => Promise<string>);
  /** RPC 默认超时，默认 30000。 */
  rpcTimeoutMs?: number;
  backoff?: Partial<BackoffOptions>;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
}

/** 客户端连接状态的变化。 */
export type ClientStatus =
  | { type: 'connected'; reconnect: boolean }
  | { type: 'disconnected'; code: number | null }
  | { type: 'reconnect_scheduled'; delayMs: number; attempt: number }
  | { type: 'auth_failed'; status: number }
  | { type: 'connect_error'; reason: ConnectErrorReason }
  | { type: 'agent_status'; online: boolean }
  /** 取不到票据（取票据的函数以 TokenError auth / no_vm 失败，或握手回 409），已停止重连。 */
  | { type: 'token_unavailable'; reason: TokenUnavailableReason }
  /** 管理端以 4001 到 4003 关闭了连接（先于 disconnected 发出）：4001 之后停止重连，4002、4003 立即重连一次。 */
  | { type: 'closed_by_manager'; code: ManagerCloseCode };

/** 停止重连的取票据失败：auth 是登录凭据失效，no_vm 是这个子账号没有分配 VM。 */
export type TokenUnavailableReason = 'auth' | 'no_vm';

/** 管理端关闭使用端连接的关闭码（gateway-routing）：4001 子账号停用或删除，4002 VM 被收回，4003 改了密码。 */
export type ManagerCloseCode = 4001 | 4002 | 4003;

/** 取票据的函数失败的种类：network 照常退避重连，auth、no_vm 停止重连。 */
export type TokenErrorKind = 'network' | TokenUnavailableReason;

/** 取票据的函数用它报告失败的种类；message 里不带凭据。 */
export class TokenError extends Error {
  readonly kind: TokenErrorKind;
  constructor(kind: TokenErrorKind, message?: string) {
    super(message ?? kind);
    this.name = 'TokenError';
    this.kind = kind;
  }
}

const isManagerCloseCode = (code: number): code is ManagerCloseCode => code === 4001 || code === 4002 || code === 4003;

/** 连接没建立起来的类别（见文件头）。 */
export type ConnectErrorReason = 'tls' | 'network';

/** Node 的证书校验错误码（tls 模块和 OpenSSL 的 X509 校验结果）。 */
const TLS_CERT_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET)_|ALTNAME|HOSTNAME_MISMATCH/;

/** 按错误码判断连接失败的类别。 */
export function connectErrorReason(err: unknown): ConnectErrorReason {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && TLS_CERT_ERROR.test(code) ? 'tls' : 'network';
}

export type ClientErrorKind =
  | 'disconnected'
  | 'timeout'
  | 'closed'
  | 'auth_failed'
  | 'too_large'
  | 'bad_response'
  | 'cancelled'
  /** 取不到票据，已停止重连（见 token_unavailable 状态）。 */
  | 'token_unavailable'
  /** 管理端以 4001 关闭，已停止重连。 */
  | 'closed_by_manager';

/** 客户端自己的失败（没有走到服务端，或服务端的响应不合格）。message 里不带 token。 */
export class ClientError extends Error {
  readonly kind: ClientErrorKind;
  constructor(kind: ClientErrorKind, message?: string) {
    super(message ?? kind);
    this.name = 'ClientError';
    this.kind = kind;
  }
}

/** 服务端回的错误响应。 */
export class RpcCallError extends Error {
  readonly code: ErrorCode;
  readonly data: unknown;
  constructor(code: ErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcCallError';
    this.code = code;
    this.data = data;
  }
}

export interface SubscriptionHandlers {
  /** 按序收到的事件。 */
  onEvent(seq: number, msg: Record<string, unknown>): void;
  /** 服务端报告缺口：oldestSeq 之前的事件已经拿不到了。 */
  onGap?(oldestSeq: number): void;
  /** 订阅请求失败（不含 STREAM_GAP）。 */
  onError?(error: Error): void;
}

export interface Subscription {
  readonly sid: string;
  /** 已收到的最后序号。 */
  readonly lastSeq: number;
  /** 第一次 session.subscribe 的结果：成功时 resolve；失败时 reject（STREAM_GAP 处理后接着订阅的不算失败）。 */
  readonly ready: Promise<void>;
  /** 取消订阅：之后不再回调，也不再自动重新订阅（不通知服务端）。 */
  close(): void;
}

export interface DeepSeaClient {
  readonly connected: boolean;
  /** 监听状态变化，返回取消监听的函数。 */
  onStatus(listener: (status: ClientStatus) => void): () => void;
  /**
   * 等到连上。鉴权失败以 ClientError('auth_failed') 失败，取不到票据以 'token_unavailable'、被管理端以 4001 关闭以
   * 'closed_by_manager' 失败，超时以 'timeout' 失败，关闭后以 'closed' 失败。
   */
  waitConnected(timeoutMs?: number): Promise<void>;
  call<M extends Method>(method: M, params: ParamsOf<M>, options?: { timeoutMs?: number }): Promise<ResultOf<M>>;
  /** 同一个 sid 同时只能有一个未关闭的订阅，再订阅抛错。 */
  subscribe(sid: string, afterSeq: number, handlers: SubscriptionHandlers): Subscription;
  /** 流式执行命令（exec.stream）。见 streams.ts。 */
  execStream(params: ExecStreamParams): Promise<ExecStreamHandle>;
  /** 下载文件（fs.download）。见 streams.ts。 */
  download(path: string): Promise<DownloadHandle>;
  /** 上传文件（fs.upload）。见 streams.ts。 */
  upload(path: string, source: AsyncIterable<Uint8Array>, options?: UploadOptions): UploadHandle;
  /** 停止重连，关闭连接；未完成的 RPC 以 'closed' 失败，未结束的流同样。 */
  close(): Promise<void>;
}

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_CLIENT_HEARTBEAT = { intervalMs: 15_000, timeoutMs: 30_000 };

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

interface Pending {
  method: Method;
  resolve(result: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface Sub {
  readonly sid: string;
  lastSeq: number;
  closed: boolean;
  readonly handlers: SubscriptionHandlers;
  settled: boolean;
  settle(error?: Error): void;
}

/** 创建客户端并立即开始连接。url 不是 wss://、ca 不含 PEM 证书时抛错。 */
export function createClient(options: ClientOptions): DeepSeaClient {
  if (new URL(options.url).protocol !== 'wss:') throw new Error('url must use wss://');
  // ca 为空时 Node 退回系统根证书，等于信任所有公网证书（design.md 决策 14）
  if (!options.ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('ca must be a PEM certificate');
  const backoff: BackoffOptions = { ...DEFAULT_BACKOFF, ...options.backoff };
  const hb = { ...DEFAULT_CLIENT_HEARTBEAT, ...options.heartbeat };
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const listeners = new Set<(status: ClientStatus) => void>();
  const pending = new Map<string, Pending>();
  const subs = new Set<Sub>();
  const waiters = new Set<{ resolve(): void; reject(e: Error): void }>();
  let ws: WebSocket | undefined;
  let connected = false;
  let everConnected = false;
  let stopped = false;
  /** 鉴权失败或 close() 之后的终止原因。 */
  let endReason: ClientError | undefined;
  let attempt = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let nextId = 0;

  const emit = (status: ClientStatus): void => {
    for (const l of [...listeners]) {
      try {
        l(status);
      } catch {
        // 监听方的异常不影响连接
      }
    }
  };

  const failPending = (kind: ClientErrorKind): void => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new ClientError(kind));
    }
  };

  const stop = (reason: ClientError): void => {
    stopped = true;
    endReason = reason;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
    for (const w of [...waiters]) w.reject(reason);
    waiters.clear();
    for (const sub of subs) sub.settle(reason);
  };

  const call = <M extends Method>(method: M, params: ParamsOf<M>, callOptions?: { timeoutMs?: number }): Promise<ResultOf<M>> =>
    new Promise<ResultOf<M>>((resolve, reject) => {
      if (endReason !== undefined) {
        reject(new ClientError('closed'));
        return;
      }
      const sock = ws;
      if (!connected || sock === undefined || sock.readyState !== WebSocket.OPEN) {
        reject(new ClientError('disconnected'));
        return;
      }
      const id = `r${++nextId}`;
      const frame: Record<string, unknown> = { ch: 'rpc', id, method };
      if (params !== undefined) frame['params'] = params;
      const text = encodeFrame(frame);
      if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
        reject(new ClientError('too_large'));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new ClientError('timeout'));
      }, callOptions?.timeoutMs ?? rpcTimeoutMs);
      pending.set(id, { method, resolve: resolve as (r: unknown) => void, reject, timer });
      sock.send(text);
    });

  const streams = createStreamTable({
    send: (frame) => {
      const sock = ws;
      if (!connected || sock === undefined || sock.readyState !== WebSocket.OPEN) return false;
      sock.send(encodeStreamFrame(frame), { binary: true });
      return true;
    },
    call: (method, params) => call(method, params),
  });

  /** 缺口（STREAM_GAP、subscription_lost）：真的丢了事件时回调 onGap，把 lastSeq 置为 oldestSeq - 1。 */
  const recoverFromGap = (sub: Sub, oldestSeq: number): void => {
    if (sub.lastSeq >= oldestSeq - 1) return;
    try {
      sub.handlers.onGap?.(oldestSeq);
    } catch {
      // 回调的异常不影响订阅
    }
    sub.lastSeq = oldestSeq - 1;
  };

  const doSubscribe = (sub: Sub): void => {
    if (sub.closed || !connected) return;
    call('session.subscribe', { sid: sub.sid, afterSeq: sub.lastSeq }).then(
      () => sub.settle(),
      (err: unknown) => {
        if (sub.closed) return;
        if (err instanceof RpcCallError && err.code === 'STREAM_GAP') {
          const gap = parseStreamGapData(err.data);
          if (gap.ok) {
            recoverFromGap(sub, gap.data.oldestSeq);
            doSubscribe(sub);
            return;
          }
        }
        const error = err instanceof Error ? err : new Error('subscribe failed');
        try {
          sub.handlers.onError?.(error);
        } catch {
          // 同上
        }
        sub.settle(error);
      },
    );
  };

  const resubscribeAll = (): void => {
    for (const sub of subs) doSubscribe(sub);
  };

  const onFrame = (frame: ClientInbound): void => {
    if (frame.ch === 'rpc') {
      const p = pending.get(frame.id);
      if (p === undefined) return; // 已超时或不认识的 id
      pending.delete(frame.id);
      clearTimeout(p.timer);
      if ('error' in frame) {
        p.reject(new RpcCallError(frame.error.code, frame.error.message, frame.error.data));
        return;
      }
      const parsed = parseResult(p.method, frame.result);
      if (parsed.ok) p.resolve(parsed.result);
      else p.reject(new ClientError('bad_response'));
      return;
    }
    if (frame.ch === 'session') {
      for (const sub of [...subs]) {
        if (sub.closed || sub.sid !== frame.sid || frame.seq <= sub.lastSeq) continue;
        sub.lastSeq = frame.seq;
        try {
          sub.handlers.onEvent(frame.seq, frame.msg);
        } catch {
          // 回调的异常不影响别的订阅
        }
      }
      return;
    }
    if (frame.type === 'subscription_lost') {
      // 按 STREAM_GAP 同样处理（p1b design.md 决策 11）
      for (const sub of subs) {
        if (sub.closed || sub.sid !== frame.sid) continue;
        recoverFromGap(sub, frame.oldestSeq);
        doSubscribe(sub);
      }
      return;
    }
    emit({ type: 'agent_status', online: frame.online });
    if (frame.online) resubscribeAll();
  };

  const scheduleReconnect = (): void => {
    if (stopped || retryTimer !== undefined) return;
    const delayMs = backoffDelay(attempt, backoff);
    attempt++;
    emit({ type: 'reconnect_scheduled', delayMs, attempt });
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connect();
    }, delayMs);
  };

  /** 取不到票据：停止重连，发出 token_unavailable。 */
  const tokenUnavailable = (reason: TokenUnavailableReason): void => {
    stop(new ClientError('token_unavailable'));
    emit({ type: 'token_unavailable', reason });
  };

  /**
   * 每次连接前取凭据：字符串直接用；函数每次调一次（决策 16）。immediate 为 true 表示这是被 4002、4003 关闭后的
   * 立即重连：这样建立的连接再被 4002、4003 关闭时改走退避，不连着立即重连。
   */
  function connect(immediate = false): void {
    if (stopped) return;
    const token = options.token;
    if (typeof token === 'string') {
      open(token, immediate);
      return;
    }
    let p: Promise<string>;
    try {
      p = token();
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      (t) => {
        if (!stopped) open(t, immediate);
      },
      (err: unknown) => {
        if (stopped) return;
        // auth、no_vm 停止重连；network 和别的失败按连接失败处理，照常退避
        if (err instanceof TokenError && (err.kind === 'auth' || err.kind === 'no_vm')) tokenUnavailable(err.kind);
        else scheduleReconnect();
      },
    );
  }

  function open(bearer: string, immediate: boolean): void {
    // 只信任配置的 CA，按地址里的主机名校验证书；没有关闭校验的选项
    const sock = new WebSocket(options.url, {
      ca: options.ca,
      headers: { authorization: `Bearer ${bearer}` },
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
      hbTimer = setInterval(() => {
        if (Date.now() - lastSeen > hb.timeoutMs) {
          sock.terminate();
          return;
        }
        if (sock.readyState === WebSocket.OPEN) sock.ping();
      }, hb.intervalMs);
      const reconnect = everConnected;
      everConnected = true;
      emit({ type: 'connected', reconnect });
      for (const w of [...waiters]) w.resolve();
      waiters.clear();
      resubscribeAll();
    });
    sock.on('unexpected-response', (req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      req.destroy();
      if (status === 401 || status === 403) {
        // 鉴权失败不重连
        stop(new ClientError('auth_failed'));
        emit({ type: 'auth_failed', status });
      } else if (status === 409) {
        // 子账号没有分配 VM：重连也没用，停止（决策 16）
        tokenUnavailable('no_vm');
      }
      sock.terminate();
    });
    sock.on('error', (err) => {
      // 断开由 close 统一处理；错误对象里可能带地址，不往外传，握手之前失败的只报类别
      if (!opened && !stopped) emit({ type: 'connect_error', reason: connectErrorReason(err) });
    });
    sock.on('ping', seen);
    sock.on('pong', seen);
    sock.on('message', (data: RawData, isBinary: boolean) => {
      seen();
      const decoded = decodeAtClient({ data: toBytes(data), binary: isBinary }, { maxBytes: FORWARDED_FRAME_MAX_BYTES });
      if (decoded.kind === 'close') {
        sock.close(1009, 'frame too large');
        return;
      }
      if (decoded.kind === 'ok') onFrame(decoded.frame);
      else if (decoded.kind === 'stream') streams.handleFrame(decoded.frame);
      // drop、reply：丢弃，连接保持（客户端不回复服务端）
    });
    sock.on('close', (code: number) => {
      if (hbTimer !== undefined) clearInterval(hbTimer);
      if (ws === sock) ws = undefined;
      // 管理端的关闭码（决策 16）：先发 closed_by_manager；4001 停止重连，4002、4003 之后立即重连一次
      const byManager = opened && endReason === undefined && isManagerCloseCode(code) ? code : null;
      if (byManager !== null) {
        emit({ type: 'closed_by_manager', code: byManager });
        if (byManager === 4001) stop(new ClientError('closed_by_manager'));
      }
      if (opened) {
        connected = false;
        failPending(endReason?.kind === 'closed' ? 'closed' : 'disconnected');
        if (endReason?.kind === 'closed') streams.closed();
        else streams.disconnected();
        // 调用方自己 close() 的不算断线，不发状态（命令行客户端会据此提示"断线，重连中"）
        if (endReason?.kind !== 'closed') emit({ type: 'disconnected', code: code || null });
      }
      if ((byManager === 4002 || byManager === 4003) && !immediate) {
        // 不等退避；这一次失败后才按退避走。这条连接本身就是立即重连建立的，就不再立即重连（走下面的退避）
        connect(true);
        return;
      }
      scheduleReconnect();
    });
  }

  connect();

  return {
    get connected() {
      return connected;
    },
    onStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    waitConnected(timeoutMs) {
      if (connected) return Promise.resolve();
      if (endReason !== undefined) return Promise.reject(endReason);
      return new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const w = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (e: Error) => {
            clearTimeout(timer);
            reject(e);
          },
        };
        waiters.add(w);
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => {
            waiters.delete(w);
            reject(new ClientError('timeout'));
          }, timeoutMs);
        }
      });
    },
    call,
    execStream: (params) => streams.execStream(params),
    download: (path) => streams.download(path),
    upload: (path, source, uploadOptions) => streams.upload(path, source, uploadOptions),
    subscribe(sid, afterSeq, handlers) {
      for (const other of subs) {
        if (other.sid === sid) throw new Error('already subscribed to this session; close the existing subscription first');
      }
      let resolveReady!: () => void;
      let rejectReady!: (e: Error) => void;
      const ready = new Promise<void>((res, rej) => {
        resolveReady = res;
        rejectReady = rej;
      });
      ready.catch(() => {}); // 调用方不看 ready 时不算未处理的拒绝
      const sub: Sub = {
        sid,
        lastSeq: afterSeq,
        closed: false,
        handlers,
        settled: false,
        settle(error) {
          if (this.settled) return;
          this.settled = true;
          if (error === undefined) resolveReady();
          else rejectReady(error);
        },
      };
      subs.add(sub);
      doSubscribe(sub);
      return {
        sid,
        get lastSeq() {
          return sub.lastSeq;
        },
        ready,
        close() {
          sub.closed = true;
          subs.delete(sub);
          sub.settle(new ClientError('closed'));
        },
      };
    },
    async close() {
      if (endReason === undefined) stop(new ClientError('closed'));
      else stopped = true;
      for (const sub of subs) {
        sub.closed = true;
        sub.settle(new ClientError('closed'));
      }
      subs.clear();
      failPending('closed');
      streams.closed();
      const sock = ws;
      if (sock === undefined || sock.readyState === WebSocket.CLOSED) return;
      const closed = new Promise<void>((r) => sock.once('close', () => r()));
      if (sock.readyState === WebSocket.OPEN) sock.close(1000, 'client closing');
      else sock.terminate();
      const timer = setTimeout(() => sock.terminate(), 1000);
      await closed;
      clearTimeout(timer);
    },
  };
}
