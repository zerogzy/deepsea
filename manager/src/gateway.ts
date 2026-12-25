// 管理端网关（规格 gateway-routing，design.md 决策 6、7、11、13；p2-manager design.md 决策 5）。
//
// 两个接入路径：
//   /agent   中转端接入。握手带 `Authorization: Bearer <凭据>`，Directory.authenticateAgent 认出是哪台中转端才升级。
//   /client  使用端接入。握手带 `Authorization: Bearer <凭据>`，Directory.authenticateClient 给出身份和绑定的中转端。
// Directory 有两种（directory.ts）：配置文件模式查配置里的 token 哈希（默认，身份 `cfg:<客户端名>`）；
// 数据库模式查 VM 的接入凭据和连接票据（accounts/directory.ts，身份 `sub:<子账号 ID>`，app.ts 用）。
// 入口：不传 entries 时一个 HTTPS 服务器，两个路径都接受，普通 HTTP 请求回 426；传 entries 时每个入口一个服务器，
// 只接受自己的路径，普通 HTTP 请求交给入口的 onRequest（没有时 404）。
// 握手的检查顺序：路径（404）→ 有没有 Bearer（401）→ authenticate*（401 或 409；票据在这一步就用掉了）→
// 这个身份的连接数（429）→ 升级。不提供不加密的服务。
// 鉴权失败的日志只记来源地址、路径、状态码和失败的类别，不记收到的头。
//
// 分配关系（决策 5）：使用端发来、要转给中转端的每一帧（请求和流帧）先经 Directory.ownsNow 查这个身份此刻是否仍拥有
// 这台中转端，为假时不转发，以 4002 关闭。disconnectIdentity、disconnectAgentClients 立即把连接从路由表和计数里去掉
// （已转出去的请求，响应回来时直接丢弃），再以给定关闭码关闭；disconnectAgent 以 4002 关闭中转端连接。
// 使用端发来 agent. 开头的方法，解码时就回 UNKNOWN_METHOD（protocol 的 codec），不转发。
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
// - 每个使用端身份同时保持的连接数不超过 limits.client.maxConnections，达到上限后新连接的握手回 429。
// - 发送积压：发帧前积压（ws 的 bufferedAmount）加这一帧超过 SEND_BUFFER_LIMIT_BYTES 就不发，terminate 这条连接
//   （对端不读数据，关闭握手完不成）。中转端连接因此断开时按掉线处理。
// - 接收限速见 config.limits 和 p0 design.md 决策 11：中转端按每条连接；使用端按身份共用一个令牌桶（引用计数，
//   最后一条连接断开时删掉），各条连接各自暂停、各自恢复读取。setClientLimits 换上新上限，已有的积累量截到新上限。
//   超限时使用端和中转端一样处理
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
import { clientAddress, createFrontServer } from './frp/proxy-protocol.ts';
import type { FrontMode, FrontServer } from './frp/proxy-protocol.ts';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { MAX_FRAME_BYTES, WS_CLOSE_CODES } from '@deepsea/protocol';
import type { CloseCode } from '@deepsea/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { ClientLimits, ManagerConfig } from './config.ts';
import { ConfigDirectory } from './directory.ts';
import type { Directory } from './directory.ts';
import { createLogger } from './log.ts';
import type { Logger } from './log.ts';
import { ConnectionLimiter } from './rate-limit.ts';
import type { LimitKind } from './rate-limit.ts';
import { CLOSE_REPLACED, CLOSE_TOO_LARGE, Router } from './router.ts';
import type { AgentConn, AgentRequestResult, ClientConn, ForwardedRequest, MgrMethod, MgrParamsOf, Peer, RouterObserver } from './router.ts';
import type { Clock } from './clock.ts';
import { bearerToken } from './tokens.ts';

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

/**
 * 网关用到的配置。配置文件模式直接传 ManagerConfig；数据库模式（app.ts）不传 listen、tls、agents、clients，
 * 改传 entries 和 directory。
 */
export type GatewayConfig = Pick<ManagerConfig, 'limits' | 'heartbeat'> & Partial<Pick<ManagerConfig, 'listen' | 'tls' | 'agents' | 'clients'>>;

/** 一个 HTTPS 入口（p2-manager design.md 决策 2、5）。 */
export interface GatewayEntry {
  /** 日志里的名字，如 agentEntry、clientEntry。 */
  name: string;
  host: string;
  /** 0 由系统分配。 */
  port: number;
  tls: { cert: string; key: string };
  /** 这个入口上接受升级的路径；其他路径的升级回 404。 */
  paths: ReadonlyArray<'/agent' | '/client'>;
  /**
   * TCP 连接一来、TLS 握手之前调（p3b-vm-access 决策 6 的来源限制）。返回 false 时直接 destroy 这条连接。不给时都接受。
   */
  acceptSocket?: (socket: import('node:net').Socket) => boolean;
  /**
   * 前置层（p3b-vm-access 决策 7）：给了就由 frp/proxy-protocol.ts 的前置层监听，处理完的连接交给 HTTPS 服务器；
   * 模式能用 Gateway.setEntryMode 立即换。不给时 HTTPS 服务器自己监听（中转端入口）。
   */
  front?: { mode: FrontMode };
  /** 普通 HTTP 请求（不是升级）。不给时一律回 404。 */
  onRequest?: (req: IncomingMessage, res: ServerResponse) => void;
}

/** 中转端连接的状态变化（VM 的在线状态和 last_seen_at，决策 8）。回调抛出的异常由网关接住，记 internal_error。 */
export interface AgentEvents {
  /** 中转端握手成功、已登记上线（替换旧连接时也调）。 */
  connected?(agentId: string): void;
  /** 当前的中转端连接断开（被替换的旧连接断开时不调）。 */
  disconnected?(agentId: string): void;
  /** 收到中转端的一帧（含 pong）。 */
  seen?(agentId: string): void;
}

export interface ListenAddress {
  host: string;
  port: number;
}

export interface GatewayOptions {
  config: GatewayConfig;
  /** 查身份，默认 new ConfigDirectory(config)（要求 config 有 agents、clients）。 */
  directory?: Directory;
  /** 入口。不给时照旧按 config.listen 起一个服务器，/agent、/client 两个路径都接受（要求 config 有 listen、tls）。 */
  entries?: GatewayEntry[];
  /** 审计的接入点，交给路由。 */
  observer?: RouterObserver;
  agentEvents?: AgentEvents;
  /** 管理端请求中转端的超时计时（交给路由），默认 systemClock。 */
  clock?: Clock;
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
  /** 实际监听的端口（config.listen.port 为 0 时由系统分配）；给了 entries 时是第一个入口的端口。 */
  readonly port: number;
  /** 各入口实际监听的地址，顺序同 entries；没给 entries 时只有一个。 */
  readonly addresses: ListenAddress[];
  /** 断开一个身份的所有使用端连接，返回断开了几条。 */
  disconnectIdentity(identity: string, code: CloseCode): number;
  /** 断开连着某台中转端的所有使用端连接，返回断开了几条。 */
  disconnectAgentClients(agentId: string, code: CloseCode): number;
  /** 断开这台中转端的连接（关闭码 4002），返回它原来是否在线。 */
  disconnectAgent(agentId: string): boolean;
  /** 使用端的限速和连接数上限改了（设置立即生效）：已有的令牌桶截到新上限。 */
  setClientLimits(limits: ClientLimits): void;
  isAgentOnline(agentId: string): boolean;
  /**
   * 换一个有前置层的入口的模式（p3b-vm-access 决策 7）：断开这个入口上的全部连接，按新模式重新监听，返回新的地址；
   * addresses 里这一项跟着更新。入口没有前置层时抛错。
   */
  setEntryMode(name: string, mode: FrontMode): Promise<ListenAddress>;
  /** 换一个入口的证书（p3b-vm-access 决策 7：公网入口的地址并进使用端入口证书的 SAN），之后的握手用新证书，不用重启。 */
  setEntryTls(name: string, tls: { cert: string; key: string }): void;
  /** 管理端以 cid mgr 向中转端发请求（决策 9），见 Router.requestAgent。 */
  requestAgent<M extends MgrMethod>(agentId: string, method: M, params: MgrParamsOf<M>, opts: { timeoutMs: number }): Promise<AgentRequestResult<M>>;
  /** 以 cid mgr 给中转端发 client_flow（审计订阅的背压，决策 10），见 Router.sendMgrFlow。 */
  sendMgrFlow(agentId: string, paused: boolean): boolean;
  /** 停止接受新连接，关闭所有现有连接（关闭码 1001），等服务器关闭后返回。 */
  close(): Promise<void>;
}

/** 通过鉴权的握手：中转端，或使用端的身份和绑定的中转端。 */
type Identity = { kind: 'agent'; agentId: string } | { kind: 'client'; identity: string; label: string; agentId: string };

type HandshakeResult = { ok: true; who: Identity } | { ok: false; status: 401 | 409; reason: string };

/**
 * 握手鉴权（p2-manager design.md 决策 5）：有没有 Bearer → 按路径查 Directory 的对应那一半，两半互不相通。
 * 使用端这一步就用掉了票据。
 */
function authenticate(directory: Directory, path: '/agent' | '/client', header: string | undefined): HandshakeResult {
  const token = bearerToken(header);
  if (token === undefined) return { ok: false, status: 401, reason: 'no_bearer' };
  if (path === '/agent') {
    const a = directory.authenticateAgent(token);
    return a === null ? { ok: false, status: 401, reason: 'bad_token' } : { ok: true, who: { kind: 'agent', agentId: a.agentId } };
  }
  const c = directory.authenticateClient(token);
  if (!c.ok) return c;
  return { ok: true, who: { kind: 'client', identity: c.identity, label: c.label, agentId: c.agentId } };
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

const STATUS_TEXT = { 401: 'Unauthorized', 404: 'Not Found', 409: 'Conflict', 429: 'Too Many Requests', 500: 'Internal Server Error' } as const;

function rejectUpgrade(socket: Duplex, status: keyof typeof STATUS_TEXT): void {
  const text = STATUS_TEXT[status];
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function remoteAddress(req: IncomingMessage): string {
  return clientAddress(req.socket as Socket) ?? 'unknown';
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
  let directory: Directory;
  if (options.directory !== undefined) directory = options.directory;
  else if (config.agents !== undefined && config.clients !== undefined) directory = new ConfigDirectory({ agents: config.agents, clients: config.clients });
  else throw new Error('directory or config.agents and config.clients are required');
  // 不传 entries 时照旧：一个服务器，/agent、/client 两个路径都接受，普通 HTTP 请求回 426
  let entries: GatewayEntry[];
  if (options.entries !== undefined) entries = options.entries;
  else if (config.listen !== undefined && config.tls !== undefined) {
    const tlsPem = options.tlsPem ?? { cert: readFileSync(config.tls.cert, 'utf8'), key: readFileSync(config.tls.key, 'utf8') };
    entries = [
      {
        name: 'gateway',
        host: config.listen.host,
        port: config.listen.port,
        tls: tlsPem,
        paths: ['/agent', '/client'],
        onRequest: (_req, res) => {
          res.writeHead(426, { 'content-length': '0', connection: 'close' });
          res.end();
        },
      },
    ];
  } else throw new Error('entries or config.listen and config.tls are required');

  const router = new Router(log, options.onForwardRequest, {
    ownsNow: (identity, agentId) => directory.ownsNow(identity, agentId),
    ...(options.observer !== undefined ? { observer: options.observer } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
  });
  const sockets = new Set<WebSocket>();
  /** 使用端的限速和连接数上限：setClientLimits 换掉（设置立即生效）。 */
  let clientLimits: ClientLimits = config.limits.client;
  /** 每个身份当前的连接数（决策 5：连接数按身份计）。 */
  const identityConns = new Map<string, number>();
  /**
   * 每个身份共用的令牌桶，引用计数（决策 5）。最后一条连接断开后不立即删，记下补满的时刻 fullAt，
   * 到点前再连上就沿用这个桶，免得断开重连拿到一份新的额度；到点后在下一次有使用端连上时顺手删掉（第 1 轮审查 A4）。
   */
  const identityLimiters = new Map<string, { limiter: ConnectionLimiter; refs: number; fullAt: number }>();

  const agentEvent = (what: keyof AgentEvents, agentId: string): void => {
    try {
      options.agentEvents?.[what]?.(agentId);
    } catch (err) {
      log.error('internal_error', { path: '/agent', agentId, what, errorName: err instanceof Error ? err.name : typeof err });
    }
  };

  // maxPayload 和解码上限相同（design.md 决策 7），超过的帧由 ws 以 1009 关闭连接
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });

  function onUpgrade(entry: GatewayEntry, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    let path: string;
    try {
      path = new URL(req.url ?? '/', 'https://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 404);
      return;
    }
    const p = entry.paths.find((x) => x === path);
    if (p === undefined) {
      rejectUpgrade(socket, 404);
      return;
    }
    let auth: HandshakeResult;
    try {
      auth = authenticate(directory, p, req.headers.authorization);
    } catch (err) {
      log.error('internal_error', { path: p, errorName: err instanceof Error ? err.name : typeof err });
      rejectUpgrade(socket, 500);
      return;
    }
    if (!auth.ok) {
      // 只记时间、来源地址、接入路径、状态码和失败的类别，不记收到的头
      log.warn('auth_failed', { remote: remoteAddress(req), path: p, status: auth.status, reason: auth.reason });
      rejectUpgrade(socket, auth.status);
      return;
    }
    const who = auth.who;
    if (who.kind === 'client' && (identityConns.get(who.identity) ?? 0) >= clientLimits.maxConnections) {
      // 票据在上一步已经用掉了：这张票据不能再用（规格"被 429 拒绝的票据"）
      log.warn('too_many_connections', { client: who.label, identity: who.identity, path: p });
      rejectUpgrade(socket, 429);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // ws 8 在没有 verifyClient 时同步调用这个回调，所以上面的检查和这里的计数之间不会插进别的握手
      sockets.add(ws);
      ws.once('close', () => sockets.delete(ws));
      if (who.kind === 'agent') serveAgent(ws, who.agentId);
      else serveClient(ws, who);
    });
  }

  const servers = entries.map((entry) => {
    const server = https.createServer({ cert: entry.tls.cert, key: entry.tls.key, minVersion: 'TLSv1.2' }, (req, res) => {
      if (entry.onRequest !== undefined) entry.onRequest(req, res);
      else {
        res.writeHead(404, { 'content-length': '0', connection: 'close' });
        res.end();
      }
    });
    // 来源限制（p3b-vm-access 决策 6）：排在 TLS 包装之前，不合格的连接不进入握手
    const accept = entry.acceptSocket;
    if (accept !== undefined) {
      server.prependListener('connection', (socket: import('node:net').Socket) => {
        let ok = false;
        try {
          ok = accept(socket);
        } catch (err) {
          log.error('internal_error', { where: 'acceptSocket', entry: entry.name, errorName: err instanceof Error ? err.name : typeof err });
        }
        if (!ok) socket.destroy();
      });
    }
    // 握手阶段的 TLS 错误（含用不加密的 ws:// 连过来）只断开那条 socket
    server.on('tlsClientError', (_err, socket) => socket.destroy());
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => onUpgrade(entry, req, socket, head));
    return server;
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
    /** 以给定关闭码断开（决策 5）：立即从路由表和计数里去掉，再发关闭帧。 */
    kill(code: CloseCode, reason: string): void;
  }
  /** 所有使用端连接（按身份断开时遍历）。 */
  const allClients = new Set<ClientCtl>();

  const CLOSE_REASONS: Partial<Record<CloseCode, string>> = {
    [WS_CLOSE_CODES.accountDisabled]: 'disabled',
    [WS_CLOSE_CODES.vmReclaimed]: 'reclaimed',
    [WS_CLOSE_CODES.loginInvalid]: 'login invalid',
  };
  /** 每台中转端当前的连接（disconnectAgent 用）。 */
  const agentSockets = new Map<string, WebSocket>();

  /** 中转端的拥塞解除、上线或离线后，让绑定它的使用端连接接着处理队列里的帧。 */
  function kickClients(agentId: string): void {
    for (const c of boundClients.get(agentId) ?? []) c.inbound.kick();
  }

  function serveClient(ws: WebSocket, who: Extract<Identity, { kind: 'client' }>): void {
    const { identity, agentId } = who;
    // 同一身份的连接共用令牌桶（决策 5），各自暂停、各自恢复读取
    const now = Date.now();
    for (const [k, s] of identityLimiters) if (s.refs === 0 && now >= s.fullAt) identityLimiters.delete(k);
    let shared = identityLimiters.get(identity);
    if (shared === undefined) identityLimiters.set(identity, (shared = { limiter: new ConnectionLimiter(clientLimits, now), refs: 0, fullAt: 0 }));
    shared.refs++;
    identityConns.set(identity, (identityConns.get(identity) ?? 0) + 1);
    const limiter = shared.limiter;
    /** 计数和令牌桶的引用只还一次：kill 时立即还（断开后马上能再连），否则等 close。 */
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const n = (identityConns.get(identity) ?? 1) - 1;
      if (n <= 0) identityConns.delete(identity);
      else identityConns.set(identity, n);
      const s = identityLimiters.get(identity);
      if (s !== undefined && --s.refs <= 0) {
        s.refs = 0;
        const t = Date.now();
        s.fullAt = t + s.limiter.msUntilFull(t);
      }
    };
    let ctl: ClientCtl | undefined;
    let poll: NodeJS.Timeout | undefined;
    let closed = false;
    const conn: ClientConn = router.attachClient(
      who.label,
      agentId,
      peerOf(
        ws,
        () => log.warn('send_buffer_full', { path: '/client', cid: conn.cid }),
        // 决策 8 第 3 条：发帧后积压达到高水位，通知中转端暂停推送会话事件
        () => {
          if (ctl !== undefined && !ctl.flowPaused && ws.bufferedAmount >= CLIENT_FLOW_PAUSE_BYTES) flowPause(ctl);
        },
      ),
      identity,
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
    /** 不再处理这条连接：停队列和计时器，从各张表里去掉。close 和 kill 都调，只做一次。 */
    const teardown = (): void => {
      if (closed) return;
      closed = true;
      if (poll !== undefined) clearInterval(poll);
      inbound.stop();
      hb?.stop();
      const s = boundClients.get(agentId);
      s?.delete(ctl!);
      if (s?.size === 0) boundClients.delete(agentId);
      allClients.delete(ctl!);
      // 已转出去的请求，响应回来时找不到连接，直接丢弃（决策 5）
      router.detachClient(conn);
      release();
    };
    ctl = {
      conn,
      inbound,
      flowPaused: false,
      kill: (code, reason) => {
        teardown();
        ws.close(code, reason);
      },
    };
    let set = boundClients.get(agentId);
    if (set === undefined) boundClients.set(agentId, (set = new Set()));
    set.add(ctl);
    allClients.add(ctl);
    hb = heartbeat(ws, () => inbound.paused);
    onWsError(ws, '/client');
    ws.once('close', teardown);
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
    agentSockets.set(agentId, ws);
    agentEvent('connected', agentId);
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
      seen: () => {
        hb?.seen();
        if (agentFlows.get(agentId) === flow) agentEvent('seen', agentId);
      },
    });
    hb = heartbeat(ws, () => inbound.paused);
    ws.on('pong', () => {
      if (agentFlows.get(agentId) === flow) agentEvent('seen', agentId);
    });
    onWsError(ws, '/agent');
    ws.once('close', () => {
      if (poll !== undefined) clearInterval(poll);
      inbound.stop();
      hb?.stop();
      router.detachAgent(conn);
      if (agentFlows.get(agentId) === flow) {
        agentFlows.delete(agentId);
        agentSockets.delete(agentId);
        // 离线后使用端的请求由路由回 AGENT_OFFLINE，不再等拥塞解除
        kickClients(agentId);
        agentEvent('disconnected', agentId);
      }
    });
  }

  // 有前置层的入口由前置层监听，处理完的连接交给 HTTPS 服务器（p3b-vm-access 决策 7）
  const fronts: Array<FrontServer | undefined> = entries.map((entry, i) =>
    entry.front === undefined
      ? undefined
      : createFrontServer({ mode: entry.front.mode, name: entry.name, logger: log, onConnection: (socket) => servers[i]!.emit('connection', socket) }),
  );
  const addresses: ListenAddress[] = [];
  try {
    for (const [i, server] of servers.entries()) {
      const entry = entries[i]!;
      const front = fronts[i];
      if (front !== undefined) {
        addresses.push(await front.listen(entry.host, entry.port));
        continue;
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(entry.port, entry.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const a = server.address() as AddressInfo;
      addresses.push({ host: a.address, port: a.port });
    }
  } catch (err) {
    await Promise.all(fronts.map((f) => f?.close()));
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => (s.listening ? s.close(() => resolve()) : resolve()))));
    throw err;
  }
  const port = addresses[0]!.port;
  log.info('gateway_listening', options.entries === undefined ? { port } : { entries: entries.map((e, i) => ({ name: e.name, ...addresses[i] })) });

  const killAll = (pick: (c: ClientCtl) => boolean, code: CloseCode): number => {
    const hit = [...allClients].filter(pick);
    for (const c of hit) c.kill(code, CLOSE_REASONS[code] ?? 'closed');
    return hit.length;
  };

  return {
    port,
    addresses,
    disconnectIdentity: (identity, code) => {
      const n = killAll((c) => c.conn.identity === identity, code);
      if (n > 0) log.info('clients_disconnected', { identity, code, count: n });
      return n;
    },
    disconnectAgentClients: (agentId, code) => {
      const n = killAll((c) => c.conn.agentId === agentId, code);
      if (n > 0) log.info('clients_disconnected', { vm: agentId, code, count: n });
      return n;
    },
    disconnectAgent: (agentId) => {
      const ws = agentSockets.get(agentId);
      if (ws === undefined) return false;
      ws.close(WS_CLOSE_CODES.vmReclaimed, 'reclaimed');
      return true;
    },
    setClientLimits: (limits) => {
      clientLimits = limits;
      const now = Date.now();
      // 已有的积累量截到新上限；连接数上限只管之后的握手，已有的连接不断开
      for (const s of identityLimiters.values()) s.limiter.reconfigure(limits, now);
      for (const c of allClients) c.inbound.kick();
    },
    isAgentOnline: (agentId) => router.isAgentOnline(agentId),
    setEntryTls: (name, tls) => {
      const i = entries.findIndex((e) => e.name === name);
      if (i < 0) throw new Error(`no entry ${name}`);
      servers[i]!.setSecureContext({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' });
      log.info('entry_cert_replaced', { entry: name });
    },
    setEntryMode: async (name, mode) => {
      const i = entries.findIndex((e) => e.name === name);
      const front = i < 0 ? undefined : fronts[i];
      if (front === undefined) throw new Error(`entry ${name} has no front server`);
      const entry = entries[i]!;
      // 已经交给 HTTPS 服务器的连接也由前置层一起断开
      const a = await front.setMode(mode, entry.host, entry.port);
      addresses[i] = a;
      log.info('entry_mode_changed', { entry: name, mode, ...a });
      return a;
    },
    requestAgent: (agentId, method, params, opts) => router.requestAgent(agentId, method, params, opts),
    sendMgrFlow: (agentId, paused) => router.sendMgrFlow(agentId, paused),
    async close() {
      for (const ws of sockets) ws.close(CLOSE_CODES.shutdown, 'shutdown');
      // 不等对端回关闭帧：给一点时间发出关闭帧后直接断开
      await new Promise((r) => setTimeout(r, 20));
      for (const ws of sockets) ws.terminate();
      wss.close();
      await Promise.all(fronts.map((f) => f?.close()));
      await Promise.all(
        servers.map(
          (s) =>
            new Promise<void>((resolve) => {
              if (!s.listening) {
                resolve();
                return;
              }
              s.close(() => resolve());
              // 还开着的普通 HTTPS 连接（子账号 API 的 keep-alive）一起断开
              s.closeAllConnections();
            }),
        ),
      );
    },
  };
}
