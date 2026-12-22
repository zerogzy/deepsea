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
// - 每条连接的接收限速见 config.limits 和 design.md 决策 11：使用端超限用 1008 关闭，中转端超限暂停读取。
// - 心跳：每 heartbeat.intervalMs 发 ping，heartbeat.timeoutMs 内没收到任何数据或 pong 就关闭连接；
//   中转端因限速暂停读取期间不判超时。
// - 处理帧时的未预料异常：带合法 id 的请求回 INTERNAL（message 固定，不带异常内容），连接保持。
import { readFileSync } from 'node:fs';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { MAX_FRAME_BYTES } from '@moor/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { ManagerConfig } from './config.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { ConnectionLimiter } from './rate-limit.ts';
import { CLOSE_REPLACED, CLOSE_TOO_LARGE, Router } from './router.ts';
import type { AgentConn, ClientConn, Peer } from './router.ts';
import { bearerToken, findTokenIndex } from './tokens.ts';

/** 网关使用的 WebSocket 关闭码。 */
export const CLOSE_CODES = {
  /** 同一台中转端的新连接接入，旧连接被替换。 */
  replaced: CLOSE_REPLACED,
  /** 接收限速：使用端超限。 */
  rateLimited: 1008,
  /** 心跳超时。 */
  heartbeatTimeout: 4001,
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

/** 使用端超限被关闭后，等它回关闭帧的时间；超过就直接断开。 */
const CLIENT_CLOSE_GRACE_MS = 1000;

/** 发送积压上限（design.md 决策 11）：两条最大的帧。 */
export const SEND_BUFFER_LIMIT_BYTES = 2 * MAX_FRAME_BYTES;

function rejectUpgrade(socket: Duplex, status: 401 | 404 | 429): void {
  const text = status === 401 ? 'Unauthorized' : status === 404 ? 'Not Found' : 'Too Many Requests';
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function remoteAddress(req: IncomingMessage): string {
  return (req.socket as Socket).remoteAddress ?? 'unknown';
}

function byteLengthOf(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.byteLength, 0);
  return data.byteLength;
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

/** onOverflow：积压超限、连接被 terminate 时调用一次（记日志）。 */
function peerOf(ws: WebSocket, onOverflow: () => void): Peer {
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
    },
    close: (code, reason) => ws.close(code, reason),
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
  };
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const { config } = options;
  const log = options.logger ?? createLogger();
  const tlsPem = options.tlsPem ?? { cert: readFileSync(config.tls.cert, 'utf8'), key: readFileSync(config.tls.key, 'utf8') };
  const router = new Router(log);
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

  /** 心跳：每 intervalMs 发 ping；timeoutMs 内没收到任何数据或 pong 就关闭。paused() 为真时不判超时。 */
  function heartbeat(ws: WebSocket, paused: () => boolean): { seen(): void; stop(): void } {
    let last = Date.now();
    const timer = setInterval(() => {
      if (paused()) {
        last = Date.now();
      } else if (Date.now() - last > config.heartbeat.timeoutMs) {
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

  function serveClient(ws: WebSocket, name: string, agentId: string): void {
    const limiter = new ConnectionLimiter(config.limits.client, Date.now());
    let cid: string | undefined;
    const conn: ClientConn = router.attachClient(
      name,
      agentId,
      peerOf(ws, () => log.warn('send_buffer_full', { path: '/client', cid })),
    );
    cid = conn.cid;
    const hb = heartbeat(ws, () => false);
    let limited = false;
    onWsError(ws, '/client');
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (limited) return;
      hb.seen();
      const kind = limiter.tryTake(byteLengthOf(data), Date.now());
      if (kind !== undefined) {
        // 超限的这一帧不处理，关闭连接；日志不记帧内容
        limited = true;
        log.warn('rate_limited', { cid: conn.cid, path: '/client', kind });
        ws.close(CLOSE_CODES.rateLimited, 'rate limited');
        // 不再读它：ws 在等对端回关闭帧期间照常读和解析，不配合的对端最多还能被读 30 秒。
        // 停止读取后对端回的关闭帧也读不到，所以总是 1 秒后直接断开（对端照样收到 1008）
        ws.pause();
        setTimeout(() => ws.terminate(), CLIENT_CLOSE_GRACE_MS).unref();
        return;
      }
      router.handleClientMessage(conn, { data: toBytes(data), binary: isBinary });
    });
    ws.once('close', () => {
      hb.stop();
      router.detachClient(conn);
    });
  }

  function serveAgent(ws: WebSocket, agentId: string): void {
    const limiter = new ConnectionLimiter(config.limits.agent, Date.now());
    const conn: AgentConn = router.attachAgent(agentId, peerOf(ws, () => log.warn('send_buffer_full', { path: '/agent', agentId })));
    // 超限后到达的帧按序排队，暂停读取 socket，令牌够了再按序处理
    const queue: Array<{ data: Uint8Array; binary: boolean }> = [];
    let timer: NodeJS.Timeout | undefined;
    let closed = false;
    let pausedKind: 'frames' | 'bytes' | undefined;
    const hb = heartbeat(ws, () => pausedKind !== undefined);
    onWsError(ws, '/agent');

    const drain = (): void => {
      timer = undefined;
      while (!closed && queue.length > 0) {
        const next = queue[0]!;
        const kind = limiter.tryTake(next.data.byteLength, Date.now());
        if (kind !== undefined) {
          pausedKind ??= kind;
          timer = setTimeout(drain, Math.max(1, limiter.msUntil(next.data.byteLength, Date.now())));
          return;
        }
        queue.shift();
        router.handleAgentMessage(conn, next);
      }
      if (!closed && pausedKind !== undefined) {
        log.info('agent_resumed', { agentId, kind: pausedKind });
        pausedKind = undefined;
        hb.seen();
        ws.resume();
      }
    };

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (closed) return;
      hb.seen();
      const frame = { data: toBytes(data), binary: isBinary };
      if (queue.length === 0) {
        const kind = limiter.tryTake(frame.data.byteLength, Date.now());
        if (kind === undefined) {
          router.handleAgentMessage(conn, frame);
          return;
        }
        pausedKind = kind;
        log.info('agent_paused', { agentId, kind });
      }
      // pause() 之后 ws 仍可能交出已经缓冲的消息，一样进队列
      queue.push(frame);
      ws.pause();
      if (timer === undefined) timer = setTimeout(drain, Math.max(1, limiter.msUntil(queue[0]!.data.byteLength, Date.now())));
    });
    ws.once('close', () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      queue.length = 0;
      hb.stop();
      router.detachAgent(conn);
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
