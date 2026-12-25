// 网关的路由状态（design.md 决策 6）：和 WebSocket 无关，连接抽象成 Peer，方便单元测试。
//
// - 使用端 → 中转端：解码时已去掉多余字段（使用端塞的路由字段在这一步就没了），请求 ID 换成管理端生成的 ID，
//   记下"管理端 ID → (使用端连接, 原请求 ID)"，带上 cid 转给它绑定的中转端。
// - 中转端 → 使用端：响应只认发往这条中转端连接、尚未完成的管理端 ID；事件只投递给 cid 连在这台中转端上、
//   并且订阅过（或正在订阅）该会话的使用端连接。其余丢弃。
// - 改写后的帧按实际编码结果量大小，超过 FORWARDED_FRAME_MAX_BYTES 的不转发
//   （请求回 BAD_REQUEST，响应回 INTERNAL，事件丢弃），都记日志。
// - 处理帧时的未预料异常：带合法 id 的请求回 INTERNAL，不带异常内容；日志只记异常类型名。
//
// 流（p1b-files-and-streams design.md 决策 4，规格 gateway-routing「流只在打开它的使用端连接和中转端之间转发」）：
// - 转发 exec.stream、fs.download、fs.upload 请求时登记 (cid, streamId) → {中转端, 方法}；这条连接上未结束的流
//   满 MAX_STREAMS_PER_CONNECTION 个、或 streamId 和未结束的流重复时，直接回 BAD_REQUEST，不转发。
// - 使用端的流帧：只收 DATA、CREDIT、END、CANCEL；流已登记、并且登记的中转端就是它现在绑定的在线中转端时，
//   加上 cid 转给中转端。其余悄悄丢弃。
// - 中转端的流帧：只收 DATA、DATA_STDERR、CREDIT、END、ERROR；按 cid 找到连在这台中转端上的使用端连接，
//   并且这条连接上登记了这个 streamId、登记的中转端就是这条中转端连接时，去掉 cid 转给使用端。END、ERROR 转发后注销。
//   其余悄悄丢弃（流结束前后帧在路上交错是正常的，每帧写日志没有上限）。
// - 格式不合格的二进制消息照常记 frame_dropped。
// - 注销：打开的 RPC 回了错误；打开的 RPC 的结果改写后超过转发上限、改回 INTERNAL 时（中转端那头的流已经打开，
//   同时替这条使用端连接向中转端发这个流的 CANCEL）；中转端发了 END 或 ERROR；使用端断开；中转端离线或被替换（此时先对每个流给使用端发
//   ERROR AGENT_OFFLINE）。
// - END、ERROR 的载荷只转发，不解析；日志里不记流的载荷。
// - subscription_lost：cid 连在这台中转端上、并且订阅过（或正在订阅）这个会话时，去掉 cid 转给使用端，
//   并把这个会话从这条连接的订阅里去掉；其余丢弃。
// - client_flow：由网关调 sendClientFlow 发给使用端连接绑定的在线中转端；连接已断开时不发。
//
// 管理端自己的请求（p2-manager design.md 决策 9，cid 为保留的 mgr）：
// - requestAgent 发 agent.* 或审计用的 session.list、session.subscribe。请求 ID 也是 m<n>，和转发的请求共用一个计数器，
//   放在另一张表里，所以两边的 ID 不会相同；响应按 ID 找回，结果用 protocol 的 schema 校验。
// - 结局：结果合格 → ok；中转端回错误 → rpc；结果不合格 → bad_result；不在线、连接断开或被替换 → agent_offline；
//   timeoutMs 内没回（时钟计时）→ timeout，之后到的响应按"未知请求"丢弃。
// - 中转端发来 cid 为 mgr 的会话事件、subscription_lost 只交给 observer.mgr，不投递给任何使用端；流帧直接丢弃（管理端不开流）。
import {
  FORWARDED_FRAME_MAX_BYTES,
  MAX_FRAME_BYTES,
  MAX_STREAMS_PER_CONNECTION,
  RESERVED_CID,
  WS_CLOSE_CODES,
  decodeFromAgent,
  decodeFromClient,
  encodeFrame,
  encodeStreamFrame,
  errorFrame,
  internalError,
  isManagerMethod,
  isStreamMethod,
  parseManagerResult,
  parseResult,
  resultFrame,
  rpcError,
  streamErrorFrame,
} from '@deepsea/protocol';
import type {
  ManagerMethod,
  ManagerParamsOf,
  ManagerResultOf,
  ParamsOf,
  ResultOf,
  RpcError,
  AgentStatusCtl,
  AgentStreamFrame,
  AgentSubscriptionLostCtl,
  ClientFlowCtl,
  ClientGoneCtl,
  ClientSessionEvent,
  Method,
  RawMessage,
  RpcResponse,
  StreamFrame,
  StreamMethod,
  StreamOp,
  SubscriptionLostCtl,
} from '@deepsea/protocol';
import type { Clock, TimerHandle } from './clock.ts';
import { systemClock } from './clock.ts';
import type { Logger } from './log.ts';

/** 管理端以 mgr 发给中转端的方法：管理端专用的 agent.*，加上审计订阅用的两个（决策 10）。 */
export type MgrMethod = ManagerMethod | 'session.list' | 'session.subscribe';
export type MgrParamsOf<M extends MgrMethod> = M extends ManagerMethod ? ManagerParamsOf<M> : M extends Method ? ParamsOf<M> : never;
export type MgrResultOf<M extends MgrMethod> = M extends ManagerMethod ? ManagerResultOf<M> : M extends Method ? ResultOf<M> : never;

/** requestAgent 的结局（见文件头"管理端自己的请求"）。 */
export type AgentRequestResult<M extends MgrMethod> =
  | { ok: true; result: MgrResultOf<M> }
  | { ok: false; error: 'agent_offline' | 'timeout' | 'bad_result' }
  | { ok: false; error: 'rpc'; rpc: RpcError };

interface MgrPending {
  agent: AgentState;
  method: MgrMethod;
  timer: TimerHandle;
  resolve(r: AgentRequestResult<MgrMethod>): void;
}

/** 一条连接的发送端。 */
export interface Peer {
  /** 字符串作为文本消息发送，Uint8Array 作为二进制消息（流帧）发送。 */
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
  /** 已交给这条连接、还没发到网络上的字节数（ws 的 bufferedAmount）。 */
  readonly bufferedAmount: number;
}

/** WebSocket 关闭码：帧超过大小上限（RFC 6455 的 1009）。 */
export const CLOSE_TOO_LARGE = 1009;
/** 同一台中转端的新连接替换旧连接（protocol 的 WS_CLOSE_CODES.replaced，4000）。 */
export const CLOSE_REPLACED = WS_CLOSE_CODES.replaced;

export interface AgentConn {
  readonly agentId: string;
  readonly peer: Peer;
}

export interface ClientConn {
  readonly cid: string;
  /** 日志里的名字：客户端名或子账号用户名。 */
  readonly name: string;
  /** 限速、连接数、断开和 ownsNow 的单位（p2-manager design.md 决策 5）：`cfg:<客户端名>` 或 `sub:<子账号 ID>`。 */
  readonly identity: string;
  readonly agentId: string;
  readonly peer: Peer;
}

/** 路由转发的一个使用端请求（审计用）。 */
export interface ObservedRequest {
  /** 管理端换成的请求 ID（m<n>），request 和 outcome 用它对上。 */
  requestId: string;
  agentId: string;
  cid: string;
  identity: string;
  /** 使用端连接的显示名（子账号用户名或客户端名）。 */
  name: string;
  method: Method;
  params: unknown;
}

/** 一个流因连接断开而结束（使用端断开或中转端离线），没有 END、ERROR、CANCEL 帧。 */
export interface ObservedStreamClosed {
  agentId: string;
  cid: string;
  streamId: number;
  reason: 'client_gone' | 'agent_offline';
}

/**
 * 审计的接入点（p2-manager design.md 决策 5、10）。每个回调都在路由里接住异常，记 internal_error，不影响转发。
 * 都是可选的：第 8 组只定义接口，调用点在用到它的组里接上（mgr 在第 9 组，其余在第 13 组）。
 */
export interface RouterObserver {
  /** 转发了一个使用端请求。 */
  request?(e: ObservedRequest): void;
  /** 转发的请求有了结局：响应回来（result 或 error），或作废（连接断开、中转端离线）。 */
  outcome?(e: ObservedRequest & ({ result: unknown } | { error: { code: string } } | { abandoned: true })): void;
  /** 转发了一个流帧。up 是使用端到中转端。 */
  stream?(e: { agentId: string; cid: string; identity: string; direction: 'up' | 'down'; frame: StreamFrame }): void;
  /** 中转端发来 cid 为 mgr 的帧（解码后的帧或流帧）。 */
  mgr?(agentId: string, frame: unknown): void;
  /** 一个已登记的流因连接断开而结束。 */
  streamClosed?(e: ObservedStreamClosed): void;
}

export interface RouterOptions {
  /** 转发使用端的每一帧前调；为假时不转发，以 4002 关闭这条连接（决策 5）。默认总为真。 */
  ownsNow?: (identity: string, agentId: string) => boolean;
  observer?: RouterObserver;
  /** requestAgent 的超时计时，默认 systemClock。 */
  clock?: Clock;
}

interface AgentState extends AgentConn {
  current: boolean;
}

/** 一个登记了的流（design.md 决策 4）。 */
interface StreamEntry {
  readonly streamId: number;
  readonly method: StreamMethod;
  /** 打开时这条使用端连接绑定的中转端连接；中转端被替换后旧流随旧连接一起注销。 */
  readonly agent: AgentState;
  /** 打开的 RPC 已经成功回来。中转端离线时，还在打开中的流只回 RPC 错误，不再发流的 ERROR。 */
  opened: boolean;
}

/** 使用端只能发的操作码（规格 gateway-routing「流帧的方向」）。 */
const CLIENT_STREAM_OPS: ReadonlySet<StreamOp> = new Set(['data', 'credit', 'end', 'cancel']);
/** 中转端只能发的操作码。 */
const AGENT_STREAM_OPS: ReadonlySet<StreamOp> = new Set(['data', 'data_stderr', 'credit', 'end', 'error']);

interface ClientState extends ClientConn {
  open: boolean;
  /** 未结束的流，按 streamId。 */
  streams: Map<number, StreamEntry>;
  /** 订阅成功过的会话。 */
  subscribed: Set<string>;
  /** 已转发、还没收到响应的 session.subscribe 个数，按会话计。补发的事件可能先于响应到达，这期间也要投递。 */
  subscribing: Map<string, number>;
}

interface Pending {
  agent: AgentState;
  client: ClientState;
  originalId: string;
  method: Method;
  sid: string | undefined;
  /** 打开流的请求：登记的流（打开失败时据此注销，成功时标为已打开）。 */
  stream: StreamEntry | undefined;
  /** 交给审计的请求（决策 10）。 */
  observed: ObservedRequest;
}

function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** 管理端转发给中转端的一个请求（RPC 记录器用，见 GatewayOptions.onForwardRequest）。 */
export interface ForwardedRequest {
  agentId: string;
  method: string;
  params: unknown;
}

export class Router {
  private readonly agents = new Map<string, AgentState>();
  private readonly clients = new Map<string, ClientState>();
  private readonly pending = new Map<string, Pending>();
  /** 管理端自己发的请求；ID 和 pending 共用 nextRequest。 */
  private readonly mgrPending = new Map<string, MgrPending>();
  private nextRequest = 0;
  private nextClient = 0;

  private readonly log: Logger;
  private readonly onForward: ((r: ForwardedRequest) => void) | undefined;

  private readonly options: RouterOptions;

  constructor(log: Logger, onForward?: (r: ForwardedRequest) => void, options: RouterOptions = {}) {
    this.log = log;
    this.onForward = onForward;
    this.options = options;
  }

  /** 中转端上线。已有同一台中转端的连接时，关闭旧连接，以新连接为准。 */
  attachAgent(agentId: string, peer: Peer): AgentConn {
    const old = this.agents.get(agentId);
    const conn: AgentState = { agentId, peer, current: true };
    if (old !== undefined) {
      old.current = false;
      this.failPending(old);
      this.endStreams(old);
      this.log.info('agent_replaced', { agentId });
      old.peer.close(CLOSE_REPLACED, 'replaced');
    }
    this.agents.set(agentId, conn);
    this.log.info('agent_online', { agentId });
    // 替换时旧连接上的订阅已经作废，同样发 online，让使用端重新订阅
    for (const c of this.boundClients(agentId)) {
      c.subscribed.clear();
      c.subscribing.clear();
      this.sendStatus(c, true);
    }
    return conn;
  }

  /** 中转端断开。已被替换的旧连接断开时什么都不做。 */
  detachAgent(conn: AgentConn): void {
    const state = conn as AgentState;
    if (!state.current) return;
    state.current = false;
    this.agents.delete(state.agentId);
    this.failPending(state);
    this.endStreams(state);
    this.log.info('agent_offline', { agentId: state.agentId });
    for (const c of this.boundClients(state.agentId)) {
      c.subscribed.clear();
      c.subscribing.clear();
      this.sendStatus(c, false);
    }
  }

  /** identity 默认 `cfg:<name>`（配置文件模式）。cid 是 `c<n>`，不会是保留的 `mgr`。 */
  attachClient(name: string, agentId: string, peer: Peer, identity = `cfg:${name}`): ClientConn {
    const cid = `c${++this.nextClient}`;
    const conn: ClientState = { cid, name, identity, agentId, peer, open: true, subscribed: new Set(), subscribing: new Map(), streams: new Map() };
    this.clients.set(cid, conn);
    this.log.info('client_connected', { cid, client: name, identity, vm: agentId });
    return conn;
  }

  /** 使用端断开：丢掉它未完成的请求，通知它绑定的中转端取消该连接的订阅。 */
  detachClient(conn: ClientConn): void {
    const state = conn as ClientState;
    if (!state.open) return;
    state.open = false;
    this.clients.delete(state.cid);
    for (const [id, p] of [...this.pending]) {
      if (p.client !== state) continue;
      this.pending.delete(id);
      this.observe('outcome', () => this.options.observer?.outcome?.({ ...p.observed, abandoned: true }));
    }
    // 中转端收到 client_gone 后自己结束这条连接上的流，不发帧
    for (const entry of state.streams.values()) {
      if (!entry.opened) continue;
      this.observe('streamClosed', () =>
        this.options.observer?.streamClosed?.({ agentId: state.agentId, cid: state.cid, streamId: entry.streamId, reason: 'client_gone' }),
      );
    }
    state.streams.clear();
    this.log.info('client_disconnected', { cid: state.cid, client: state.name });
    const agent = this.agents.get(state.agentId);
    if (agent !== undefined) {
      const gone: ClientGoneCtl = { ch: 'ctl', type: 'client_gone', cid: state.cid };
      agent.peer.send(encodeFrame(gone));
    }
  }

  /**
   * 向使用端连接绑定的中转端发 client_flow（p1b design.md 决策 8 第 3 条，由网关在积压越过水位时调用）。
   * 连接已断开或中转端不在线时不发，返回是否发出。
   */
  sendClientFlow(conn: ClientConn, paused: boolean): boolean {
    const state = conn as ClientState;
    if (!state.open) return false;
    const agent = this.agents.get(state.agentId);
    if (agent === undefined) return false;
    const ctl: ClientFlowCtl = { ch: 'ctl', type: 'client_flow', cid: state.cid, paused };
    agent.peer.send(encodeFrame(ctl));
    return true;
  }

  /**
   * 管理端以 cid mgr 向中转端发一个请求（决策 9）。总是 resolve，结局见 AgentRequestResult。
   * 中转端不在线时立即以 agent_offline 结束，不发帧。
   */
  requestAgent<M extends MgrMethod>(agentId: string, method: M, params: MgrParamsOf<M>, opts: { timeoutMs: number }): Promise<AgentRequestResult<M>> {
    const agent = this.agents.get(agentId);
    if (agent === undefined) return Promise.resolve({ ok: false, error: 'agent_offline' });
    const id = `m${++this.nextRequest}`;
    const clock = this.options.clock ?? systemClock;
    return new Promise<AgentRequestResult<M>>((resolve) => {
      const timer = clock.setTimeout(() => {
        if (this.mgrPending.get(id)?.timer !== timer) return;
        this.mgrPending.delete(id);
        this.log.warn('mgr_request_timeout', { agentId, method });
        resolve({ ok: false, error: 'timeout' });
      }, opts.timeoutMs);
      this.mgrPending.set(id, { agent, method, timer, resolve: resolve as (r: AgentRequestResult<MgrMethod>) => void });
      try {
        agent.peer.send(encodeFrame({ ch: 'rpc', id, method, params, cid: RESERVED_CID }));
      } catch (err) {
        this.log.error('internal_error', { path: '/agent', agentId, errorName: errorName(err) });
        this.finishMgr(id, { ok: false, error: 'agent_offline' });
      }
    });
  }

  /** 结束一个管理端自己的请求（停掉计时器、从表里去掉）。 */
  private finishMgr(id: string, r: AgentRequestResult<MgrMethod>): void {
    const p = this.mgrPending.get(id);
    if (p === undefined) return;
    this.mgrPending.delete(id);
    (this.options.clock ?? systemClock).clearTimeout(p.timer);
    p.resolve(r);
  }

  /** 是否在线（测试和状态查询用）。 */
  isAgentOnline(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  /** 尚未完成的转发请求数（测试用）。 */
  pendingCount(): number {
    return this.pending.size;
  }

  /**
   * 处理使用端发来的一条消息。文本消息按 JSON 帧处理；二进制消息按流帧处理（见文件头"流"）：
   * 合格并且属于这条连接上登记的流、方向对的，加上 cid 转给中转端，其余丢弃。
   */
  handleClientMessage(conn: ClientConn, raw: RawMessage): void {
    const client = conn as ClientState;
    if (!client.open) return;
    let requestId: string | undefined;
    let forwardedId: string | undefined;
    try {
      const decoded = decodeFromClient(raw, { maxBytes: MAX_FRAME_BYTES });
      if (decoded.kind === 'close') {
        this.log.warn('connection_closed_oversize', { path: '/client', cid: client.cid });
        client.peer.close(CLOSE_TOO_LARGE, 'frame too large');
        return;
      }
      if (decoded.kind === 'drop') {
        this.log.warn('frame_dropped', { path: '/client', cid: client.cid, reason: decoded.reason });
        return;
      }
      if (decoded.kind === 'reply') {
        client.peer.send(encodeFrame(errorFrame(decoded.id, decoded.error)));
        return;
      }
      // 要转给中转端的帧（请求和流帧）：先查这个身份此刻是否仍拥有这台中转端（决策 5）
      if (this.options.ownsNow !== undefined && !this.options.ownsNow(client.identity, client.agentId)) {
        this.log.warn('ownership_lost', { cid: client.cid, identity: client.identity, vm: client.agentId });
        this.detachClient(client);
        client.peer.close(WS_CLOSE_CODES.vmReclaimed, 'reclaimed');
        return;
      }
      if (decoded.kind === 'stream') {
        this.routeClientStream(client, decoded.frame);
        return;
      }
      const req = decoded.frame;
      requestId = req.id;
      const agent = this.agents.get(client.agentId);
      if (agent === undefined) {
        client.peer.send(encodeFrame(errorFrame(req.id, rpcError('AGENT_OFFLINE', 'agent offline'))));
        return;
      }
      const id = `m${++this.nextRequest}`;
      const text = encodeFrame({ ch: 'rpc', id, method: req.method, params: req.params, cid: client.cid });
      if (utf8Length(text) > FORWARDED_FRAME_MAX_BYTES) {
        this.log.warn('frame_too_large', { path: '/client', cid: client.cid, what: 'request' });
        client.peer.send(encodeFrame(errorFrame(req.id, rpcError('BAD_REQUEST', 'request too large after re-encoding'))));
        return;
      }
      let stream: StreamEntry | undefined;
      if (isStreamMethod(req.method)) {
        const streamId = (req.params as { streamId: number }).streamId;
        if (client.streams.size >= MAX_STREAMS_PER_CONNECTION || client.streams.has(streamId)) {
          client.peer.send(encodeFrame(errorFrame(req.id, rpcError('BAD_REQUEST', 'too many streams or duplicate stream id'))));
          return;
        }
        stream = { streamId, method: req.method, agent, opened: false };
        client.streams.set(streamId, stream);
      }
      const sid = req.method === 'session.subscribe' ? req.params.sid : undefined;
      const observed: ObservedRequest = {
        requestId: id,
        agentId: client.agentId,
        cid: client.cid,
        identity: client.identity,
        name: client.name,
        method: req.method,
        params: req.params,
      };
      this.pending.set(id, { agent, client, originalId: req.id, method: req.method, sid, stream, observed });
      forwardedId = id;
      if (sid !== undefined) client.subscribing.set(sid, (client.subscribing.get(sid) ?? 0) + 1);
      agent.peer.send(text);
      this.observe('request', () => this.options.observer?.request?.(observed));
      if (this.onForward !== undefined) {
        try {
          this.onForward({ agentId: client.agentId, method: req.method, params: req.params });
        } catch {
          // 观察者出错不影响转发
        }
      }
    } catch (err) {
      this.log.error('internal_error', { path: '/client', cid: client.cid, errorName: errorName(err) });
      if (forwardedId !== undefined) {
        const p = this.pending.get(forwardedId);
        if (p?.stream !== undefined) this.unregisterStream(client, p.stream);
        this.completePending(forwardedId);
        if (p !== undefined) this.observe('outcome', () => this.options.observer?.outcome?.({ ...p.observed, abandoned: true }));
      }
      if (requestId !== undefined && client.open) {
        try {
          client.peer.send(encodeFrame(errorFrame(requestId, internalError())));
        } catch {
          // 连回错误都发不出去，只能放弃这一帧
        }
      }
    }
  }

  /**
   * 处理中转端发来的一条消息。文本消息按 JSON 帧处理；二进制消息按流帧处理（见文件头"流"）：
   * 合格并且 cid、streamId 对得上这台中转端上登记的流、方向对的，去掉 cid 转给使用端，其余丢弃。
   */
  handleAgentMessage(conn: AgentConn, raw: RawMessage): void {
    const agent = conn as AgentState;
    if (!agent.current) return;
    try {
      const decoded = decodeFromAgent(raw, { maxBytes: MAX_FRAME_BYTES });
      if (decoded.kind === 'close') {
        this.log.warn('connection_closed_oversize', { path: '/agent', agentId: agent.agentId });
        agent.peer.close(CLOSE_TOO_LARGE, 'frame too large');
        return;
      }
      if (decoded.kind === 'stream') {
        this.routeAgentStream(agent, decoded.frame);
        return;
      }
      if (decoded.kind !== 'ok') {
        this.log.warn('frame_dropped', { path: '/agent', agentId: agent.agentId, reason: decoded.kind === 'drop' ? decoded.reason : 'unexpected' });
        return;
      }
      const frame = decoded.frame;
      if (frame.ch === 'rpc') this.routeResponse(agent, frame);
      else if (frame.ch === 'session') this.routeEvent(agent, frame);
      else this.routeLost(agent, frame);
    } catch (err) {
      this.log.error('internal_error', { path: '/agent', agentId: agent.agentId, errorName: errorName(err) });
    }
  }

  private routeResponse(agent: AgentState, frame: RpcResponse): void {
    const m = this.mgrPending.get(frame.id);
    if (m !== undefined && m.agent === agent) {
      if (!('result' in frame)) {
        this.finishMgr(frame.id, { ok: false, error: 'rpc', rpc: frame.error });
        return;
      }
      const parsed = isManagerMethod(m.method) ? parseManagerResult(m.method, frame.result) : parseResult(m.method, frame.result);
      if (!parsed.ok) this.log.warn('mgr_bad_result', { agentId: agent.agentId, method: m.method });
      this.finishMgr(frame.id, parsed.ok ? { ok: true, result: parsed.result as MgrResultOf<MgrMethod> } : { ok: false, error: 'bad_result' });
      return;
    }
    const p = this.pending.get(frame.id);
    if (p === undefined || p.agent !== agent) {
      this.log.warn('frame_dropped', { path: '/agent', agentId: agent.agentId, reason: 'response to unknown request' });
      return;
    }
    this.completePending(frame.id);
    const ok = 'result' in frame;
    this.observe('outcome', () =>
      this.options.observer?.outcome?.('result' in frame ? { ...p.observed, result: frame.result } : { ...p.observed, error: { code: frame.error.code } }),
    );
    if (p.stream !== undefined) {
      // 打开失败：注销（这个 streamId 之后可以再用）；成功：标为已打开
      if (!ok) this.unregisterStream(p.client, p.stream);
      else p.stream.opened = true;
    }
    if (!p.client.open) return;
    const out = ok ? resultFrame(p.originalId, frame.result) : errorFrame(p.originalId, frame.error);
    const text = encodeFrame(out);
    if (utf8Length(text) > FORWARDED_FRAME_MAX_BYTES) {
      this.log.warn('frame_too_large', { path: '/agent', agentId: agent.agentId, what: 'response' });
      p.client.peer.send(encodeFrame(errorFrame(p.originalId, internalError())));
      // 打开流的结果超限、改回了 INTERNAL：使用端当作打开失败，这里也注销，并替使用端让中转端收尾（统一审查第 1 轮 F-manager-3）
      if (p.stream !== undefined && ok) {
        this.unregisterStream(p.client, p.stream);
        agent.peer.send(encodeStreamFrame({ op: 'cancel', streamId: p.stream.streamId }, p.client.cid));
      }
      return;
    }
    // 订阅成功的响应确实送出去了才登记；超限改回 INTERNAL 的按失败处理（design.md 决策 6）
    if (p.sid !== undefined && ok) p.client.subscribed.add(p.sid);
    p.client.peer.send(text);
  }

  /** cid 为 mgr 的帧只交给审计（决策 9），观察者的异常接住记日志。 */
  private toMgr(agent: AgentState, frame: unknown): void {
    try {
      this.options.observer?.mgr?.(agent.agentId, frame);
    } catch (err) {
      this.log.error('internal_error', { path: '/agent', agentId: agent.agentId, what: 'observer.mgr', errorName: errorName(err) });
    }
  }

  private routeEvent(agent: AgentState, frame: ClientSessionEvent & { cid: string }): void {
    if (frame.cid === RESERVED_CID) {
      this.toMgr(agent, frame);
      return;
    }
    const client = this.clients.get(frame.cid);
    if (
      client === undefined ||
      client.agentId !== agent.agentId ||
      !(client.subscribed.has(frame.sid) || (client.subscribing.get(frame.sid) ?? 0) > 0)
    ) {
      this.log.warn('frame_dropped', { path: '/agent', agentId: agent.agentId, reason: 'event for unknown or unsubscribed client' });
      return;
    }
    const out: ClientSessionEvent = { ch: 'session', sid: frame.sid, seq: frame.seq, msg: frame.msg };
    const text = encodeFrame(out);
    if (utf8Length(text) > FORWARDED_FRAME_MAX_BYTES) {
      this.log.warn('frame_too_large', { path: '/agent', agentId: agent.agentId, what: 'event' });
      return;
    }
    client.peer.send(text);
  }

  /** 使用端的流帧：方向对、流已登记、登记的中转端就是现在在线的那条连接时，加上 cid 转给中转端。 */
  private routeClientStream(client: ClientState, frame: StreamFrame): void {
    if (!CLIENT_STREAM_OPS.has(frame.op)) {
      this.log.warn('frame_dropped', { path: '/client', cid: client.cid, reason: 'stream opcode not allowed from client' });
      return;
    }
    const entry = client.streams.get(frame.streamId);
    // 没登记的流：悄悄丢弃（流结束前后帧在路上交错是正常的）
    if (entry === undefined || this.agents.get(client.agentId) !== entry.agent) return;
    entry.agent.peer.send(encodeStreamFrame(frame, client.cid));
    this.observe('stream', () =>
      this.options.observer?.stream?.({ agentId: client.agentId, cid: client.cid, identity: client.identity, direction: 'up', frame }),
    );
  }

  /** 中转端的流帧：方向对、cid 连在这台中转端上、这条连接登记了这个流并且是经这条中转端连接打开的，去掉 cid 转给使用端。 */
  private routeAgentStream(agent: AgentState, frame: AgentStreamFrame): void {
    if (frame.cid === RESERVED_CID) return; // 管理端不开流，cid 为 mgr 的流帧直接丢弃
    if (!AGENT_STREAM_OPS.has(frame.op)) {
      this.log.warn('frame_dropped', { path: '/agent', agentId: agent.agentId, reason: 'stream opcode not allowed from agent' });
      return;
    }
    const client = this.clients.get(frame.cid);
    if (client === undefined || client.agentId !== agent.agentId) return;
    const entry = client.streams.get(frame.streamId);
    if (entry === undefined || entry.agent !== agent) return;
    if (frame.op === 'end' || frame.op === 'error') this.unregisterStream(client, entry);
    const { cid: _cid, ...out } = frame;
    client.peer.send(encodeStreamFrame(out as StreamFrame));
    this.observe('stream', () =>
      this.options.observer?.stream?.({ agentId: agent.agentId, cid: client.cid, identity: client.identity, direction: 'down', frame: out as StreamFrame }),
    );
  }

  /** 调审计的回调；异常接住记 internal_error，不影响转发（决策 5）。 */
  private observe(what: string, fn: () => void): void {
    if (this.options.observer === undefined) return;
    try {
      fn();
    } catch (err) {
      this.log.error('internal_error', { what: `observer.${what}`, errorName: errorName(err) });
    }
  }

  /** 管理端以 cid mgr 给中转端发 client_flow（审计订阅的背压，决策 10）。中转端不在线时不发，返回是否发出。 */
  sendMgrFlow(agentId: string, paused: boolean): boolean {
    const agent = this.agents.get(agentId);
    if (agent === undefined) return false;
    const ctl: ClientFlowCtl = { ch: 'ctl', type: 'client_flow', cid: RESERVED_CID, paused };
    agent.peer.send(encodeFrame(ctl));
    return true;
  }

  private unregisterStream(client: ClientState, entry: StreamEntry): void {
    if (client.streams.get(entry.streamId) === entry) client.streams.delete(entry.streamId);
  }

  /** 中转端连接没了：经它打开的流都注销；已打开的给使用端发 ERROR AGENT_OFFLINE（打开中的已由 failPending 回了 RPC 错误）。 */
  private endStreams(agent: AgentState): void {
    for (const c of this.boundClients(agent.agentId)) {
      for (const entry of [...c.streams.values()]) {
        if (entry.agent !== agent) continue;
        c.streams.delete(entry.streamId);
        if (entry.opened) {
          this.observe('streamClosed', () =>
            this.options.observer?.streamClosed?.({ agentId: agent.agentId, cid: c.cid, streamId: entry.streamId, reason: 'agent_offline' }),
          );
        }
        if (entry.opened) c.peer.send(encodeStreamFrame(streamErrorFrame(entry.streamId, rpcError('AGENT_OFFLINE', 'agent offline'))));
      }
    }
  }

  /** subscription_lost：只转给连在这台中转端上、订阅过（或正在订阅）这个会话的连接，并去掉这个订阅。 */
  private routeLost(agent: AgentState, frame: AgentSubscriptionLostCtl): void {
    if (frame.cid === RESERVED_CID) {
      this.toMgr(agent, frame);
      return;
    }
    const client = this.clients.get(frame.cid);
    if (
      client === undefined ||
      client.agentId !== agent.agentId ||
      !(client.subscribed.has(frame.sid) || (client.subscribing.get(frame.sid) ?? 0) > 0)
    ) {
      this.log.warn('frame_dropped', { path: '/agent', agentId: agent.agentId, reason: 'subscription_lost for unknown or unsubscribed client' });
      return;
    }
    // 只去掉已成功的订阅；在途的 session.subscribe 会在中转端重新登记，照常投递
    client.subscribed.delete(frame.sid);
    const out: SubscriptionLostCtl = { ch: 'ctl', type: 'subscription_lost', sid: frame.sid, oldestSeq: frame.oldestSeq };
    client.peer.send(encodeFrame(out));
  }

  /** 去掉一条待完成的请求；是 session.subscribe 的，同时减掉"正在订阅"的计数。 */
  private completePending(id: string): void {
    const p = this.pending.get(id);
    if (p === undefined) return;
    this.pending.delete(id);
    if (p.sid !== undefined) {
      const n = (p.client.subscribing.get(p.sid) ?? 0) - 1;
      if (n > 0) p.client.subscribing.set(p.sid, n);
      else p.client.subscribing.delete(p.sid);
    }
  }

  /** 中转端连接没了：发往它、尚未完成的请求都以 AGENT_OFFLINE 结束。 */
  private failPending(agent: AgentState): void {
    for (const [id, p] of [...this.pending]) {
      if (p.agent !== agent) continue;
      this.completePending(id);
      this.observe('outcome', () => this.options.observer?.outcome?.({ ...p.observed, abandoned: true }));
      if (p.client.open) p.client.peer.send(encodeFrame(errorFrame(p.originalId, rpcError('AGENT_OFFLINE', 'agent offline'))));
    }
    for (const [id, m] of [...this.mgrPending]) if (m.agent === agent) this.finishMgr(id, { ok: false, error: 'agent_offline' });
  }

  private boundClients(agentId: string): ClientState[] {
    return [...this.clients.values()].filter((c) => c.agentId === agentId && c.open);
  }

  private sendStatus(client: ClientState, online: boolean): void {
    const ctl: AgentStatusCtl = { ch: 'ctl', type: 'agent_status', online };
    client.peer.send(encodeFrame(ctl));
  }
}

/** 只取异常的类型名，不取 message 和堆栈（里面可能有路径、凭据）。类型名也限定字符，防止日志注入。 */
function errorName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : 'Error';
}
