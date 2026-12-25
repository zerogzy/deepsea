// client-core 的测试（tasks 9.2）：连一个测试自己写的假管理端（真实 WSS、测试 CA），由测试控制它发什么帧。
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  FORWARDED_FRAME_MAX_BYTES,
  MAX_STREAMS_PER_CONNECTION,
  STREAM_MAX_DATA_BYTES,
  STREAM_WINDOW_BYTES,
  decodeStreamFrame,
  encodeStreamFrame,
  streamEndFrame,
  streamErrorFrame,
} from '@deepsea/protocol';
import type { StreamFrame } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../manager/src/tls.ts';
import { startBadTlsServer } from '../../test-kit/src/net.ts';
import { ClientError, RpcCallError, connectErrorReason, createClient } from '../src/client.ts';
import type { ClientStatus, DeepSeaClient } from '../src/client.ts';

const FAKE_TOKEN = 'fake-client-token-0000000000000000';
const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function waitUntil(cond: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Server {
  port: number;
  ca: string;
  /** 每次握手请求（含被拒的）。 */
  handshakes: IncomingMessage[];
  /** 已升级的连接，按顺序。 */
  conns: WebSocket[];
  /** 收到的帧（解析后），按连接。 */
  frames: Array<any[]>;
  /** 收到的二进制消息按流帧解码后的结果（不合格的记为 undefined），按连接。 */
  streams: Array<Array<StreamFrame | undefined>>;
  /** 握手时回的状态码；undefined 表示升级。 */
  reject: number | undefined;
  /** 自动应答：收到请求时调用，返回要回的帧（或 undefined 不回）。 */
  reply: ((req: any, conn: WebSocket) => object | undefined) | undefined;
  last(): WebSocket;
}

async function startServer(): Promise<Server> {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const httpsServer = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const s: Server = {
    port: 0,
    ca: ca.certPem,
    handshakes: [],
    conns: [],
    frames: [],
    streams: [],
    reject: undefined,
    reply: undefined,
    last: () => s.conns.at(-1)!,
  };
  httpsServer.on('upgrade', (req, socket, head) => {
    s.handshakes.push(req);
    if (s.reject !== undefined) {
      socket.end(`HTTP/1.1 ${s.reject} Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const frames: any[] = [];
      const streams: Array<StreamFrame | undefined> = [];
      s.conns.push(ws);
      s.frames.push(frames);
      s.streams.push(streams);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const r = decodeStreamFrame(new Uint8Array(data as Buffer), { withCid: false });
          streams.push(r.ok ? r.frame : undefined);
          return;
        }
        const f = JSON.parse(data.toString());
        frames.push(f);
        const r = s.reply?.(f, ws);
        if (r !== undefined) ws.send(JSON.stringify(r));
      });
    });
  });
  await new Promise<void>((r) => httpsServer.listen(0, '127.0.0.1', r));
  s.port = (httpsServer.address() as AddressInfo).port;
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    httpsServer.closeAllConnections();
    await new Promise<void>((r) => httpsServer.close(() => r()));
  });
  return s;
}

function client(s: Server, extra: Partial<Parameters<typeof createClient>[0]> = {}): { c: DeepSeaClient; statuses: ClientStatus[] } {
  const c = createClient({
    url: `wss://localhost:${s.port}/client`,
    ca: s.ca,
    token: FAKE_TOKEN,
    backoff: { initialMs: 20, maxMs: 50, jitter: 0 },
    ...extra,
  });
  const statuses: ClientStatus[] = [];
  c.onStatus((st) => statuses.push(st));
  cleanups.push(() => c.close());
  return { c, statuses };
}

/** 默认应答：subscribe、list 回成功。 */
const okReply = (req: any): object | undefined => {
  if (req.method === 'session.subscribe') return { ch: 'rpc', id: req.id, result: {} };
  if (req.method === 'session.list') return { ch: 'rpc', id: req.id, result: { sessions: [] } };
  return undefined;
};

const ev = (sid: string, seq: number, msg: object = { type: 'x', seq }) => JSON.stringify({ ch: 'session', sid, seq, msg });

describe('连接', () => {
  test('握手带 Bearer token，只信任给定的 CA', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    expect(s.handshakes[0]!.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(s.handshakes[0]!.url).toBe('/client');
  });

  test('不信任的 CA：连不上，握手请求不发出', async () => {
    const s = await startServer();
    const other = await generateCa({ commonName: 'Other CA' });
    const { c } = client(s, { ca: other.certPem });
    await expect(c.waitConnected(300)).rejects.toMatchObject({ kind: 'timeout' });
    expect(s.handshakes).toEqual([]);
  });

  // p1c design.md 决策 3：使用端的登录页要区分"证书校验失败"
  test('证书校验失败：发 connect_error，类别为 tls，照常重连', async () => {
    const s = await startServer();
    const other = await generateCa({ commonName: 'Other CA' });
    const { statuses } = client(s, { ca: other.certPem });
    await waitUntil(() => statuses.filter((x) => x.type === 'connect_error').length >= 2, 5000, 'two connect errors');
    const errors = statuses.filter((x) => x.type === 'connect_error');
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(errors.every((x) => x.reason === 'tls')).toBe(true);
    expect(statuses.some((x) => x.type === 'connected')).toBe(false);
  });

  test('证书里的主机名不对：connect_error 的类别也是 tls', async () => {
    const bad = await startBadTlsServer('wrong-host');
    cleanups.push(() => bad.close());
    const s = await startServer();
    const { statuses } = client(s, { url: `wss://localhost:${bad.port}/client`, ca: bad.trustedCa });
    await waitUntil(() => statuses.some((x) => x.type === 'connect_error'), 5000, 'connect error');
    expect(statuses.find((x) => x.type === 'connect_error')).toEqual({ type: 'connect_error', reason: 'tls' });
  });

  test('端口上没有服务：connect_error 的类别为 network', async () => {
    const s = await startServer();
    // 拿一个刚关掉的端口：上面没有服务
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const { statuses } = client(s, { url: `wss://localhost:${port}/client` });
    await waitUntil(() => statuses.some((x) => x.type === 'connect_error'), 5000, 'connect error');
    expect(statuses.find((x) => x.type === 'connect_error')).toEqual({ type: 'connect_error', reason: 'network' });
  });

  test('connect_error 只在握手之前：鉴权失败、连上之后断开都不发', async () => {
    const s = await startServer();
    const { c, statuses } = client(s);
    await c.waitConnected(5000);
    s.last().terminate();
    await waitUntil(() => s.conns.length === 2 && c.connected, 5000, 'reconnect');
    // 连上之后 ws 报错（收到非法 UTF-8 的文本帧，ws 关掉连接）也不算连接失败
    s.last().send(Buffer.from([0xff, 0xfe]), { binary: false });
    await waitUntil(() => s.conns.length === 3 && c.connected, 5000, 'reconnect after invalid frame');
    expect(statuses.some((x) => x.type === 'connect_error')).toBe(false);
    const s2 = await startServer();
    s2.reject = 401;
    const r = client(s2);
    await expect(r.c.waitConnected(2000)).rejects.toMatchObject({ kind: 'auth_failed' });
    await new Promise((res) => setTimeout(res, 100));
    expect(r.statuses.some((x) => x.type === 'connect_error')).toBe(false);
  });

  test('connectErrorReason 按错误码分类，不看 message', () => {
    for (const code of ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']) {
      expect(connectErrorReason(Object.assign(new Error('x'), { code }))).toBe('tls');
    }
    for (const err of [Object.assign(new Error('certificate'), { code: 'ECONNREFUSED' }), new Error('CERT'), null, undefined, { code: 1 }]) {
      expect(connectErrorReason(err)).toBe('network');
    }
  });

  test('只接受 wss 地址', () => {
    expect(() => createClient({ url: 'ws://localhost:1/client', ca: PEM, token: FAKE_TOKEN })).toThrow();
  });

  test('ca 不含 PEM 证书时拒绝（为空时 Node 会退回系统根证书）', () => {
    for (const ca of ['', '\n', 'garbage']) {
      expect(() => createClient({ url: 'wss://localhost:1/client', ca, token: FAKE_TOKEN })).toThrow(/PEM/);
    }
  });

  test('鉴权失败（401）：发 auth_failed，waitConnected 失败，不重连', async () => {
    const s = await startServer();
    s.reject = 401;
    const { c, statuses } = client(s);
    await expect(c.waitConnected(2000)).rejects.toMatchObject({ kind: 'auth_failed' });
    expect(statuses).toContainEqual({ type: 'auth_failed', status: 401 });
    await new Promise((r) => setTimeout(r, 200)); // 退避是 20 ms，重连的话这段时间里会有好几次
    expect(s.handshakes).toHaveLength(1);
    await expect(c.call('session.list', {})).rejects.toMatchObject({ kind: 'closed' });
  });

  // design.md 决策 11：并发连接超限的握手回 429，client-core 当作普通的连接失败照常退避重连（统一审查第 2 轮功能-6）
  test('握手回 429：不算鉴权失败，按退避重连，名额空出后连上', async () => {
    const s = await startServer();
    s.reject = 429;
    const { c, statuses } = client(s);
    await waitUntil(() => s.handshakes.length >= 3, 5000, 'retries after 429');
    expect(statuses.some((x) => x.type === 'auth_failed')).toBe(false);
    expect(statuses.some((x) => x.type === 'reconnect_scheduled')).toBe(true);
    s.reject = undefined;
    await c.waitConnected(5000);
    expect(statuses.some((x) => x.type === 'auth_failed')).toBe(false);
  });

  test('断开后按退避重连，状态里 reconnect 为 true', async () => {
    const s = await startServer();
    const { c, statuses } = client(s);
    await c.waitConnected(5000);
    s.last().terminate();
    await waitUntil(() => s.conns.length === 2 && c.connected, 5000, 'reconnect');
    expect(statuses.filter((x) => x.type === 'connected')).toEqual([
      { type: 'connected', reconnect: false },
      { type: 'connected', reconnect: true },
    ]);
    expect(statuses.some((x) => x.type === 'disconnected')).toBe(true);
    expect(statuses.some((x) => x.type === 'reconnect_scheduled')).toBe(true);
  });

  test('非法帧和不符合流帧格式的二进制消息（JSON 原样作为二进制发送）丢弃，连接保持', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const ws = s.last();
    ws.send('not json');
    ws.send(Buffer.from('{"ch":"session"}'), { binary: true });
    ws.send(JSON.stringify({ ch: 'rpc', id: 'x', method: 'session.list' }));
    ws.send(JSON.stringify({ ch: 'session', sid: 's', seq: 0, msg: {} }));
    await expect(c.call('session.list', {})).resolves.toEqual({ sessions: [] });
    expect(s.conns).toHaveLength(1);
  });

  test('超大帧：关闭连接（之后照常重连）', async () => {
    const s = await startServer();
    const { c, statuses } = client(s);
    await c.waitConnected(5000);
    s.last().send('x'.repeat(FORWARDED_FRAME_MAX_BYTES + 1));
    await waitUntil(() => statuses.some((x) => x.type === 'disconnected'), 5000, 'disconnect');
    await waitUntil(() => s.conns.length === 2 && c.connected, 5000, 'reconnect');
  });

  test('转发上限以内的帧照常接收', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    const got: number[] = [];
    s.reply = okReply;
    c.subscribe('s1', 0, { onEvent: (seq) => got.push(seq) });
    const base = ev('s1', 1, { t: '' }).length;
    s.last().send(ev('s1', 1, { t: 'a'.repeat(FORWARDED_FRAME_MAX_BYTES - base) }));
    await waitUntil(() => got.length === 1, 5000, 'event');
    expect(s.conns).toHaveLength(1);
  });

  test('close 之后不再重连，也不发 disconnected 状态', async () => {
    const s = await startServer();
    const { c, statuses } = client(s);
    await c.waitConnected(5000);
    await c.close();
    expect(statuses.filter((x) => x.type === 'disconnected')).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(s.conns).toHaveLength(1);
    await expect(c.waitConnected(100)).rejects.toMatchObject({ kind: 'closed' });
  });
});

describe('RPC', () => {
  test('成功的 result 按方法校验后返回；不合格的以 bad_response 失败', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    const item = { sid: 'a', state: 'idle', lastSeq: 0, claudeSessionId: '00000000-0000-4000-8000-000000000001', pending: 0, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 };
    s.reply = (req) => ({ ch: 'rpc', id: req.id, result: { sessions: [item] } });
    await expect(c.call('session.list', {})).resolves.toEqual({ sessions: [item] });
    s.reply = (req) => ({ ch: 'rpc', id: req.id, result: { sessions: [{ ...item, state: 'weird', lastSeq: -1 }] } });
    await expect(c.call('session.list', {})).rejects.toMatchObject({ kind: 'bad_response' });
    s.reply = (req) => ({ ch: 'rpc', id: req.id, result: { sid: 3 } });
    await expect(c.call('session.open', {})).rejects.toBeInstanceOf(ClientError);
  });

  test('错误响应以 RpcCallError 失败，带错误码和 data', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    s.reply = (req) => ({ ch: 'rpc', id: req.id, error: { code: 'NO_SUCH_SESSION', message: 'no such session', data: { x: 1 } } });
    const err = await c.call('session.send', { sid: 'a', message: { type: 'user', message: { role: 'user', content: 'hi' } } }).catch((e) => e);
    expect(err).toBeInstanceOf(RpcCallError);
    expect(err).toMatchObject({ code: 'NO_SUCH_SESSION', message: 'no such session', data: { x: 1 } });
  });

  test('超时以 timeout 失败；之后迟到的响应被忽略', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    await expect(c.call('session.list', {}, { timeoutMs: 50 })).rejects.toMatchObject({ kind: 'timeout' });
    const id = s.frames[0]![0].id;
    s.last().send(JSON.stringify({ ch: 'rpc', id, result: { sessions: [] } }));
    s.reply = okReply;
    await expect(c.call('session.list', {})).resolves.toEqual({ sessions: [] });
  });

  test('没连上时立即以 disconnected 失败；等响应时断开也以 disconnected 失败', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    const p = c.call('session.list', {});
    await waitUntil(() => s.frames[0]!.length === 1, 5000, 'request');
    s.last().terminate();
    await expect(p).rejects.toMatchObject({ kind: 'disconnected' });
    // 断开时立即失败；这时重连还在退避（20 ms）中
    expect(c.connected).toBe(false);
    await expect(c.call('session.list', {})).rejects.toMatchObject({ kind: 'disconnected' });
  });

  test('请求帧超过 MAX_FRAME_BYTES：不发，以 too_large 失败', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    const big = 'a'.repeat(16 * 1024 * 1024);
    await expect(c.call('exec', { command: 'cat', stdin: big })).rejects.toMatchObject({ kind: 'too_large' });
    expect(s.frames[0]).toEqual([]);
  });

  test('请求帧：ch rpc、唯一 id、method、params', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    await c.call('session.list', {});
    await c.call('session.list', {});
    const [a, b] = s.frames[0]!;
    expect(a).toMatchObject({ ch: 'rpc', method: 'session.list', params: {} });
    expect(a.id).not.toBe(b.id);
  });
});

describe('订阅', () => {
  test('按序交给 onEvent；seq 不大于最后序号的丢弃；别的 sid 不交', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const got: number[] = [];
    const sub = c.subscribe('s1', 2, { onEvent: (seq) => got.push(seq) });
    await sub.ready;
    expect(s.frames[0]!.at(-1)).toMatchObject({ method: 'session.subscribe', params: { sid: 's1', afterSeq: 2 } });
    const ws = s.last();
    for (const seq of [2, 3, 3, 4, 1]) ws.send(ev('s1', seq));
    ws.send(ev('s2', 5));
    await waitUntil(() => sub.lastSeq === 4, 5000, 'events');
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toEqual([3, 4]);
  });

  // design.md 决策 14：同一连接上的订阅在中转端共用一个 cid，两个订阅会互相截断补发（统一审查第 4 轮功能-1）
  test('同一个 sid 已有未关闭的订阅时再订阅抛错，不发请求；关掉旧的之后可以再订阅；别的 sid 不受影响', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const first = c.subscribe('s1', 0, { onEvent: () => {} });
    await first.ready;
    const sent = s.frames[0]!.length;
    expect(() => c.subscribe('s1', 5, { onEvent: () => {} })).toThrow(/already subscribed/);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.frames[0]!.length).toBe(sent);
    await c.subscribe('s2', 0, { onEvent: () => {} }).ready;
    first.close();
    const again = c.subscribe('s1', 3, { onEvent: () => {} });
    await again.ready;
    expect(s.frames[0]!.at(-1)).toMatchObject({ method: 'session.subscribe', params: { sid: 's1', afterSeq: 3 } });
  });

  test('事件帧的 msg 原样交出', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const got: any[] = [];
    await c.subscribe('s1', 0, { onEvent: (_seq, msg) => got.push(msg) }).ready;
    s.last().send(ev('s1', 1, { type: 'assistant', nested: { a: [1, 2] } }));
    await waitUntil(() => got.length === 1);
    expect(got[0]).toEqual({ type: 'assistant', nested: { a: [1, 2] } });
  });

  test('重连后以最后序号自动重新订阅', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const got: number[] = [];
    await c.subscribe('s1', 0, { onEvent: (seq) => got.push(seq) }).ready;
    s.last().send(ev('s1', 1));
    s.last().send(ev('s1', 2));
    await waitUntil(() => got.length === 2);
    s.last().terminate();
    await waitUntil(() => (s.frames[1] ?? []).some((f) => f.method === 'session.subscribe'), 5000, 'resubscribe');
    expect(s.frames[1]!.find((f) => f.method === 'session.subscribe').params).toEqual({ sid: 's1', afterSeq: 2 });
  });

  test('收到中转端上线通知后重新订阅；离线通知只报告状态', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c, statuses } = client(s);
    await c.waitConnected(5000);
    await c.subscribe('s1', 0, { onEvent: () => {} }).ready;
    const ws = s.last();
    ws.send(ev('s1', 1));
    ws.send(JSON.stringify({ ch: 'ctl', type: 'agent_status', online: false }));
    await waitUntil(() => statuses.some((x) => x.type === 'agent_status'));
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe')).toHaveLength(1);
    ws.send(JSON.stringify({ ch: 'ctl', type: 'agent_status', online: true }));
    await waitUntil(() => s.frames[0]!.filter((f) => f.method === 'session.subscribe').length === 2, 5000, 'resubscribe');
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe')[1].params).toEqual({ sid: 's1', afterSeq: 1 });
    expect(statuses.filter((x) => x.type === 'agent_status')).toEqual([
      { type: 'agent_status', online: false },
      { type: 'agent_status', online: true },
    ]);
  });

  test('STREAM_GAP：先回调 onGap，再从 oldestSeq - 1 订阅，ready 成功', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    s.reply = (req) =>
      req.params.afterSeq === 3
        ? { ch: 'rpc', id: req.id, error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 10 } } }
        : { ch: 'rpc', id: req.id, result: {} };
    const order: string[] = [];
    const sub = c.subscribe('s1', 3, { onEvent: () => {}, onGap: (o) => order.push(`gap ${o}`), onError: () => order.push('error') });
    await sub.ready;
    expect(order).toEqual(['gap 10']);
    expect(sub.lastSeq).toBe(9);
    expect(s.frames[0]!.map((f) => f.params.afterSeq)).toEqual([3, 9]);
  });

  test('连续两次 STREAM_GAP（oldestSeq 120、150）：onGap 依次收到 120、150，afterSeq 依次 0、119、149，ready 成功，之后的事件照常交出（p1b-followups 决策 3）', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    const gapFor: Record<number, number> = { 0: 120, 119: 150 };
    s.reply = (req) => {
      if (req.method !== 'session.subscribe') return undefined;
      const oldestSeq = gapFor[req.params.afterSeq];
      return oldestSeq === undefined
        ? { ch: 'rpc', id: req.id, result: {} }
        : { ch: 'rpc', id: req.id, error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq } } };
    };
    const got: number[] = [];
    const order: string[] = [];
    const sub = c.subscribe('s1', 0, {
      onEvent: (seq) => got.push(seq),
      onGap: (o) => order.push(`gap ${o}`),
      onError: () => order.push('error'),
    });
    await sub.ready;
    expect(order).toEqual(['gap 120', 'gap 150']);
    expect(sub.lastSeq).toBe(149);
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe').map((f) => f.params.afterSeq)).toEqual([0, 119, 149]);
    for (let seq = 150; seq <= 152; seq++) s.last().send(ev('s1', seq));
    await waitUntil(() => got.length === 3);
    expect(got).toEqual([150, 151, 152]);
  });

  test('STREAM_GAP 到达前已经收到了缺口之后的事件：不报缺口、不调低 lastSeq，以当前 lastSeq 再订阅', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    let first = true;
    s.reply = (req, ws) => {
      if (req.method !== 'session.subscribe') return undefined;
      if (!first) return { ch: 'rpc', id: req.id, result: {} };
      first = false;
      // 响应之前事件已经送到（例如另一个在途的订阅请求补发的）
      for (let seq = 1; seq <= 5; seq++) ws.send(ev('s1', seq));
      return { ch: 'rpc', id: req.id, error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 3 } } };
    };
    const got: number[] = [];
    const gaps: number[] = [];
    const sub = c.subscribe('s1', 0, { onEvent: (seq) => got.push(seq), onGap: (o) => gaps.push(o) });
    await sub.ready;
    expect(gaps).toEqual([]);
    expect(sub.lastSeq).toBe(5);
    expect(s.frames[0]!.map((f) => f.params.afterSeq)).toEqual([0, 5]);
    expect(got).toEqual([1, 2, 3, 4, 5]);
  });

  test('STREAM_GAP 的 data 不合格：按其他错误处理，不回调 onGap', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    s.reply = (req) => ({ ch: 'rpc', id: req.id, error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 'x' } } });
    const order: string[] = [];
    const sub = c.subscribe('s1', 3, { onEvent: () => {}, onGap: () => order.push('gap'), onError: () => order.push('error') });
    await expect(sub.ready).rejects.toBeInstanceOf(RpcCallError);
    expect(order).toEqual(['error']);
    expect(sub.lastSeq).toBe(3);
  });

  test('其他错误交给 onError，ready 失败；订阅保持登记，重连后再试', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    s.reply = (req) => ({ ch: 'rpc', id: req.id, error: { code: 'AGENT_OFFLINE', message: 'offline' } });
    const errors: unknown[] = [];
    const sub = c.subscribe('s1', 0, { onEvent: () => {}, onError: (e) => errors.push(e) });
    await expect(sub.ready).rejects.toMatchObject({ code: 'AGENT_OFFLINE' });
    expect(errors).toHaveLength(1);
    s.reply = okReply;
    s.last().terminate();
    await waitUntil(() => (s.frames[1] ?? []).some((f) => f.method === 'session.subscribe'), 5000, 'retry');
  });

  test('没连上时订阅：连上后再发', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    const sub = c.subscribe('s1', 0, { onEvent: () => {} });
    await sub.ready;
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe')).toHaveLength(1);
  });

  test('close 后不再回调，也不再重新订阅', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const got: number[] = [];
    const sub = c.subscribe('s1', 0, { onEvent: (seq) => got.push(seq) });
    await sub.ready;
    sub.close();
    s.last().send(ev('s1', 1));
    s.last().terminate();
    await waitUntil(() => s.conns.length === 2 && c.connected, 5000, 'reconnect');
    await new Promise((r) => setTimeout(r, 100));
    expect(got).toEqual([]);
    expect(s.frames[1]!.filter((f) => f.method === 'session.subscribe')).toEqual([]);
  });
});

describe('流（p1b-files-and-streams 任务 9.3）', () => {
  const sendStream = (ws: WebSocket, frame: StreamFrame) => ws.send(encodeStreamFrame(frame), { binary: true });
  const downloads = (s: Server) => s.frames[0]!.filter((f) => f.method === 'fs.download');

  test('同时超过 8 个流：第 9 个在本地排队，前一个结束后才发出打开请求，流 ID 不和还没结束的重复', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.download' ? { ch: 'rpc', id: req.id, result: { size: 0, mtimeMs: 0 } } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const opened = Array.from({ length: MAX_STREAMS_PER_CONNECTION }, (_, i) => c.download(`/f${i}`));
    const handles = await Promise.all(opened);
    const ninth = c.download('/f9');
    await new Promise((r) => setTimeout(r, 100));
    expect(downloads(s)).toHaveLength(MAX_STREAMS_PER_CONNECTION);
    const ids = downloads(s).map((f) => f.params.streamId as number);
    expect(new Set(ids).size).toBe(MAX_STREAMS_PER_CONNECTION);
    // 第一个流结束
    sendStream(s.last(), streamEndFrame(ids[0]!, { bytes: 0 }));
    await expect(handles[0]!.result).resolves.toEqual({ bytes: 0 });
    await waitUntil(() => downloads(s).length === MAX_STREAMS_PER_CONNECTION + 1, 5000, 'ninth open request');
    const ninthReq = downloads(s)[MAX_STREAMS_PER_CONNECTION]!;
    expect(ninthReq.params.path).toBe('/f9');
    expect(ids.slice(1)).not.toContain(ninthReq.params.streamId);
    await expect(ninth).resolves.toMatchObject({ size: 0, mtimeMs: 0 });
  });

  test('打开超时：对这个流发 CANCEL，再以 timeout 失败；名额释放', async () => {
    const s = await startServer();
    s.reply = () => undefined; // 不回应
    const { c } = client(s, { rpcTimeoutMs: 200 });
    await c.waitConnected(5000);
    const err = await c.download('/slow').then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientError);
    expect((err as ClientError).kind).toBe('timeout');
    const id = downloads(s)[0]!.params.streamId as number;
    await waitUntil(() => s.streams[0]!.length > 0, 2000, 'cancel frame');
    expect(s.streams[0]).toEqual([{ op: 'cancel', streamId: id }]);
    // 名额已释放：再开 8 个都立即发出
    for (let i = 0; i < MAX_STREAMS_PER_CONNECTION; i++) void c.download(`/g${i}`).catch(() => {});
    await waitUntil(() => downloads(s).length === 1 + MAX_STREAMS_PER_CONNECTION, 2000, 'eight more open requests');
  });
});

describe('上传、执行和取消（p1b-files-and-streams 任务 9.3）', () => {
  const downloads = (s: Server) => s.frames[0]!.filter((f) => f.method === 'fs.download');
  const sendStream = (ws: WebSocket, frame: StreamFrame) => ws.send(encodeStreamFrame(frame), { binary: true });
  const dataBytes = (s: Server) =>
    s.streams[0]!.reduce((n, f) => n + (f?.op === 'data' ? f.data.byteLength : 0), 0);

  async function* chunks(total: number, size: number): AsyncGenerator<Uint8Array> {
    for (let off = 0; off < total; off += size) yield new Uint8Array(Math.min(size, total - off)).fill(off / size);
  }

  test('上传：等打开成功再发；按额度发，不超过 512 KiB 窗口；每块不超过 64 KiB；source 读完发 END；中转端的 END 给出结果', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.upload' ? { ch: 'rpc', id: req.id, result: {} } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const total = 1024 * 1024;
    const progress: number[] = [];
    const up = c.upload('/dst', chunks(total, 100 * 1024), { overwrite: true, onProgress: (n) => progress.push(n) });
    const req = await (async () => {
      await waitUntil(() => s.frames[0]!.some((f) => f.method === 'fs.upload'));
      return s.frames[0]!.find((f) => f.method === 'fs.upload');
    })();
    expect(req.params).toEqual({ path: '/dst', overwrite: true, streamId: req.params.streamId });
    const id = req.params.streamId as number;
    await waitUntil(() => dataBytes(s) === STREAM_WINDOW_BYTES, 5000, 'first window');
    await new Promise((r) => setTimeout(r, 100));
    // 没有额度：停在窗口上
    expect(dataBytes(s)).toBe(STREAM_WINDOW_BYTES);
    expect(s.streams[0]!.every((f) => f !== undefined && f.op === 'data' && f.streamId === id && f.data.byteLength <= STREAM_MAX_DATA_BYTES)).toBe(true);
    sendStream(s.last(), { op: 'credit', streamId: id, credit: STREAM_WINDOW_BYTES });
    await waitUntil(() => s.streams[0]!.some((f) => f?.op === 'end'), 5000, 'end frame');
    expect(dataBytes(s)).toBe(total);
    expect(s.streams[0]!.at(-1)).toEqual({ op: 'end', streamId: id, payload: new Uint8Array() });
    expect(progress.at(-1)).toBe(total);
    sendStream(s.last(), streamEndFrame(id, { bytes: total }));
    await expect(up.result).resolves.toEqual({ bytes: total });
  });

  test('上传打开失败：result 以 RpcCallError 失败，不发数据', async () => {
    const s = await startServer();
    s.reply = (req) =>
      req.method === 'fs.upload'
        ? { ch: 'rpc', id: req.id, error: { code: 'FS_FAILED', message: 'file operation failed', data: { reason: 'exists' } } }
        : undefined;
    const { c } = client(s);
    await c.waitConnected(5000);
    const up = c.upload('/dst', chunks(1000, 100));
    const err = await up.result.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RpcCallError);
    expect((err as RpcCallError).code).toBe('FS_FAILED');
    expect((err as RpcCallError).data).toEqual({ reason: 'exists' });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.streams[0]).toEqual([]);
  });

  test('上传的 source 抛错：发 CANCEL，result 以这个错误失败', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.upload' ? { ch: 'rpc', id: req.id, result: {} } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const boom = new Error('source broke');
    async function* broken(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(10);
      throw boom;
    }
    const up = c.upload('/dst', broken());
    await expect(up.result).rejects.toBe(boom);
    await waitUntil(() => s.streams[0]!.some((f) => f?.op === 'cancel'));
    expect(s.streams[0]!.map((f) => f?.op)).toEqual(['data', 'cancel']);
  });

  test('执行：DATA 交给 stdout、DATA_STDERR 交给 stderr，END 给出退出结果', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'exec.stream' ? { ch: 'rpc', id: req.id, result: {} } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const h = await c.execStream({ command: 'echo hi', timeoutMs: 1000 });
    const req = s.frames[0]!.find((f) => f.method === 'exec.stream');
    expect(req.params).toEqual({ command: 'echo hi', timeoutMs: 1000, streamId: req.params.streamId });
    const id = req.params.streamId as number;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    h.stdout.on('data', (d: Buffer) => out.push(d));
    h.stderr.on('data', (d: Buffer) => err.push(d));
    sendStream(s.last(), { op: 'data', streamId: id, data: Buffer.from('out1 ') });
    sendStream(s.last(), { op: 'data_stderr', streamId: id, data: Buffer.from('err1') });
    sendStream(s.last(), { op: 'data', streamId: id, data: Buffer.from('out2') });
    sendStream(s.last(), streamEndFrame(id, { exitCode: 3, signal: null, timedOut: false }));
    await expect(h.result).resolves.toEqual({ exitCode: 3, signal: null, timedOut: false });
    await waitUntil(() => h.stdout.readableEnded && h.stderr.readableEnded);
    expect(Buffer.concat(out).toString()).toBe('out1 out2');
    expect(Buffer.concat(err).toString()).toBe('err1');
  });

  test('下载流收到 DATA_STDERR：违规，发 CANCEL，result 以 bad_response 失败', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.download' ? { ch: 'rpc', id: req.id, result: { size: 1, mtimeMs: 0 } } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const h = await c.download('/x');
    const id = s.frames[0]!.find((f) => f.method === 'fs.download').params.streamId as number;
    sendStream(s.last(), { op: 'data_stderr', streamId: id, data: Buffer.from('x') });
    await expect(h.result).rejects.toMatchObject({ kind: 'bad_response' });
    await waitUntil(() => s.streams[0]!.length > 0);
    expect(s.streams[0]).toEqual([{ op: 'cancel', streamId: id }]);
  });

  test('ERROR 帧：result 以 RpcCallError 失败，带错误码和 data', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.download' ? { ch: 'rpc', id: req.id, result: { size: 1, mtimeMs: 0 } } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const h = await c.download('/x');
    const id = s.frames[0]!.find((f) => f.method === 'fs.download').params.streamId as number;
    sendStream(s.last(), streamErrorFrame(id, { code: 'FS_FAILED', message: 'file operation failed', data: { reason: 'other' } }));
    const err = await h.result.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RpcCallError);
    expect(err).toMatchObject({ code: 'FS_FAILED', data: { reason: 'other' } });
  });

  test('打开结果、DATA、END 在同一批里到达：外层照常完成，数据和结果都在', async () => {
    const s = await startServer();
    s.reply = (req, ws) => {
      if (req.method !== 'fs.download') return undefined;
      // 结果和流帧一起写出，使用端很可能在同一次读取里收到
      ws.send(JSON.stringify({ ch: 'rpc', id: req.id, result: { size: 3, mtimeMs: 7 } }));
      sendStream(ws, { op: 'data', streamId: req.params.streamId, data: Buffer.from('abc') });
      sendStream(ws, streamEndFrame(req.params.streamId, { bytes: 3 }));
      return undefined;
    };
    const { c } = client(s);
    await c.waitConnected(5000);
    const h = await c.download('/x');
    expect(h).toMatchObject({ size: 3, mtimeMs: 7 });
    const parts: Buffer[] = [];
    for await (const d of h.data) parts.push(d as Buffer);
    expect(Buffer.concat(parts).toString()).toBe('abc');
    await expect(h.result).resolves.toEqual({ bytes: 3 });
  });

  test('cancel()：已打开的流发 CANCEL，result 立即以 cancelled 失败；之后的数据丢弃；终止帧到了才释放名额', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.download' ? { ch: 'rpc', id: req.id, result: { size: 1, mtimeMs: 0 } } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const handles = await Promise.all(Array.from({ length: MAX_STREAMS_PER_CONNECTION }, (_, i) => c.download(`/f${i}`)));
    const ids = downloads(s).map((f) => f.params.streamId as number);
    handles[0]!.cancel();
    await expect(handles[0]!.result).rejects.toMatchObject({ kind: 'cancelled' });
    await waitUntil(() => s.streams[0]!.length > 0);
    expect(s.streams[0]).toEqual([{ op: 'cancel', streamId: ids[0] }]);
    // 名额还没释放：第 9 个排队
    const ninth = c.download('/f9');
    sendStream(s.last(), { op: 'data', streamId: ids[0]!, data: Buffer.from('late') });
    await new Promise((r) => setTimeout(r, 100));
    expect(downloads(s)).toHaveLength(MAX_STREAMS_PER_CONNECTION);
    // 中转端回 ERROR CANCELLED：释放，第 9 个发出
    sendStream(s.last(), streamErrorFrame(ids[0]!, { code: 'CANCELLED', message: 'stream cancelled' }));
    await waitUntil(() => downloads(s).length === MAX_STREAMS_PER_CONNECTION + 1);
    await expect(ninth).resolves.toMatchObject({ size: 1 });
    expect(c.connected).toBe(true);
  });

  test('cancel()：排队中的流直接移出队列，外层以 cancelled 失败，不发打开请求', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.upload' ? { ch: 'rpc', id: req.id, result: {} } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const never = (async function* (): AsyncGenerator<Uint8Array> {
      await new Promise(() => {});
    })();
    for (let i = 0; i < MAX_STREAMS_PER_CONNECTION; i++) c.upload(`/u${i}`, never);
    const queued = c.upload('/queued', chunks(10, 10));
    queued.cancel();
    await expect(queued.result).rejects.toMatchObject({ kind: 'cancelled' });
    await new Promise((r) => setTimeout(r, 100));
    expect(s.frames[0]!.filter((f) => f.method === 'fs.upload')).toHaveLength(MAX_STREAMS_PER_CONNECTION);
  });

  test('closed：cancel() 之后要等终止帧到了才完成；正常结束、排队中被取消、连接断开时也完成', async () => {
    const s = await startServer();
    s.reply = (req) =>
      req.method === 'fs.download' || req.method === 'exec.stream' ? { ch: 'rpc', id: req.id, result: { size: 1, mtimeMs: 0 } } : undefined;
    const { c } = client(s);
    await c.waitConnected(5000);
    const settled = (p: Promise<void>) => {
      const box = { done: false };
      void p.then(() => (box.done = true));
      return box;
    };
    const handles = await Promise.all(Array.from({ length: MAX_STREAMS_PER_CONNECTION }, (_, i) => c.download(`/f${i}`)));
    const ids = downloads(s).map((f) => f.params.streamId as number);
    // 取消：result 立即失败，closed 等中转端的 ERROR
    const first = settled(handles[0]!.closed);
    handles[0]!.cancel();
    await expect(handles[0]!.result).rejects.toMatchObject({ kind: 'cancelled' });
    await new Promise((r) => setTimeout(r, 100));
    expect(first.done).toBe(false);
    sendStream(s.last(), streamErrorFrame(ids[0]!, { code: 'CANCELLED', message: 'stream cancelled' }));
    await handles[0]!.closed;
    // 正常结束：END 到了就完成
    sendStream(s.last(), { op: 'end', streamId: ids[1]!, payload: Buffer.from(JSON.stringify({ bytes: 0 })) });
    await handles[1]!.closed;
    await expect(handles[1]!.result).resolves.toEqual({ bytes: 0 });
    // 名额占满后排队中的被取消：立即完成（上传没有外层 Promise，可以在排队时拿到 handle）
    await Promise.all([c.download('/g1'), c.download('/g2')]);
    const queued = c.upload('/queued', chunks(10, 10));
    queued.cancel();
    await queued.closed;
    // 连接断开：其余的都完成
    const rest = handles.slice(2);
    s.last().terminate();
    await Promise.all(rest.map((h) => h.closed));
  });

  test('连接断开：未结束的流和排队中的流以 disconnected 失败；重连后流 ID 从 1 起', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.download' ? { ch: 'rpc', id: req.id, result: { size: 1, mtimeMs: 0 } } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const handles = await Promise.all(Array.from({ length: MAX_STREAMS_PER_CONNECTION }, (_, i) => c.download(`/f${i}`)));
    const ninth = c.download('/f9');
    s.last().terminate();
    for (const h of handles) await expect(h.result).rejects.toMatchObject({ kind: 'disconnected' });
    await expect(ninth).rejects.toMatchObject({ kind: 'disconnected' });
    await waitUntil(() => s.conns.length === 2 && c.connected, 5000, 'reconnect');
    await c.download('/again');
    expect(s.frames[1]!.find((f) => f.method === 'fs.download').params.streamId).toBe(1);
  });
});

describe('subscription_lost（p1b-files-and-streams 任务 9.3）', () => {
  test('收到 subscription_lost：先回调 onGap，再以 oldestSeq - 1 重新订阅', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const got: number[] = [];
    const gaps: number[] = [];
    const sub = c.subscribe('s1', 0, { onEvent: (seq) => got.push(seq), onGap: (o) => gaps.push(o) });
    await sub.ready;
    for (let seq = 1; seq <= 3; seq++) s.last().send(ev('s1', seq));
    await waitUntil(() => got.length === 3);
    s.last().send(JSON.stringify({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 10 }));
    await waitUntil(() => s.frames[0]!.filter((f) => f.method === 'session.subscribe').length === 2);
    expect(gaps).toEqual([10]);
    expect(sub.lastSeq).toBe(9);
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe').map((f) => f.params)).toEqual([
      { sid: 's1', afterSeq: 0 },
      { sid: 's1', afterSeq: 9 },
    ]);
    // 之后的事件照常交出
    s.last().send(ev('s1', 10));
    await waitUntil(() => got.length === 4);
    expect(got).toEqual([1, 2, 3, 10]);
  });

  test('subscription_lost（120）后重新订阅返回 STREAM_GAP（150）：onGap 依次收到 120、150，afterSeq 依次 119、149，之后的事件照常交出（p1b-followups 决策 3）', async () => {
    const s = await startServer();
    s.reply = (req) => {
      if (req.method !== 'session.subscribe') return undefined;
      return req.params.afterSeq === 119
        ? { ch: 'rpc', id: req.id, error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 150 } } }
        : { ch: 'rpc', id: req.id, result: {} };
    };
    const { c } = client(s);
    await c.waitConnected(5000);
    const got: number[] = [];
    const order: string[] = [];
    const sub = c.subscribe('s1', 0, {
      onEvent: (seq) => got.push(seq),
      onGap: (o) => order.push(`gap ${o}`),
      onError: () => order.push('error'),
    });
    await sub.ready;
    for (let seq = 1; seq <= 3; seq++) s.last().send(ev('s1', seq));
    await waitUntil(() => got.length === 3);
    s.last().send(JSON.stringify({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 120 }));
    await waitUntil(() => s.frames[0]!.filter((f) => f.method === 'session.subscribe').length === 3);
    await waitUntil(() => order.length === 2);
    expect(order).toEqual(['gap 120', 'gap 150']);
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe').map((f) => f.params.afterSeq)).toEqual([0, 119, 149]);
    s.last().send(ev('s1', 150));
    await waitUntil(() => got.length === 4);
    expect(got).toEqual([1, 2, 3, 150]);
    expect(sub.lastSeq).toBe(150);
    expect(order).toEqual(['gap 120', 'gap 150']);
  });

  test('收到 subscription_lost 时已经收到了 oldestSeq - 1 及之后的事件：不报缺口、不调低 lastSeq，以当前 lastSeq 再订阅', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const gaps: number[] = [];
    const sub = c.subscribe('s1', 0, { onEvent: () => {}, onGap: (o) => gaps.push(o) });
    await sub.ready;
    for (let seq = 1; seq <= 5; seq++) s.last().send(ev('s1', seq));
    await waitUntil(() => sub.lastSeq === 5);
    s.last().send(JSON.stringify({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 4 }));
    await waitUntil(() => s.frames[0]!.filter((f) => f.method === 'session.subscribe').length === 2);
    expect(gaps).toEqual([]);
    expect(sub.lastSeq).toBe(5);
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe').at(-1).params).toEqual({ sid: 's1', afterSeq: 5 });
  });

  test('没有这个 sid 的订阅、或订阅已关闭：忽略，不发请求', async () => {
    const s = await startServer();
    s.reply = okReply;
    const { c } = client(s);
    await c.waitConnected(5000);
    const sub = c.subscribe('s1', 0, { onEvent: () => {} });
    await sub.ready;
    sub.close();
    s.last().send(JSON.stringify({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 4 }));
    s.last().send(JSON.stringify({ ch: 'ctl', type: 'subscription_lost', sid: 'other', oldestSeq: 4 }));
    await new Promise((r) => setTimeout(r, 100));
    expect(s.frames[0]!.filter((f) => f.method === 'session.subscribe')).toHaveLength(1);
    expect(c.connected).toBe(true);
  });
});

describe('流：统一审查第 1 轮补的分支（p1b-files-and-streams 任务 11.2）', () => {
  const sendStream = (ws: WebSocket, frame: StreamFrame) => ws.send(encodeStreamFrame(frame), { binary: true });
  const opens = (s: Server, method: string) => s.frames[0]!.filter((f) => f.method === method);
  const rpcError = (id: string) => ({ ch: 'rpc', id, error: { code: 'FS_FAILED', message: 'file operation failed', data: { reason: 'not_found' } } });
  async function* bytes(total: number): AsyncGenerator<Uint8Array> {
    yield new Uint8Array(total);
  }

  // S-client-1：打开中先收到违规帧或终止帧，之后打开的 RPC 失败：外层以 RPC 的错误失败，名额释放
  const early: Array<[string, (id: number) => StreamFrame]> = [
    ['违规的 CREDIT', (id) => ({ op: 'credit', streamId: id, credit: 10 })],
    ['ERROR', (id) => streamErrorFrame(id, { code: 'FS_FAILED', message: 'file operation failed', data: { reason: 'other' } })],
    ['END', (id) => streamEndFrame(id, { bytes: 0 })],
  ];
  for (const [what, frame] of early) {
    test(`打开中先收到${what}，打开的 RPC 随后失败：外层以 RPC 的错误失败，名额释放`, async () => {
      const s = await startServer();
      const { c } = client(s);
      await c.waitConnected(5000);
      const p = c.download('/f');
      const outcome = p.then(
        () => 'resolved',
        (e: unknown) => e,
      );
      await waitUntil(() => opens(s, 'fs.download').length === 1);
      const req = opens(s, 'fs.download')[0]!;
      sendStream(s.last(), frame(req.params.streamId));
      // 前提：违规的 CREDIT 确实被当作违规（发了 CANCEL），不是被悄悄忽略（统一审查第 2 轮 F2-client-5）
      if (what === '违规的 CREDIT') await waitUntil(() => s.streams[0]!.some((f) => f?.op === 'cancel' && f.streamId === req.params.streamId), 2000, 'cancel for the violation');
      await new Promise((r) => setTimeout(r, 50));
      s.last().send(JSON.stringify(rpcError(req.id)));
      const err = await outcome;
      expect(err).toBeInstanceOf(RpcCallError);
      expect((err as RpcCallError).code).toBe('FS_FAILED');
      // 名额释放：再开 8 个都立即发出
      for (let i = 0; i < MAX_STREAMS_PER_CONNECTION; i++) void c.download(`/g${i}`).catch(() => {});
      await waitUntil(() => opens(s, 'fs.download').length === 1 + MAX_STREAMS_PER_CONNECTION, 2000, 'eight more open requests');
    });
  }

  test('打开的结果不合格：外层以 bad_response 失败，对这个流发 CANCEL，终止帧到了才释放名额（F-client-1）', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.download' && req.params.path === '/bad' ? { ch: 'rpc', id: req.id, result: { size: 'x' } } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const p = c.download('/bad');
    await expect(p).rejects.toMatchObject({ kind: 'bad_response' });
    const id = opens(s, 'fs.download')[0]!.params.streamId as number;
    await waitUntil(() => s.streams[0]!.length > 0);
    expect(s.streams[0]).toEqual([{ op: 'cancel', streamId: id }]);
    // 名额还占着：再开 8 个只发出 7 个
    for (let i = 0; i < MAX_STREAMS_PER_CONNECTION; i++) void c.download(`/g${i}`).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    expect(opens(s, 'fs.download')).toHaveLength(MAX_STREAMS_PER_CONNECTION);
    sendStream(s.last(), streamErrorFrame(id, { code: 'CANCELLED', message: 'stream cancelled' }));
    await waitUntil(() => opens(s, 'fs.download').length === 1 + MAX_STREAMS_PER_CONNECTION, 2000, 'last open request');
  });

  test('上传流收到 DATA：违规，发 CANCEL，result 以 bad_response 失败', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.upload' ? { ch: 'rpc', id: req.id, result: {} } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const never = (async function* (): AsyncGenerator<Uint8Array> {
      await new Promise(() => {});
    })();
    const h = c.upload('/u', never);
    await waitUntil(() => opens(s, 'fs.upload').length === 1);
    const id = opens(s, 'fs.upload')[0]!.params.streamId as number;
    await new Promise((r) => setTimeout(r, 50));
    sendStream(s.last(), { op: 'data', streamId: id, data: Buffer.from('x') });
    await expect(h.result).rejects.toMatchObject({ kind: 'bad_response' });
    await waitUntil(() => s.streams[0]!.some((f) => f?.op === 'cancel'));
    expect(s.streams[0]!.filter((f) => f?.op === 'cancel')).toEqual([{ op: 'cancel', streamId: id }]);
  });

  test('上传流收到的额度合计超过已发的字节：违规，发 CANCEL，result 以 bad_response 失败', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.upload' ? { ch: 'rpc', id: req.id, result: {} } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const src = (async function* (): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(100);
      await gate;
    })();
    const h = c.upload('/u', src);
    await waitUntil(() => s.streams[0]!.some((f) => f?.op === 'data'));
    const id = opens(s, 'fs.upload')[0]!.params.streamId as number;
    // 合计 100 不违规，再补 1 就超过已发的 100
    sendStream(s.last(), { op: 'credit', streamId: id, credit: 100 });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.streams[0]!.some((f) => f?.op === 'cancel')).toBe(false);
    sendStream(s.last(), { op: 'credit', streamId: id, credit: 1 });
    await expect(h.result).rejects.toMatchObject({ kind: 'bad_response' });
    await waitUntil(() => s.streams[0]!.some((f) => f?.op === 'cancel'));
    release();
  });

  test('ERROR 的载荷不合格：违规，发 CANCEL，result 以 bad_response 失败', async () => {
    const s = await startServer();
    s.reply = (req) => (req.method === 'fs.download' ? { ch: 'rpc', id: req.id, result: { size: 1, mtimeMs: 0 } } : undefined);
    const { c } = client(s);
    await c.waitConnected(5000);
    const h = await c.download('/f');
    const id = opens(s, 'fs.download')[0]!.params.streamId as number;
    sendStream(s.last(), { op: 'error', streamId: id, payload: Buffer.from('{"code":"NOT_A_CODE"') });
    await expect(h.result).rejects.toMatchObject({ kind: 'bad_response' });
    await waitUntil(() => s.streams[0]!.length > 0);
    expect(s.streams[0]).toEqual([{ op: 'cancel', streamId: id }]);
  });

  test('上传在打开中被取消：打开成功后才发 CANCEL，不发数据；终止帧到了才释放名额', async () => {
    const s = await startServer();
    const { c } = client(s);
    await c.waitConnected(5000);
    const h = c.upload('/u', bytes(10));
    await waitUntil(() => opens(s, 'fs.upload').length === 1);
    const req = opens(s, 'fs.upload')[0]!;
    h.cancel();
    await expect(h.result).rejects.toMatchObject({ kind: 'cancelled' });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.streams[0]).toEqual([]);
    s.last().send(JSON.stringify({ ch: 'rpc', id: req.id, result: {} }));
    await waitUntil(() => s.streams[0]!.length > 0);
    expect(s.streams[0]).toEqual([{ op: 'cancel', streamId: req.params.streamId }]);
    let closed = false;
    void h.closed.then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(closed).toBe(false);
    sendStream(s.last(), streamErrorFrame(req.params.streamId, { code: 'CANCELLED', message: 'stream cancelled' }));
    await h.closed;
  });
});
