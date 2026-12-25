// 网关测试脚手架（tasks 4.2）：临时 CA、随机端口、临时配置，以及模拟中转端和使用端的测试连接。
//
// 用法：
//   const gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
//   const agent = await gw.connectAgent('agent-a');       // 模拟中转端：测试自己读请求、回响应
//   const client = await gw.connectClient('client-agent-a');
//   client.send({ ch: 'rpc', id: 'r1', method: 'session.list', params: {} });
//   const req = await agent.next((f) => f.ch === 'rpc');  // 管理端改写过的请求（id 已换、带 cid）
//   agent.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
//   const res = await client.next((f) => f.ch === 'rpc');
//   await gw.close();                                      // 关闭网关和它建立的所有测试连接
//
// RPC 记录器（p1c design.md 决策 14）：startTestGateway({ recordRpcs: true }) 之后，gw.rpcs 按顺序记下
// 管理端转发给中转端的每个请求的中转端、方法和参数（参数是深拷贝），供"中转端收到了什么"的断言。
//
// 流帧（p1b-files-and-streams design.md 决策 15）：
//   client.sendStream({ op: 'data', streamId: 1, data });                 // 使用端发：不带 cid
//   const f = await agent.nextStream((f) => f.streamId === 1);            // 中转端收：解码后带 cid
//   agent.sendStream({ op: 'credit', streamId: 1, credit: 65536, cid: f.cid });  // 中转端发：带 cid
// 连 /agent 的测试连接按"管理端⇄中转端"的格式（带 cid）编解码流帧，其他路径按"使用端⇄管理端"的格式。
//
// 证书、token 都是每次现生成的，只在内存和本次运行的临时目录里；token 是假凭据，只对这个测试网关有效。
// 端口由系统分配（监听 0）。
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { FORWARDED_FRAME_MAX_BYTES, RESERVED_CID, decodeAtAgent, decodeStreamFrame, encodeStreamFrame } from '../../protocol/src/index.ts';
import type { AgentHealth, AgentStreamFrame, AgentUsageDay, StreamFrame } from '../../protocol/src/index.ts';
import { DEFAULT_HEARTBEAT, DEFAULT_LIMITS, parseConfig } from '../../../manager/src/config.ts';
import type { ClientLimits, Heartbeat, Limits, ManagerConfig, RateLimit } from '../../../manager/src/config.ts';
import { startGateway } from '../../../manager/src/gateway.ts';
import type { Gateway } from '../../../manager/src/gateway.ts';
import { createLogger } from '../../../manager/src/log.ts';
import { generateCa, issueServerCert } from '../../../manager/src/tls.ts';
import { generateToken, hashToken } from '../../../manager/src/tokens.ts';
import { makeTempDir } from './temp.ts';

export interface TestGatewayOptions {
  /** 中转端 ID，默认 ['agent-a']。 */
  agents?: string[];
  /** 使用端：名字和绑定的中转端。默认每台中转端一个，名字是 `client-<中转端 ID>`。 */
  clients?: Array<{ name: string; agentId: string }>;
  /** 覆盖限速参数（没给的用默认值）。 */
  limits?: { client?: Partial<ClientLimits>; agent?: Partial<RateLimit> };
  /** 覆盖心跳参数（没给的用默认值）。 */
  heartbeat?: Partial<Heartbeat>;
  /** 记下转发给中转端的每个 RPC（见文件头），默认不记。 */
  recordRpcs?: boolean;
}

/** RPC 记录器记下的一个请求。 */
export interface RecordedRpc {
  agentId: string;
  method: string;
  params: unknown;
}

/** 测试连接收到的一帧：能解析成 JSON 的是解析后的值，否则是原始文本（二进制消息是 Buffer）。 */
export type ReceivedFrame = any;

export interface CloseInfo {
  code: number;
  reason: string;
}

export type ConnectResult =
  | { ok: true; conn: TestConnection }
  /** status 是握手被拒绝时的 HTTP 状态码；连接层面就失败（TLS 错误等）时没有 status，error 是错误码或说明。 */
  | { ok: false; status?: number; error?: string };

const DEFAULT_TIMEOUT_MS = 5000;

/** 测试连接收到的流帧：/agent 上的带 cid。 */
export type ReceivedStreamFrame = StreamFrame & { cid?: string };

function isMgrRequest(f: ReceivedFrame, method: string): f is { ch: 'rpc'; id: string; method: string; cid: string } {
  if (typeof f !== 'object' || f === null || Buffer.isBuffer(f)) return false;
  const o = f as Record<string, unknown>;
  return o.ch === 'rpc' && o.method === method && o.cid === RESERVED_CID && typeof o.id === 'string';
}

/** 一份各项都取不到的健康信息（测试管理端的 connectAgent 默认拿它回 agent.health）。 */
export const EMPTY_HEALTH: AgentHealth = {
  claudeVersion: null,
  auth: null,
  disk: null,
  memory: null,
  connectors: null,
  connectorsCheckedAt: null,
  quota: null,
  quotaError: null,
  quotaCheckedAt: null,
  agentVersion: null,
  lastUpgrade: null,
};

/** 一条测试用的 WebSocket 连接（模拟中转端或使用端）。 */
export class TestConnection {
  readonly ws: WebSocket;
  /** 流帧是否按"管理端⇄中转端"的格式（带 cid）编解码。 */
  readonly streamWithCid: boolean;
  /** 收到的全部帧，按到达顺序，不受 next() 消费影响。 */
  readonly frames: ReceivedFrame[] = [];
  /** answerSetReclaim 开着时自动回掉的 agent.setReclaim 请求（不进 frames）。 */
  readonly answeredSetReclaim: ReceivedFrame[] = [];
  /** answerHealth 给出时自动回掉的 agent.health 请求（不进 frames）。 */
  readonly answeredHealth: ReceivedFrame[] = [];
  /** answerAudit 开着时自动回掉的审计订阅请求（cid 为 mgr 的 session.list、session.subscribe，不进 frames）。 */
  readonly answeredAudit: ReceivedFrame[] = [];
  /** answerUsage 给出时自动回掉的 agent.usage 请求（不进 frames）。 */
  readonly answeredUsage: ReceivedFrame[] = [];
  /**
   * 该自动回、但按中转端的解码不合格（参数不对等）的请求：回了 BAD_REQUEST，不进 frames 和 answered*。
   * TestManager.stop() 时它开的连接里有这样的请求就报错。
   */
  readonly rejectedAutoRequests: ReceivedFrame[] = [];
  /** 连接关闭时 resolve，带关闭码和原因。 */
  readonly closed: Promise<CloseInfo>;
  private readonly pending: ReceivedFrame[] = [];
  private readonly waiters = new Set<() => void>();
  private closeInfo: CloseInfo | undefined;

  constructor(
    ws: WebSocket,
    options: { streamWithCid?: boolean; answerSetReclaim?: boolean; answerHealth?: AgentHealth; answerAudit?: boolean; answerUsage?: AgentUsageDay[] } = {},
  ) {
    this.ws = ws;
    this.streamWithCid = options.streamWithCid === true;
    const answerSetReclaim = options.answerSetReclaim === true;
    const answerHealth = options.answerHealth;
    const answerAudit = options.answerAudit === true;
    const answerUsage = options.answerUsage;
    ws.on('message', (data: RawData, isBinary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      let frame: ReceivedFrame;
      if (isBinary) frame = buf;
      else {
        const text = buf.toString('utf8');
        try {
          frame = JSON.parse(text);
        } catch {
          frame = text;
        }
      }
      /**
       * 替测试回一个请求：先照中转端的解码（decodeAtAgent）校验整帧，参数等不合格时回 BAD_REQUEST、记进
       * rejectedAutoRequests（不进 answered*），说明管理端发了中转端不收的请求。
       */
      const autoReply = (answered: ReceivedFrame[], result: unknown): void => {
        const decoded = decodeAtAgent({ data: buf.toString('utf8'), binary: false }, { maxBytes: FORWARDED_FRAME_MAX_BYTES });
        if (decoded.kind !== 'ok') {
          this.rejectedAutoRequests.push(frame);
          this.send({ ch: 'rpc', id: frame.id, error: { code: 'BAD_REQUEST', message: 'invalid request (test connection auto-reply)' } });
          return;
        }
        answered.push(frame);
        this.send({ ch: 'rpc', id: frame.id, result });
      };
      if (answerSetReclaim && isMgrRequest(frame, 'agent.setReclaim')) {
        autoReply(this.answeredSetReclaim, {});
        return;
      }
      if (answerHealth !== undefined && isMgrRequest(frame, 'agent.health')) {
        autoReply(this.answeredHealth, answerHealth);
        return;
      }
      if (answerAudit && (isMgrRequest(frame, 'session.list') || isMgrRequest(frame, 'session.subscribe'))) {
        autoReply(this.answeredAudit, frame.method === 'session.list' ? { sessions: [] } : {});
        return;
      }
      if (answerUsage !== undefined && isMgrRequest(frame, 'agent.usage')) {
        autoReply(this.answeredUsage, { days: answerUsage });
        return;
      }
      this.frames.push(frame);
      this.pending.push(frame);
      for (const w of [...this.waiters]) w();
    });
    this.closed = new Promise((resolve) => {
      ws.on('close', (code, reason) => {
        this.closeInfo = { code, reason: reason.toString('utf8') };
        resolve(this.closeInfo);
        for (const w of [...this.waiters]) w();
      });
    });
    ws.on('error', () => {
      // 错误之后总会有 close；这里只防止未处理的 error 事件让测试进程崩溃
    });
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  /** 发一帧（编码成 JSON 文本消息）。 */
  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  /** 原样发送：字符串或字节；binary 为 true 时作为二进制消息发送，否则作为文本消息。 */
  sendRaw(data: string | Uint8Array, options: { binary?: boolean } = {}): void {
    this.ws.send(data, { binary: options.binary === true });
  }

  /**
   * 发一个流帧（二进制消息）。带 cid 的帧编码成"管理端⇄中转端"的格式；不带的编码成"使用端⇄管理端"的格式。
   * 要发不合格的流帧，用 sendRaw 自己拼字节。
   */
  sendStream(frame: StreamFrame | AgentStreamFrame): void {
    const cid = 'cid' in frame ? frame.cid : undefined;
    this.ws.send(encodeStreamFrame(frame, cid), { binary: true });
  }

  /** 把收到的一帧按本连接的格式解码成流帧；不是二进制消息或不是合格的流帧时返回 undefined。 */
  decodeStream(frame: ReceivedFrame): ReceivedStreamFrame | undefined {
    if (!Buffer.isBuffer(frame)) return undefined;
    const r = this.streamWithCid ? decodeStreamFrame(frame, { withCid: true }) : decodeStreamFrame(frame, { withCid: false });
    if (!r.ok) return undefined;
    // 解码结果可能是收到的 Buffer 的视图；拷贝一份，免得调用方改动时互相影响
    const f = r.frame as ReceivedStreamFrame;
    if (f.op === 'data' || f.op === 'data_stderr') return { ...f, data: Uint8Array.from(f.data) };
    if (f.op === 'end' || f.op === 'error') return { ...f, payload: Uint8Array.from(f.payload) };
    return f;
  }

  /**
   * 取出第一条满足条件、还没被 next 或 nextStream 取走的合格流帧（解码后交出）；还没有就等，超时或连接关闭时报错。
   * 不合格的二进制消息和 JSON 帧不会被它取走。
   */
  async nextStream(predicate: (frame: ReceivedStreamFrame) => boolean = () => true, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ReceivedStreamFrame> {
    const raw = await this.next((f) => {
      const d = this.decodeStream(f);
      return d !== undefined && predicate(d);
    }, timeoutMs);
    return this.decodeStream(raw)!;
  }

  /** 等 ms 毫秒，期间（以及之前未取走的帧里）没有满足条件的流帧就通过，有就报错。 */
  async expectNoStream(predicate: (frame: ReceivedStreamFrame) => boolean = () => true, ms = 300): Promise<void> {
    await this.expectNoFrame((f) => {
      const d = this.decodeStream(f);
      return d !== undefined && predicate(d);
    }, ms);
  }

  /**
   * 取出第一条满足条件、还没被 next 取走的帧；还没有就等，超时或连接关闭时报错。
   * 不给条件时取下一条任意帧。二进制消息原样以 Buffer 交出（要解码成流帧用 nextStream 或 decodeStream）。
   */
  next(predicate: (frame: ReceivedFrame) => boolean = () => true, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ReceivedFrame> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const i = this.pending.findIndex(predicate);
        if (i >= 0) {
          const [f] = this.pending.splice(i, 1);
          done();
          resolve(f);
          return true;
        }
        if (this.closeInfo !== undefined) {
          done();
          reject(new Error(`connection closed (${this.closeInfo.code}) before a matching frame arrived`));
          return true;
        }
        return false;
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`no matching frame within ${timeoutMs} ms`));
      }, timeoutMs);
      const waiter = (): void => void check();
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
      };
      if (!check()) this.waiters.add(waiter);
    });
  }

  /** 等 ms 毫秒，期间（以及之前未取走的帧里）没有满足条件的帧就通过，有就报错。 */
  async expectNoFrame(predicate: (frame: ReceivedFrame) => boolean = () => true, ms = 300): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
    const hit = this.pending.find(predicate);
    if (hit !== undefined) {
      const shown = typeof hit === 'string' ? hit : Buffer.isBuffer(hit) ? `<binary ${hit.length} bytes: ${hit.subarray(0, 16).toString('hex')}>` : JSON.stringify(hit);
      throw new Error(`unexpected frame: ${shown}`.slice(0, 500));
    }
  }

  /** 主动关闭并等关闭完成。 */
  async close(code = 1000): Promise<CloseInfo> {
    if (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN) this.ws.close(code);
    return this.closed;
  }

  /** 立即断开底层 socket（模拟断线，不走关闭握手）。 */
  terminate(): void {
    this.ws.terminate();
  }
}

export interface ConnectOptions {
  header?: string;
  autoPong?: boolean;
  /**
   * 为 true 时，收到 cid 为 mgr 的 agent.setReclaim 请求就自动回 {}，这帧只记进 answeredSetReclaim，不进 frames，
   * 也不交给 next、expectNoFrame（下发的时机和测试的步骤无关，进了 frames 会让"某段时间内没收到帧"的断言时好时坏）。
   * 测试管理端的 connectAgent 默认开（见那里的说明），其他连接默认关。
   */
  answerSetReclaim?: boolean;
  /**
   * 给出时，收到 cid 为 mgr 的 agent.health 请求就自动回这份健康信息，这帧只记进 answeredHealth，不进 frames
   * （管理端每 60 秒取一次，时机和测试步骤无关，理由同 answerSetReclaim）。测试管理端的 connectAgent 默认给 EMPTY_HEALTH；
   * 要自己读、自己回的传 false。
   */
  answerHealth?: AgentHealth | false;
  /**
   * 为 true 时，收到 cid 为 mgr 的 session.list（回 {sessions: []}）和 session.subscribe（回 {}）就自动回掉，这帧只记进
   * answeredAudit，不进 frames（管理端的审计订阅在中转端连上、转发的 session.open 成功时发，理由同 answerSetReclaim）。
   * 测试管理端的 connectAgent 默认开；要自己读、自己回（测审计订阅）的传 false。
   */
  answerAudit?: boolean;
  /**
   * 给出时，收到 cid 为 mgr 的 agent.usage 请求就自动回 {days: 这份}，这帧只记进 answeredUsage，不进 frames
   * （管理端在中转端连上 5 分钟后、之后每小时取一次，推进假时钟的测试会碰到，理由同 answerSetReclaim）。
   * 测试管理端的 connectAgent 默认给 []；要自己读、自己回的传 false。
   */
  answerUsage?: AgentUsageDay[] | false;
}

export interface TestGateway {
  /** wss://localhost:<端口> */
  readonly url: string;
  readonly port: number;
  /** 测试 CA 的证书 PEM，连接时作为 ca 传入。 */
  readonly ca: string;
  /** 本次生成的完整配置（含哈希）。 */
  readonly config: ManagerConfig;
  /** 临时目录（放配置和证书文件，供需要文件路径的测试用）。 */
  readonly dir: string;
  /** 管理端写出的日志行（每行一条 JSON）。 */
  readonly logLines: string[];
  /** 解析后的日志。 */
  logs(): Array<Record<string, unknown>>;
  /** recordRpcs 为 true 时转发给中转端的请求，按转发顺序；重启后接着记。 */
  readonly rpcs: RecordedRpc[];
  /** 等一条 event 为给定值、并满足条件的日志。 */
  waitForLog(event: string, predicate?: (entry: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  agentToken(agentId: string): string;
  clientToken(clientName: string): string;
  /**
   * 用任意 token 连任意路径（token 为 undefined 时不带 Authorization 头；header 给出时原样作为 Authorization 头）。
   * autoPong 为 false 时收到 ping 不自动回 pong（模拟对端失去响应，用来验证心跳超时），默认 true。
   */
  connect(path: string, token: string | undefined, options?: ConnectOptions): Promise<ConnectResult>;
  /** 以给定中转端的身份连 /agent，失败时报错。 */
  connectAgent(agentId: string, options?: { autoPong?: boolean }): Promise<TestConnection>;
  /** 以给定使用端的身份连 /client，失败时报错。 */
  connectClient(clientName: string, options?: { autoPong?: boolean }): Promise<TestConnection>;
  /**
   * 模拟管理端进程重启：关掉网关（断开所有连接），等 downMs 毫秒，再用同样的端口、证书和配置启动。
   * 重启后的网关没有任何旧状态。
   * revokeClients 给出时，重启后的配置里删掉这些使用端（模拟管理员删了 token：再用它握手回 401）。
   */
  restart(downMs?: number, options?: { revokeClients?: string[] }): Promise<void>;
  close(): Promise<void>;
}

/**
 * 连 `<baseUrl><path>`（baseUrl 如 wss://localhost:1234），只信任给定的 CA。token 为 undefined 时不带 Authorization 头；
 * options.header 给出时原样作为 Authorization 头。连上后调 onOpen（调用方据此登记，收尾时断开）。
 * 测试网关和测试管理端共用。
 */
export function openTestConnection(
  baseUrl: string,
  path: string,
  ca: string,
  token: string | undefined,
  opts: ConnectOptions = {},
  onOpen?: (conn: TestConnection) => void,
): Promise<ConnectResult> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {};
    if (opts.header !== undefined) headers.authorization = opts.header;
    else if (token !== undefined) headers.authorization = `Bearer ${token}`;
    // 只信任测试 CA；不关 TLS 校验
    const ws = new WebSocket(`${baseUrl}${path}`, { ca, headers, maxPayload: 64 * 1024 * 1024, autoPong: opts.autoPong ?? true });
    const conn = new TestConnection(ws, {
      streamWithCid: path === '/agent',
      answerSetReclaim: opts.answerSetReclaim === true,
      ...(opts.answerHealth === undefined || opts.answerHealth === false ? {} : { answerHealth: opts.answerHealth }),
      answerAudit: opts.answerAudit === true,
      ...(opts.answerUsage === undefined || opts.answerUsage === false ? {} : { answerUsage: opts.answerUsage }),
    });
    let settled = false;
    ws.once('open', () => {
      settled = true;
      onOpen?.(conn);
      resolve({ ok: true, conn });
    });
    ws.once('unexpected-response', (_req, res) => {
      settled = true;
      resolve({ ok: false, status: res.statusCode ?? 0 });
      res.resume();
      ws.terminate();
    });
    ws.once('error', (err: NodeJS.ErrnoException) => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, error: err.code ?? err.message });
      }
    });
  });
}

function mergeLimits(over: TestGatewayOptions['limits']): Limits {
  return {
    client: { ...DEFAULT_LIMITS.client, ...over?.client },
    agent: { ...DEFAULT_LIMITS.agent, ...over?.agent },
  };
}

/** 启动一个测试用的管理端网关。 */
export async function startTestGateway(options: TestGatewayOptions = {}): Promise<TestGateway> {
  const agentIds = options.agents ?? ['agent-a'];
  const clients = options.clients ?? agentIds.map((a) => ({ name: `client-${a}`, agentId: a }));
  const agentTokens = new Map(agentIds.map((id) => [id, generateToken()]));
  const clientTokens = new Map(clients.map((c) => [c.name, generateToken()]));

  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const server = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const dir = makeTempDir('gateway');

  const heartbeat: Heartbeat = { ...DEFAULT_HEARTBEAT, ...options.heartbeat };
  const config = parseConfig(
    {
      listen: { host: '127.0.0.1', port: 0 },
      tls: { cert: 'server.crt', key: 'server.key' },
      agents: agentIds.map((id) => ({ id, tokenSha256: hashToken(agentTokens.get(id)!) })),
      clients: clients.map((c) => ({ name: c.name, tokenSha256: hashToken(clientTokens.get(c.name)!), agentId: c.agentId })),
      limits: mergeLimits(options.limits),
      heartbeat,
    },
    dir,
  );

  const logLines: string[] = [];
  const logWaiters = new Set<() => void>();
  const logger = createLogger((line) => {
    logLines.push(line);
    for (const w of [...logWaiters]) w();
  });
  const rpcs: RecordedRpc[] = [];
  const onForwardRequest =
    options.recordRpcs === true
      ? (r: RecordedRpc): void => {
          rpcs.push({ agentId: r.agentId, method: r.method, params: structuredClone(r.params) });
        }
      : undefined;
  const gatewayOptions = onForwardRequest === undefined ? {} : { onForwardRequest };
  let gateway: Gateway = await startGateway({ config, tlsPem: { cert: server.certPem, key: server.keyPem }, logger, ...gatewayOptions });
  const url = `wss://localhost:${gateway.port}`;
  const conns = new Set<TestConnection>();

  const agentToken = (agentId: string): string => {
    const t = agentTokens.get(agentId);
    if (t === undefined) throw new Error(`unknown agent ${agentId}`);
    return t;
  };
  const clientToken = (name: string): string => {
    const t = clientTokens.get(name);
    if (t === undefined) throw new Error(`unknown client ${name}`);
    return t;
  };

  const parseLogs = (): Array<Record<string, unknown>> => logLines.map((l) => JSON.parse(l) as Record<string, unknown>);

  const connect = (path: string, token: string | undefined, opts: ConnectOptions = {}): Promise<ConnectResult> =>
    openTestConnection(url, path, ca.certPem, token, opts, (conn) => conns.add(conn));

  const must = async (path: string, token: string, opts: { autoPong?: boolean } = {}): Promise<TestConnection> => {
    const r = await connect(path, token, opts);
    if (!r.ok) throw new Error(`connect ${path} failed: ${r.status ?? r.error}`);
    return r.conn;
  };

  return {
    url,
    port: gateway.port,
    ca: ca.certPem,
    config,
    dir,
    logLines,
    logs: parseLogs,
    rpcs,
    waitForLog(event, predicate = () => true, timeoutMs = DEFAULT_TIMEOUT_MS) {
      return new Promise((resolve, reject) => {
        const check = (): boolean => {
          const hit = parseLogs().find((e) => e.event === event && predicate(e));
          if (hit === undefined) return false;
          done();
          resolve(hit);
          return true;
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error(`no log "${event}" within ${timeoutMs} ms`));
        }, timeoutMs);
        const waiter = (): void => void check();
        const done = (): void => {
          clearTimeout(timer);
          logWaiters.delete(waiter);
        };
        if (!check()) logWaiters.add(waiter);
      });
    },
    agentToken,
    clientToken,
    connect,
    async connectAgent(agentId, opts) {
      return must('/agent', agentToken(agentId), opts);
    },
    async connectClient(name, opts) {
      return must('/client', clientToken(name), opts);
    },
    async restart(downMs = 0, restartOptions = {}) {
      // 先检查参数，出错时网关保持原样
      const revoked = new Set(restartOptions.revokeClients ?? []);
      for (const name of revoked) if (!clientTokens.has(name)) throw new Error(`unknown client ${name}`);
      const port = gateway.port;
      await gateway.close();
      await Promise.all([...conns].map((c) => c.closed));
      conns.clear();
      if (downMs > 0) await new Promise((r) => setTimeout(r, downMs));
      config.clients = config.clients.filter((c) => !revoked.has(c.name));
      gateway = await startGateway({
        config: { ...config, listen: { ...config.listen, port } },
        tlsPem: { cert: server.certPem, key: server.keyPem },
        logger,
        ...gatewayOptions,
      });
    },
    async close() {
      for (const c of conns) c.terminate();
      await Promise.all([...conns].map((c) => c.closed));
      conns.clear();
      await gateway.close();
    },
  };
}
