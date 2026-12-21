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
// 证书、token 都是每次现生成的，只在内存和本次运行的临时目录里；token 是假凭据，只对这个测试网关有效。
// 端口由系统分配（监听 0）。
import { WebSocket } from 'ws';
import type { RawData } from 'ws';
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

/** 一条测试用的 WebSocket 连接（模拟中转端或使用端）。 */
export class TestConnection {
  readonly ws: WebSocket;
  /** 收到的全部帧，按到达顺序，不受 next() 消费影响。 */
  readonly frames: ReceivedFrame[] = [];
  /** 连接关闭时 resolve，带关闭码和原因。 */
  readonly closed: Promise<CloseInfo>;
  private readonly pending: ReceivedFrame[] = [];
  private readonly waiters = new Set<() => void>();
  private closeInfo: CloseInfo | undefined;

  constructor(ws: WebSocket) {
    this.ws = ws;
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
   * 取出第一条满足条件、还没被 next 取走的帧；还没有就等，超时或连接关闭时报错。
   * 不给条件时取下一条任意帧。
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
    if (hit !== undefined) throw new Error(`unexpected frame: ${typeof hit === 'string' ? hit : JSON.stringify(hit)}`.slice(0, 500));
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
   */
  restart(downMs?: number): Promise<void>;
  close(): Promise<void>;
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

  const ca = await generateCa({ commonName: 'Moor Test CA' });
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
  let gateway: Gateway = await startGateway({ config, tlsPem: { cert: server.certPem, key: server.keyPem }, logger });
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
    new Promise((resolve) => {
      const headers: Record<string, string> = {};
      if (opts.header !== undefined) headers.authorization = opts.header;
      else if (token !== undefined) headers.authorization = `Bearer ${token}`;
      // 只信任测试 CA；不关 TLS 校验
      const ws = new WebSocket(`${url}${path}`, { ca: ca.certPem, headers, maxPayload: 64 * 1024 * 1024, autoPong: opts.autoPong ?? true });
      const conn = new TestConnection(ws);
      let settled = false;
      ws.once('open', () => {
        settled = true;
        conns.add(conn);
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
    async restart(downMs = 0) {
      const port = gateway.port;
      await gateway.close();
      await Promise.all([...conns].map((c) => c.closed));
      conns.clear();
      if (downMs > 0) await new Promise((r) => setTimeout(r, downMs));
      gateway = await startGateway({
        config: { ...config, listen: { ...config.listen, port } },
        tlsPem: { cert: server.certPem, key: server.keyPem },
        logger,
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
