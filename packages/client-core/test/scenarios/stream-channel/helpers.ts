// stream-channel 使用端场景测试共用的小工具（不是测试文件）。只依赖 client-core 的接口、测试脚手架和协议包，
// 不依赖 streams.ts 的实现。
//
// 两种环境：
// - startGatewayEnv：真实的 test-kit 网关；中转端是 gw.connectAgent 的测试连接，由测试读请求、回结果、发流帧；
//   使用端是 client-core 的 createClient，经一个 TCP 代理连网关，测试可以用 proxy.dropAll() 让使用端断线
//   （中转端直连网关，不受影响）。
// - startFakeManager：测试自己写的假管理端（真实 WSS、测试 CA），能把任意字节作为二进制消息直接发给使用端。
//   用来测网关会先拦下的情况（格式不对的流帧）和网关不再转发的帧（流结束后使用端发的 CANCEL）。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import { STREAM_MAX_DATA_BYTES, decodeStreamFrame, encodeStreamFrame } from '@deepsea/protocol';
import type { StreamFrame } from '@deepsea/protocol';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../../../manager/src/tls.ts';
import { startTcpProxy, startTestGateway } from '../../../../test-kit/src/index.ts';
import type { ReceivedFrame, ReceivedStreamFrame, TcpProxy, TestConnection, TestGateway } from '../../../../test-kit/src/index.ts';
import { createClient } from '../../../src/client.ts';
import type { ClientStatus, DeepSeaClient } from '../../../src/client.ts';
import type { DownloadHandle } from '../../../src/streams.ts';

// ---------- 清理 ----------

const cleanups: Array<() => Promise<void> | void> = [];

/** 在 afterEach 里调用：按登记的逆序清理本测试启动的网关、代理、客户端、假管理端。 */
export async function runCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()!();
}

// ---------- 通用 ----------

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function waitUntil(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
export const text = (u: Uint8Array): string => Buffer.from(u).toString('utf8');

/** 确定的伪随机字节（便于比对顺序）。 */
export function pattern(n: number, seed = 1): Buffer {
  const out = Buffer.alloc(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** 立即挂上处理函数，免得在断言之前就失败的 Promise 成为未处理的拒绝。 */
export function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

/** 用 'data' 事件读一个 Readable（读一块补一块），记下收到的块；挂上 'error' 处理，免得流出错时进程崩溃。 */
export interface Collector {
  readonly chunks: Buffer[];
  bytes(): number;
  buffer(): Buffer;
  readonly errors: unknown[];
  readonly ended: () => boolean;
}

export function collect(readable: Readable): Collector {
  const chunks: Buffer[] = [];
  const errors: unknown[] = [];
  let ended = false;
  readable.on('data', (d: Buffer | Uint8Array | string) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
  readable.on('end', () => (ended = true));
  readable.on('error', (e) => errors.push(e));
  return {
    chunks,
    bytes: () => chunks.reduce((n, c) => n + c.length, 0),
    buffer: () => Buffer.concat(chunks),
    errors,
    ended: () => ended,
  };
}

/** 只挂 'error' 处理，不读（不切换到流动模式，所以不补额度）。 */
export function ignoreErrors(readable: Readable): void {
  readable.on('error', () => {});
}

// ---------- 帧谓词 ----------

/** 流帧谓词：给定操作码和流 ID（中转端这一侧还可以限定 cid）。 */
export const sf =
  (op: StreamFrame['op'], streamId: number, cid?: string) =>
  (f: ReceivedStreamFrame): boolean =>
    f.op === op && f.streamId === streamId && (cid === undefined || f.cid === cid);

export const isRequest = (f: ReceivedFrame): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc' && typeof f.method === 'string';

export const isCtl =
  (type: string) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'ctl' && f.type === type;

/** 等一个 Promise；other 先失败时立即以它的错误失败（例如 download 在发出请求前就失败了）。 */
export async function raceFailure<T>(p: Promise<T>, other: Promise<unknown>): Promise<T> {
  return Promise.race([p, other.then(() => new Promise<never>(() => {}))]);
}

// ---------- 网关环境 ----------

export interface GatewayEnv {
  gw: TestGateway;
  proxy: TcpProxy;
  /** 模拟中转端（直连网关）。 */
  agent: TestConnection;
  /** 使用端（client-core），经代理连网关。 */
  client: DeepSeaClient;
  statuses: ClientStatus[];
}

export async function startGatewayEnv(): Promise<GatewayEnv> {
  const gw = await startTestGateway();
  cleanups.push(() => gw.close());
  const proxy = await startTcpProxy(gw.port);
  cleanups.push(() => proxy.close());
  const agent = await gw.connectAgent('agent-a');
  const client = createClient({
    url: `wss://localhost:${proxy.port}/client`,
    ca: gw.ca,
    token: gw.clientToken('client-agent-a'),
    backoff: { initialMs: 20, maxMs: 50, jitter: 0 },
  });
  const statuses: ClientStatus[] = [];
  client.onStatus((s) => statuses.push(s));
  cleanups.push(() => client.close());
  await client.waitConnected(5000);
  return { gw, proxy, agent, client, statuses };
}

export interface OpenedDownload {
  handle: DownloadHandle;
  /** 使用端选的流 ID（从中转端收到的打开请求里读出）。 */
  streamId: number;
  /** 中转端看到的这条使用端连接的 cid。 */
  cid: string;
  /** handle.result 的结局（已挂上处理函数）。 */
  result: Promise<Settled<{ bytes: number }>>;
}

/** 使用端调 download，模拟中转端收到 fs.download 请求后回成功结果。 */
export async function openDownload(env: GatewayEnv, path: string, size: number, mtimeMs = 1_700_000_000_000): Promise<OpenedDownload> {
  const p = env.client.download(path);
  void settle(p);
  const req = await raceFailure(
    env.agent.next((f) => isRequest(f) && f.method === 'fs.download' && f.params?.path === path),
    p,
  );
  expectNumber(req.params.streamId, 'streamId');
  if (typeof req.cid !== 'string') throw new Error('open request has no cid');
  env.agent.send({ ch: 'rpc', id: req.id, result: { size, mtimeMs } });
  const handle = await p;
  return { handle, streamId: req.params.streamId as number, cid: req.cid, result: settle(handle.result) };
}

function expectNumber(v: unknown, what: string): asserts v is number {
  if (typeof v !== 'number') throw new Error(`${what} is not a number: ${String(v)}`);
}

/** 中转端在一个流上发数据，切成不超过 STREAM_MAX_DATA_BYTES 的 DATA 帧。 */
export function agentSendData(agent: TestConnection, cid: string, streamId: number, bytes: Uint8Array): void {
  for (let off = 0; off < bytes.length; off += STREAM_MAX_DATA_BYTES) {
    agent.sendStream({ op: 'data', streamId, data: bytes.subarray(off, Math.min(bytes.length, off + STREAM_MAX_DATA_BYTES)), cid });
  }
}

/** 中转端发 END，载荷是原始字节。 */
export function agentSendEndRaw(agent: TestConnection, cid: string, streamId: number, payload: Uint8Array): void {
  agent.sendStream({ op: 'end', streamId, payload, cid });
}

/** 使用端照常能 call：中转端回 session.list，使用端拿到结果。 */
export async function expectCallWorks(env: GatewayEnv): Promise<void> {
  const p = env.client.call('session.list', {});
  void settle(p);
  const req = await raceFailure(
    env.agent.next((f) => isRequest(f) && f.method === 'session.list'),
    p,
  );
  env.agent.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
  const r = await p;
  if (JSON.stringify(r) !== JSON.stringify({ sessions: [] })) throw new Error(`unexpected result ${JSON.stringify(r)}`);
}

// ---------- 假管理端 ----------

export interface FakeManager {
  port: number;
  ca: string;
  /** 已升级的连接，按顺序。 */
  conns: WebSocket[];
  /** 每条连接收到的 JSON 帧。 */
  json: Array<any[]>;
  /** 每条连接收到的二进制消息，按使用端⇄管理端的格式解码（不合格的记为 undefined）。 */
  streams: Array<Array<StreamFrame | undefined>>;
  /** 收到请求时调用，返回要回的帧（或 undefined 不回）。 */
  reply: ((req: any, conn: WebSocket) => object | undefined) | undefined;
  last(): WebSocket;
  /** 发一个合格的流帧（使用端⇄管理端的格式，不带 cid）。 */
  sendStream(frame: StreamFrame): void;
  /** 原样作为二进制消息发出。 */
  sendRaw(bytes: Uint8Array): void;
}

export async function startFakeManager(): Promise<FakeManager> {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const httpsServer = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const m: FakeManager = {
    port: 0,
    ca: ca.certPem,
    conns: [],
    json: [],
    streams: [],
    reply: undefined,
    last: () => m.conns.at(-1)!,
    sendStream: (frame) => m.last().send(encodeStreamFrame(frame), { binary: true }),
    sendRaw: (bytes) => m.last().send(bytes, { binary: true }),
  };
  httpsServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const json: any[] = [];
      const streams: Array<StreamFrame | undefined> = [];
      m.conns.push(ws);
      m.json.push(json);
      m.streams.push(streams);
      ws.on('message', (data, isBinary) => {
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        if (isBinary) {
          const r = decodeStreamFrame(Uint8Array.from(buf), { withCid: false });
          streams.push(r.ok ? r.frame : undefined);
          return;
        }
        let f: any;
        try {
          f = JSON.parse(buf.toString('utf8'));
        } catch {
          return;
        }
        json.push(f);
        const r = m.reply?.(f, ws);
        if (r !== undefined) ws.send(JSON.stringify(r));
      });
      ws.on('error', () => {});
    });
  });
  await new Promise<void>((r) => httpsServer.listen(0, '127.0.0.1', r));
  m.port = (httpsServer.address() as AddressInfo).port;
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    httpsServer.closeAllConnections();
    await new Promise<void>((r) => httpsServer.close(() => r()));
  });
  return m;
}

/** 连假管理端的使用端。 */
export async function fakeManagerClient(m: FakeManager): Promise<{ client: DeepSeaClient; statuses: ClientStatus[] }> {
  const client = createClient({
    url: `wss://localhost:${m.port}/client`,
    ca: m.ca,
    token: 'fake-client-token-0000000000000000',
    backoff: { initialMs: 20, maxMs: 50, jitter: 0 },
  });
  const statuses: ClientStatus[] = [];
  client.onStatus((s) => statuses.push(s));
  cleanups.push(() => client.close());
  await client.waitConnected(5000);
  return { client, statuses };
}

/** 假管理端的默认应答：fs.download 回 {size, mtimeMs}，session.list 回空列表。 */
export const fakeReply =
  (size: number) =>
  (req: any): object | undefined => {
    if (req.method === 'fs.download') return { ch: 'rpc', id: req.id, result: { size, mtimeMs: 1_700_000_000_000 } };
    if (req.method === 'session.list') return { ch: 'rpc', id: req.id, result: { sessions: [] } };
    return undefined;
  };

/** 在假管理端上打开下载：等使用端的 fs.download 请求（假管理端按 reply 自动回结果），返回流 ID。 */
export async function fakeOpenDownload(m: FakeManager, client: DeepSeaClient, path: string): Promise<{ handle: DownloadHandle; streamId: number; result: Promise<Settled<{ bytes: number }>> }> {
  const handle = await client.download(path);
  const req = m.json.flat().find((f) => f.method === 'fs.download' && f.params?.path === path);
  if (req === undefined) throw new Error('fs.download request not seen');
  expectNumber(req.params.streamId, 'streamId');
  return { handle, streamId: req.params.streamId, result: settle(handle.result) };
}

/** 按"使用端⇄管理端"格式手拼流帧字节（可以拼出不合格的）。 */
export function rawClientFrame(version: number, opcode: number, streamId: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(6 + payload.byteLength);
  out[0] = version;
  out[1] = opcode;
  new DataView(out.buffer).setUint32(2, streamId >>> 0);
  out.set(payload, 6);
  return out;
}

/** 按"管理端⇄中转端"格式手拼流帧字节。 */
export function rawAgentFrame(version: number, opcode: number, streamId: number, cid: string, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const cidBytes = Buffer.from(cid, 'latin1');
  const out = new Uint8Array(7 + cidBytes.length + payload.byteLength);
  out[0] = version;
  out[1] = opcode;
  new DataView(out.buffer).setUint32(2, streamId >>> 0);
  out[6] = cidBytes.length;
  out.set(cidBytes, 7);
  out.set(payload, 7 + cidBytes.length);
  return out;
}

