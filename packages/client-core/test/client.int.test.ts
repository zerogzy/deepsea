// client-core 的测试（tasks 9.2）：连一个测试自己写的假管理端（真实 WSS、测试 CA），由测试控制它发什么帧。
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FORWARDED_FRAME_MAX_BYTES } from '@moor/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../manager/src/tls.ts';
import { ClientError, RpcCallError, createClient } from '../src/client.ts';
import type { ClientStatus, MoorClient } from '../src/client.ts';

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
  /** 握手时回的状态码；undefined 表示升级。 */
  reject: number | undefined;
  /** 自动应答：收到请求时调用，返回要回的帧（或 undefined 不回）。 */
  reply: ((req: any, conn: WebSocket) => object | undefined) | undefined;
  last(): WebSocket;
}

async function startServer(): Promise<Server> {
  const ca = await generateCa({ commonName: 'Moor Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const httpsServer = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const s: Server = {
    port: 0,
    ca: ca.certPem,
    handshakes: [],
    conns: [],
    frames: [],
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
      s.conns.push(ws);
      s.frames.push(frames);
      ws.on('message', (data) => {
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

function client(s: Server, extra: Partial<Parameters<typeof createClient>[0]> = {}): { c: MoorClient; statuses: ClientStatus[] } {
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
    const item = { sid: 'a', state: 'idle', lastSeq: 0, claudeSessionId: '00000000-0000-4000-8000-000000000001', pending: 0 };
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
