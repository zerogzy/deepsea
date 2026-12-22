// 网关的路由状态（design.md 决策 6）：和 WebSocket 无关，连接抽象成 Peer，方便单元测试。
//
// - 使用端 → 中转端：解码时已去掉多余字段（使用端塞的路由字段在这一步就没了），请求 ID 换成管理端生成的 ID，
//   记下"管理端 ID → (使用端连接, 原请求 ID)"，带上 cid 转给它绑定的中转端。
// - 中转端 → 使用端：响应只认发往这条中转端连接、尚未完成的管理端 ID；事件只投递给 cid 连在这台中转端上、
//   并且订阅过（或正在订阅）该会话的使用端连接。其余丢弃。
// - 改写后的帧按实际编码结果量大小，超过 FORWARDED_FRAME_MAX_BYTES 的不转发
//   （请求回 BAD_REQUEST，响应回 INTERNAL，事件丢弃），都记日志。
// - 处理帧时的未预料异常：带合法 id 的请求回 INTERNAL，不带异常内容；日志只记异常类型名。
import {
  FORWARDED_FRAME_MAX_BYTES,
  MAX_FRAME_BYTES,
  decodeFromAgent,
  decodeFromClient,
  encodeFrame,
  errorFrame,
  internalError,
  resultFrame,
  rpcError,
} from '@moor/protocol';
import type { AgentStatusCtl, ClientGoneCtl, ClientSessionEvent, Method, RawMessage, RpcResponse } from '@moor/protocol';
import type { Logger } from './log.ts';

/** 一条连接的发送端。 */
export interface Peer {
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** WebSocket 关闭码：帧超过大小上限（RFC 6455 的 1009）。 */
export const CLOSE_TOO_LARGE = 1009;
/** 同一台中转端的新连接替换旧连接。 */
export const CLOSE_REPLACED = 4000;

export interface AgentConn {
  readonly agentId: string;
  readonly peer: Peer;
}

export interface ClientConn {
  readonly cid: string;
  readonly name: string;
  readonly agentId: string;
  readonly peer: Peer;
}

interface AgentState extends AgentConn {
  current: boolean;
}

interface ClientState extends ClientConn {
  open: boolean;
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
}

function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export class Router {
  private readonly agents = new Map<string, AgentState>();
  private readonly clients = new Map<string, ClientState>();
  private readonly pending = new Map<string, Pending>();
  private nextRequest = 0;
  private nextClient = 0;

  private readonly log: Logger;

  constructor(log: Logger) {
    this.log = log;
  }

  /** 中转端上线。已有同一台中转端的连接时，关闭旧连接，以新连接为准。 */
  attachAgent(agentId: string, peer: Peer): AgentConn {
    const old = this.agents.get(agentId);
    const conn: AgentState = { agentId, peer, current: true };
    if (old !== undefined) {
      old.current = false;
      this.failPending(old);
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
    this.log.info('agent_offline', { agentId: state.agentId });
    for (const c of this.boundClients(state.agentId)) {
      c.subscribed.clear();
      c.subscribing.clear();
      this.sendStatus(c, false);
    }
  }

  attachClient(name: string, agentId: string, peer: Peer): ClientConn {
    const cid = `c${++this.nextClient}`;
    const conn: ClientState = { cid, name, agentId, peer, open: true, subscribed: new Set(), subscribing: new Map() };
    this.clients.set(cid, conn);
    this.log.info('client_connected', { cid, client: name });
    return conn;
  }

  /** 使用端断开：丢掉它未完成的请求，通知它绑定的中转端取消该连接的订阅。 */
  detachClient(conn: ClientConn): void {
    const state = conn as ClientState;
    if (!state.open) return;
    state.open = false;
    this.clients.delete(state.cid);
    for (const [id, p] of this.pending) if (p.client === state) this.pending.delete(id);
    this.log.info('client_disconnected', { cid: state.cid, client: state.name });
    const agent = this.agents.get(state.agentId);
    if (agent !== undefined) {
      const gone: ClientGoneCtl = { ch: 'ctl', type: 'client_gone', cid: state.cid };
      agent.peer.send(encodeFrame(gone));
    }
  }

  /** 是否在线（测试和状态查询用）。 */
  isAgentOnline(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  /** 尚未完成的转发请求数（测试用）。 */
  pendingCount(): number {
    return this.pending.size;
  }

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
      if (decoded.kind === 'stream') return; // 流的转发在任务 4.3 实现，先丢弃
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
      const sid = req.method === 'session.subscribe' ? req.params.sid : undefined;
      this.pending.set(id, { agent, client, originalId: req.id, method: req.method, sid });
      forwardedId = id;
      if (sid !== undefined) client.subscribing.set(sid, (client.subscribing.get(sid) ?? 0) + 1);
      agent.peer.send(text);
    } catch (err) {
      this.log.error('internal_error', { path: '/client', cid: client.cid, errorName: errorName(err) });
      if (forwardedId !== undefined) this.completePending(forwardedId);
      if (requestId !== undefined && client.open) {
        try {
          client.peer.send(encodeFrame(errorFrame(requestId, internalError())));
        } catch {
          // 连回错误都发不出去，只能放弃这一帧
        }
      }
    }
  }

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
      if (decoded.kind !== 'ok') {
        this.log.warn('frame_dropped', { path: '/agent', agentId: agent.agentId, reason: decoded.kind === 'drop' ? decoded.reason : 'unexpected' });
        return;
      }
      const frame = decoded.frame;
      if (frame.ch === 'rpc') this.routeResponse(agent, frame);
      else if (frame.ch === 'session') this.routeEvent(agent, frame);
      // subscription_lost 的转发在任务 4.3 实现，先丢弃
    } catch (err) {
      this.log.error('internal_error', { path: '/agent', agentId: agent.agentId, errorName: errorName(err) });
    }
  }

  private routeResponse(agent: AgentState, frame: RpcResponse): void {
    const p = this.pending.get(frame.id);
    if (p === undefined || p.agent !== agent) {
      this.log.warn('frame_dropped', { path: '/agent', agentId: agent.agentId, reason: 'response to unknown request' });
      return;
    }
    this.completePending(frame.id);
    const ok = 'result' in frame;
    if (!p.client.open) return;
    const out = ok ? resultFrame(p.originalId, frame.result) : errorFrame(p.originalId, frame.error);
    const text = encodeFrame(out);
    if (utf8Length(text) > FORWARDED_FRAME_MAX_BYTES) {
      this.log.warn('frame_too_large', { path: '/agent', agentId: agent.agentId, what: 'response' });
      p.client.peer.send(encodeFrame(errorFrame(p.originalId, internalError())));
      return;
    }
    // 订阅成功的响应确实送出去了才登记；超限改回 INTERNAL 的按失败处理（design.md 决策 6）
    if (p.sid !== undefined && ok) p.client.subscribed.add(p.sid);
    p.client.peer.send(text);
  }

  private routeEvent(agent: AgentState, frame: ClientSessionEvent & { cid: string }): void {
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
      if (p.client.open) p.client.peer.send(encodeFrame(errorFrame(p.originalId, rpcError('AGENT_OFFLINE', 'agent offline'))));
    }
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
