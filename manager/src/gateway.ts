// 管理端网关（规格 gateway-routing，design.md 决策 6、7、11、13）。
//
// 一个 HTTPS 服务器，两个接入路径：
//   /agent   中转端接入。握手带 `Authorization: Bearer <中转端 token>`，匹配配置里某台中转端的哈希才升级。
//   /client  使用端接入。握手带 `Authorization: Bearer <使用端 token>`，匹配配置里某个客户端的哈希才升级，
//            连接绑定到这个客户端配置的中转端。
// 鉴权失败（缺头、不是 Bearer、token 不匹配、拿中转端 token 连 /client 或反过来）回 HTTP 401，不升级；
// 其他路径回 404。不提供不加密的服务。
//
// 连接建立后的行为：
// - 使用端的每个请求只转给它绑定的中转端，请求 ID 换成管理端生成的 ID，并带上该使用端连接的 cid；
//   中转端不在线时立即回 AGENT_OFFLINE。
// - 中转端的响应只认管理端发出去、尚未完成的 ID，按记录还原成原请求 ID 送回发起的使用端连接，其他的丢弃；
//   会话事件只投递给 cid 连在这台中转端上、并且成功订阅过该会话的使用端连接，去掉 cid 后转发。
// - 中转端上线、离线时，向绑定它的使用端连接发 {ch:'ctl',type:'agent_status',online}；
//   中转端断线时，发往它、尚未完成的请求都以 AGENT_OFFLINE 结束。
// - 使用端断开时，向它绑定的中转端发 {ch:'ctl',type:'client_gone',cid}。
// - 同一台中转端的新连接鉴权通过后，关闭旧连接，以新连接为准。
// - 帧大小：ws 的 maxPayload 等于 MAX_FRAME_BYTES，超过的帧由 ws 关闭发送方连接（关闭码 1009）。
// - 每个使用端（客户端名）同时保持的连接数不超过 limits.client.maxConnections，达到上限后新连接的握手回 429。
// - 发送积压：发帧前积压（ws 的 bufferedAmount）加这一帧超过 SEND_BUFFER_LIMIT_BYTES 就不发，terminate 这条连接
//   （对端不读数据，关闭握手完不成）。中转端连接因此断开时按掉线处理。
// - 每条连接的接收限速见 config.limits 和 p0 design.md 决策 11。超限时使用端和中转端一样处理
//   （p1b-files-and-streams design.md 决策 8 第 1 条）：后来的帧按序排队，暂停读取 socket，令牌够了再按序处理，
//   不断开、不丢帧。日志：使用端 rate_limited / client_resumed（cid、path、kind），中转端 agent_paused / agent_resumed。
// - 流控（p1b design.md 决策 8 第 2、3 条）：
//   - 中转端连接拥塞：每次往中转端连接发帧后看 bufferedAmount，达到 AGENT_CONGESTED_BYTES 就标为拥塞
//     （日志 agent_congested：agentId），之后每 FLOW_POLL_MS 查一次，降到 AGENT_UNCONGESTED_BYTES 以下解除
//     （agent_uncongested）。拥塞期间绑定它的使用端连接全部暂停读取，已读到的帧留在各自的队列里不处理；
//     解除后按原顺序处理再恢复读取。每处理一帧都重新看拥塞状态。
//   - 使用端连接积压：每次往使用端连接发帧后看 bufferedAmount，达到 CLIENT_FLOW_PAUSE_BYTES 就向它绑定的中转端发
//     client_flow（paused: true，日志 client_flow：cid、paused），之后每 FLOW_POLL_MS 查一次，降到
//     CLIENT_FLOW_RESUME_BYTES 以下发 paused: false。只在状态变化时发；连接断开后不再发。
//   - 轮询只在拥塞或暂停期间运行。
//   - 中转端（重新）上线时，对绑定它、仍处在暂停中的使用端连接补发 paused: true（新连接不知道之前的状态）。
// - 往连接写数据的路径（踩坑要点"加'超过就断开'的上限前，列出所有往这里写数据的路径"）。都经过 peerOf，
//   所以都受 SEND_BUFFER_LIMIT_BYTES 约束，发完都看水位：
//   - 往使用端连接：RPC 响应（含中转端的大输出，不受流控，见 p1b design.md Risks）；管理端自己回的错误
//     （AGENT_OFFLINE、BAD_REQUEST、INTERNAL）；会话事件（中转端收到 client_flow 后暂停推送）；下载和
//     exec.stream 的流帧（受流的额度限制，8 个流合计最多 4 MiB）；中转端离线时每个流的 ERROR；agent_status；
//     subscription_lost。
//   - 往中转端连接：转发的 RPC 请求（使用端接收限速，加上拥塞时暂停读取使用端）；上传的流帧和 CREDIT、
//     END、CANCEL（同上）；client_gone；client_flow（每条使用端连接只在状态变化时一帧）。
//   - 不经 peerOf 的只有 ws 自己的 ping、pong 和关闭帧，都很小。
// - 心跳：每 heartbeat.intervalMs 发 ping，heartbeat.timeoutMs 内没收到任何数据或 pong 就关闭连接；
//   因限速或中转端拥塞暂停读取期间不判超时；超时到了时，最近 STALLED_BACKLOG_TIMEOUT_FACTOR 倍心跳超时以内
//   发送积压减少过（某次检查比上次少），也算对端有回应（决策 8 第 4 条）。
// - 处理帧时的未预料异常：带合法 id 的请求回 INTERNAL（message 固定，不带异常内容），连接保持。
import { readFileSync } from 'node:fs';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { MAX_FRAME_BYTES, WS_CLOSE_CODES } from '@moor/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { ManagerConfig } from './config.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { ConnectionLimiter } from './rate-limit.ts';
import type { LimitKind } from './rate-limit.ts';
import { CLOSE_REPLACED, CLOSE_TOO_LARGE, Router } from './router.ts';
import type { AgentConn, ClientConn, ForwardedRequest, Peer } from './router.ts';
import { bearerToken, findTokenIndex } from './tokens.ts';

/** 网关使用的 WebSocket 关闭码。 */
export const CLOSE_CODES = {
  /** 同一台中转端的新连接接入，旧连接被替换。 */
  replaced: CLOSE_REPLACED,
  /** 心跳超时（4004；原来的 4001 留给"账号已停用"，见 p2-manager design.md 决策 5）。 */
  heartbeatTimeout: WS_CLOSE_CODES.heartbeatTimeout,
  /** 网关关闭。 */
  shutdown: 1001,
  /** 帧超过大小上限。 */
  tooLarge: CLOSE_TOO_LARGE,
} as const;

export interface GatewayOptions {
  config: ManagerConfig;
  /**
   * 证书和私钥的 PEM 文本。给出时不读 config.tls 里的文件（测试用）。
   */
  tlsPem?: { cert: string; key: string };
  /** 日志，默认写到 stderr。 */
  logger?: Logger;
  /**
   * 每个转发给中转端的请求发出后调用（test-kit 网关的 RPC 记录器用，p1c design.md 决策 14）。
   * 只交给调用方，不写日志；调用方抛错不影响转发。
   */
  onForwardRequest?: (r: ForwardedRequest) => void;
}

export interface Gateway {
  /** 实际监听的端口（config.listen.port 为 0 时由系统分配）。 */
  readonly port: number;
  /** 停止接受新连接，关闭所有现有连接（关闭码 1001），等服务器关闭后返回。 */
  close(): Promise<void>;
}

type Identity = { kind: 'agent'; agentId: string } | { kind: 'client'; name: string; agentId: string };

/** 握手鉴权：按路径查对应的那一张表，两张表互不相通。 */
function authenticate(config: ManagerConfig, path: string, header: string | undefined): Identity | undefined {
  const token = bearerToken(header);
  if (path === '/agent') {
    const i = findTokenIndex(token ?? '', config.agents.map((a) => a.tokenSha256));
    return token === undefined || i < 0 ? undefined : { kind: 'agent', agentId: config.agents[i]!.id };
  }
  const i = findTokenIndex(token ?? '', config.clients.map((c) => c.tokenSha256));
  if (token === undefined || i < 0) return undefined;
  const c = config.clients[i]!;
  return { kind: 'client', name: c.name, agentId: c.agentId };
}

/** 发送积压上限（design.md 决策 11）：两条最大的帧。 */
export const SEND_BUFFER_LIMIT_BYTES = 2 * MAX_FRAME_BYTES;

/** 中转端连接的发送积压达到这个值标为拥塞（p1b design.md 决策 8 第 2 条）。不进配置：调它要同时考虑流的额度。 */
export const AGENT_CONGESTED_BYTES = 4 * 1024 * 1024;
/** 拥塞的中转端连接积压降到这个值以下解除。 */
export const AGENT_UNCONGESTED_BYTES = 1024 * 1024;
/** 使用端连接的发送积压达到这个值，通知中转端暂停向它推送会话事件（决策 8 第 3 条）。 */
export const CLIENT_FLOW_PAUSE_BYTES = 8 * 1024 * 1024;
/** 暂停后积压降到这个值以下，通知中转端恢复。 */
export const CLIENT_FLOW_RESUME_BYTES = 6 * 1024 * 1024;
/** 拥塞或暂停期间查积压的间隔。 */
export const FLOW_POLL_MS = 25;
/**
 * 心跳超时到了的时候，最近这么多倍心跳超时以内发送积压减少过，就不断开（决策 8 第 4 条）。
 * 两端内核缓冲着几 MiB，对端读内核里的数据时管理端的积压会停一阵，所以不能只比上一次检查。
 */
export const STALLED_BACKLOG_TIMEOUT_FACTOR = 4;

function rejectUpgrade(socket: Duplex, status: 401 | 404 | 429): void {
  const text = status === 401 ? 'Unauthorized' : status === 404 ? 'Not Found' : 'Too Many Requests';
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function remoteAddress(req: IncomingMessage): string {
  return (req.socket as Socket).remoteAddress ?? 'unknown';
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

/**
 * onOverflow：积压超限、连接被 terminate 时调用一次（记日志）。
 * onSent：每发出一帧后调用，网关在这里看水位（p1b design.md 决策 8 第 2、3 条）。
 */
function peerOf(ws: WebSocket, onOverflow: () => void, onSent: () => void): Peer {
  return {
    send: (data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
      if (ws.bufferedAmount + bytes > SEND_BUFFER_LIMIT_BYTES) {
        // 对端不读数据：不再为它缓存，直接断开（close 的关闭帧也发不出去）
        onOverflow();
        ws.terminate();
        return;
      }
      // 字符串是文本消息；Uint8Array 是二进制消息（流帧）
      ws.send(data, { binary: typeof data !== 'string' });
      onSent();
    },
    close: (code, reason) => ws.close(code, reason),
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
  };
}

interface Inbound {
  /** 正在暂停读取（限速或中转端拥塞）。 */
  readonly paused: boolean;
  /** blocked() 可能已经变成假，接着处理队列。 */
  kick(): void;
  /** 连接关闭：丢掉队列，不再处理。 */
  stop(): void;
}

/**
 * 一条连接的接收队列（使用端和中转端共用，p1b design.md 决策 8 第 1、2 条）：
 * 收到的帧按序进队列，逐帧处理；blocked() 为真、或者限速的令牌不够时停下，暂停读取 socket，
 * 已读到的帧留在队列里。令牌够了（定时器）或 kick() 时按原顺序接着处理，队列空了再恢复读取。
 * 每处理一帧都重新看 blocked()，处理一帧可能让它变真（往拥塞的中转端发了数据）。
 */
function readQueue(
  ws: WebSocket,
  limiter: ConnectionLimiter,
  handle: (frame: { data: Uint8Array; binary: boolean }) => void,
  hooks: { blocked(): boolean; limited(kind: LimitKind): void; resumed(kind: LimitKind): void; seen(): void },
): Inbound {
  const queue: Array<{ data: Uint8Array; binary: boolean }> = [];
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let limitedKind: LimitKind | undefined;
  let wsPaused = false;
  const pause = (): void => {
    if (wsPaused) return;
    wsPaused = true;
    ws.pause();
  };
  const pump = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    while (!closed && queue.length > 0) {
      if (hooks.blocked()) {
        pause();
        return;
      }
      const next = queue[0]!;
      const now = Date.now();
      const kind = limiter.tryTake(next.data.byteLength, now);
      if (kind !== undefined) {
        if (limitedKind === undefined) {
          limitedKind = kind;
          hooks.limited(kind);
        }
        pause();
        timer = setTimeout(pump, Math.max(1, limiter.msUntil(next.data.byteLength, now)));
        return;
      }
      queue.shift();
      handle(next);
    }
    if (closed) return;
    if (limitedKind !== undefined) {
      hooks.resumed(limitedKind);
      limitedKind = undefined;
    }
    if (wsPaused) {
      wsPaused = false;
      hooks.seen();
      ws.resume();
    }
  };
  ws.on('message', (data: RawData, isBinary: boolean) => {
    if (closed) return;
    hooks.seen();
    // pause() 之后 ws 仍可能交出已经缓冲的消息，一样进队列
    queue.push({ data: toBytes(data), binary: isBinary });
    if (timer === undefined) pump();
  });
  return {
    get paused() {
      return wsPaused;
    },
    kick: () => {
      if (!closed && timer === undefined) pump();
    },
    stop: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      queue.length = 0;
    },
  };
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const { config } = options;
  const log = options.logger ?? createLogger();
  const tlsPem = options.tlsPem ?? { cert: readFileSync(config.tls.cert, 'utf8'), key: readFileSync(config.tls.key, 'utf8') };
  const router = new Router(log, options.onForwardRequest);
  const sockets = new Set<WebSocket>();
  /** 每个客户端名当前的连接数。 */
  const clientConns = new Map<string, number>();

  const server = https.createServer({ cert: tlsPem.cert, key: tlsPem.key, minVersion: 'TLSv1.2' }, (_req, res) => {
    res.writeHead(426, { 'content-length': '0', connection: 'close' });
    res.end();
  });
  // 握手阶段的 TLS 错误（含用不加密的 ws:// 连过来）只断开那条 socket
  server.on('tlsClientError', (_err, socket) => socket.destroy());

  // maxPayload 和解码上限相同（design.md 决策 7），超过的帧由 ws 以 1009 关闭连接
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    let path: string;
    try {
      path = new URL(req.url ?? '/', 'https://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 404);
      return;
    }
    if (path !== '/agent' && path !== '/client') {
      rejectUpgrade(socket, 404);
      return;
    }
    const identity = authenticate(config, path, req.headers.authorization);
    if (identity === undefined) {
      // 只记时间、来源地址和接入路径，不记收到的头
      log.warn('auth_failed', { remote: remoteAddress(req), path });
      rejectUpgrade(socket, 401);
      return;
    }
    if (identity.kind === 'client' && (clientConns.get(identity.name) ?? 0) >= config.limits.client.maxConnections) {
      log.warn('too_many_connections', { client: identity.name, path });
      rejectUpgrade(socket, 429);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // ws 8 在没有 verifyClient 时同步调用这个回调，所以上面的检查和这里的计数之间不会插进别的握手
      if (identity.kind === 'client') {
        const name = identity.name;
        clientConns.set(name, (clientConns.get(name) ?? 0) + 1);
        ws.once('close', () => {
          const n = (clientConns.get(name) ?? 1) - 1;
          if (n <= 0) clientConns.delete(name);
          else clientConns.set(name, n);
        });
      }
      sockets.add(ws);
      ws.once('close', () => sockets.delete(ws));
      if (identity.kind === 'agent') serveAgent(ws, identity.agentId);
      else serveClient(ws, identity.name, identity.agentId);
    });
  });

  /**
   * 心跳：每 intervalMs 发 ping；timeoutMs 内没收到任何数据或 pong 就关闭。
   * paused() 为真（暂停读取）时不判超时。每次检查时发送积压比上次少了，记下时间；超时到了的时候，
   * 最近 STALLED_BACKLOG_TIMEOUT_FACTOR 倍 timeoutMs 以内积压减少过就不关闭（p1b 决策 8 第 4 条）。
   */
  function heartbeat(ws: WebSocket, paused: () => boolean): { seen(): void; stop(): void } {
    let last = Date.now();
    let lastBuffered = ws.bufferedAmount;
    let lastDrained = Number.NEGATIVE_INFINITY;
    const timer = setInterval(() => {
      const now = Date.now();
      const buffered = ws.bufferedAmount;
      if (buffered < lastBuffered) lastDrained = now;
      lastBuffered = buffered;
      const timeoutMs = config.heartbeat.timeoutMs;
      if (paused()) {
        last = now;
      } else if (now - last > timeoutMs && now - lastDrained > STALLED_BACKLOG_TIMEOUT_FACTOR * timeoutMs) {
        ws.close(CLOSE_CODES.heartbeatTimeout, 'heartbeat timeout');
        ws.terminate();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, config.heartbeat.intervalMs);
    timer.unref();
    ws.on('pong', () => (last = Date.now()));
    ws.on('ping', () => (last = Date.now()));
    return { seen: () => (last = Date.now()), stop: () => clearInterval(timer) };
  }

  function onWsError(ws: WebSocket, pathName: string): void {
    ws.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') log.warn('connection_closed_oversize', { path: pathName });
      // 其他错误之后 ws 会关闭连接，由 close 事件收尾
    });
  }

  /** 每台中转端当前连接的拥塞状态（决策 8 第 2 条）。 */
  const agentFlows = new Map<string, { congested: boolean }>();
  /** 每台中转端绑定的使用端连接。 */
  const boundClients = new Map<string, Set<ClientCtl>>();

  interface ClientCtl {
    readonly conn: ClientConn;
    readonly inbound: Inbound;
    /** 已向中转端发了 client_flow paused: true、还没发 false。 */
    flowPaused: boolean;
  }

  /** 中转端的拥塞解除、上线或离线后，让绑定它的使用端连接接着处理队列里的帧。 */
  function kickClients(agentId: string): void {
    for (const c of boundClients.get(agentId) ?? []) c.inbound.kick();
  }

  function serveClient(ws: WebSocket, name: string, agentId: string): void {
    const limiter = new ConnectionLimiter(config.limits.client, Date.now());
    let ctl: ClientCtl | undefined;
    let poll: NodeJS.Timeout | undefined;
    let closed = false;
    const conn: ClientConn = router.attachClient(
      name,
      agentId,
      peerOf(
        ws,
        () => log.warn('send_buffer_full', { path: '/client', cid: conn.cid }),
        // 决策 8 第 3 条：发帧后积压达到高水位，通知中转端暂停推送会话事件
        () => {
          if (ctl !== undefined && !ctl.flowPaused && ws.bufferedAmount >= CLIENT_FLOW_PAUSE_BYTES) flowPause(ctl);
        },
      ),
    );
    const flowPause = (c: ClientCtl): void => {
      c.flowPaused = true;
      // 中转端不在线时没发出去，不记（决策 8 第 3 条）
      if (router.sendClientFlow(conn, true)) log.info('client_flow', { cid: conn.cid, paused: true });
      poll = setInterval(() => {
        if (closed || ws.bufferedAmount >= CLIENT_FLOW_RESUME_BYTES) return;
        clearInterval(poll);
        poll = undefined;
        c.flowPaused = false;
        if (router.sendClientFlow(conn, false)) log.info('client_flow', { cid: conn.cid, paused: false });
      }, FLOW_POLL_MS);
      poll.unref();
    };
    let hb: { seen(): void; stop(): void } | undefined;
    const inbound = readQueue(ws, limiter, (frame) => router.handleClientMessage(conn, frame), {
      // 决策 8 第 2 条：绑定的中转端拥塞期间不处理，帧留在队列里
      blocked: () => agentFlows.get(agentId)?.congested === true,
      limited: (kind) => log.warn('rate_limited', { cid: conn.cid, path: '/client', kind }),
      resumed: (kind) => log.info('client_resumed', { cid: conn.cid, path: '/client', kind }),
      seen: () => hb?.seen(),
    });
    ctl = { conn, inbound, flowPaused: false };
    let set = boundClients.get(agentId);
    if (set === undefined) boundClients.set(agentId, (set = new Set()));
    set.add(ctl);
    hb = heartbeat(ws, () => inbound.paused);
    onWsError(ws, '/client');
    ws.once('close', () => {
      closed = true;
      if (poll !== undefined) clearInterval(poll);
      inbound.stop();
      hb?.stop();
      const s = boundClients.get(agentId);
      s?.delete(ctl!);
      if (s?.size === 0) boundClients.delete(agentId);
      router.detachClient(conn);
    });
  }

  function serveAgent(ws: WebSocket, agentId: string): void {
    const limiter = new ConnectionLimiter(config.limits.agent, Date.now());
    const flow = { congested: false };
    let poll: NodeJS.Timeout | undefined;
    const uncongest = (): void => {
      if (poll !== undefined) clearInterval(poll);
      poll = undefined;
      flow.congested = false;
      log.info('agent_uncongested', { agentId });
      kickClients(agentId);
    };
    const conn: AgentConn = router.attachAgent(
      agentId,
      peerOf(
        ws,
        () => log.warn('send_buffer_full', { path: '/agent', agentId }),
        // 决策 8 第 2 条：发帧后积压达到高水位，标为拥塞，轮询到低水位以下解除
        () => {
          if (flow.congested || ws.bufferedAmount < AGENT_CONGESTED_BYTES) return;
          flow.congested = true;
          log.info('agent_congested', { agentId });
          poll = setInterval(() => {
            if (ws.bufferedAmount < AGENT_UNCONGESTED_BYTES) uncongest();
          }, FLOW_POLL_MS);
          poll.unref();
        },
      ),
    );
    // 替换旧连接时旧连接的拥塞状态作废
    agentFlows.set(agentId, flow);
    for (const c of boundClients.get(agentId) ?? []) {
      // 中转端（重新）上线时不知道哪些使用端连接还积压着，补发 paused: true（补充细节）
      if (c.flowPaused && router.sendClientFlow(c.conn, true)) log.info('client_flow', { cid: c.conn.cid, paused: true });
    }
    kickClients(agentId);
    let hb: { seen(): void; stop(): void } | undefined;
    const inbound = readQueue(ws, limiter, (frame) => router.handleAgentMessage(conn, frame), {
      blocked: () => false,
      limited: (kind) => log.info('agent_paused', { agentId, kind }),
      resumed: (kind) => log.info('agent_resumed', { agentId, kind }),
      seen: () => hb?.seen(),
    });
    hb = heartbeat(ws, () => inbound.paused);
    onWsError(ws, '/agent');
    ws.once('close', () => {
      if (poll !== undefined) clearInterval(poll);
      inbound.stop();
      hb?.stop();
      router.detachAgent(conn);
      if (agentFlows.get(agentId) === flow) {
        agentFlows.delete(agentId);
        // 离线后使用端的请求由路由回 AGENT_OFFLINE，不再等拥塞解除
        kickClients(agentId);
      }
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen.port, config.listen.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  log.info('gateway_listening', { port });

  return {
    port,
    async close() {
      for (const ws of sockets) ws.close(CLOSE_CODES.shutdown, 'shutdown');
      // 不等对端回关闭帧：给一点时间发出关闭帧后直接断开
      await new Promise((r) => setTimeout(r, 20));
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
