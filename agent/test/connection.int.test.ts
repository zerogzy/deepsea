// 中转端连接的细节（tasks 5.2）：用一个最小的 WSS 服务器扮演管理端，直接给中转端发帧。
// 非法帧后连接保持、方法异常回 INTERNAL 且不含异常内容、RpcFailure 原样回、响应和事件的大小上限。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { MAX_FRAME_BYTES, rpcError } from '@moor/protocol';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { generateCa, issueServerCert } from '../../manager/src/tls.ts';
import { RpcFailure, SEND_BUFFER_LIMIT_BYTES, startAgentConnection } from '../src/connection.ts';
import type { AgentConnection, AgentConnectionOptions } from '../src/connection.ts';
import { REPLAY_PAUSE_BYTES, SessionEvents } from '../src/events.ts';

let ca: { certPem: string; keyPem: string };
let cert: { certPem: string; keyPem: string };
beforeAll(async () => {
  ca = await generateCa();
  cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
});

const FAKE_TOKEN = 'FAKE-AGENT-TOKEN-xyz';

interface FakeManager {
  port: number;
  /** 下一条来自中转端的连接。 */
  nextSocket(): Promise<WebSocket>;
  headers: Array<string | undefined>;
  close(): Promise<void>;
}

async function fakeManager(): Promise<FakeManager> {
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server });
  const headers: Array<string | undefined> = [];
  const queue: WebSocket[] = [];
  const waiters: Array<(ws: WebSocket) => void> = [];
  wss.on('connection', (ws, req) => {
    headers.push(req.headers.authorization);
    const w = waiters.shift();
    if (w !== undefined) w(ws);
    else queue.push(ws);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    headers,
    nextSocket: () => new Promise((r) => (queue.length > 0 ? r(queue.shift()!) : waiters.push(r))),
    async close() {
      for (const c of wss.clients) c.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function nextFrame(ws: WebSocket, timeoutMs = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no frame')), timeoutMs);
    ws.once('message', (d) => {
      clearTimeout(t);
      resolve(JSON.parse(d.toString()));
    });
  });
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(over: Partial<AgentConnectionOptions> = {}) {
  const mgr = await fakeManager();
  cleanups.push(() => mgr.close());
  const logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
  const logger = {
    info: (event: string, fields?: Record<string, unknown>) => logs.push({ level: 'info', event, fields }),
    warn: (event: string, fields?: Record<string, unknown>) => logs.push({ level: 'warn', event, fields }),
    error: (event: string, fields?: Record<string, unknown>) => logs.push({ level: 'error', event, fields }),
  };
  const conn: AgentConnection = startAgentConnection({
    url: `wss://localhost:${mgr.port}/agent`,
    ca: ca.certPem,
    token: FAKE_TOKEN,
    handlers: { 'session.list': () => ({ sessions: [] }) },
    backoff: { initialMs: 20, maxMs: 100, jitter: 0 },
    logger,
    ...over,
  });
  cleanups.push(() => conn.close());
  const ws = await mgr.nextSocket();
  return { mgr, conn, ws, logs };
}

const req = (id: string, method: string, params: unknown = {}, cid = 'c1') => JSON.stringify({ ch: 'rpc', id, method, params, cid });

describe('握手', () => {
  test('带 Bearer token 连上，只接受 wss 地址', async () => {
    const { mgr, conn } = await setup();
    expect(mgr.headers).toEqual([`Bearer ${FAKE_TOKEN}`]);
    await expect.poll(() => conn.connected).toBe(true);
    expect(() => startAgentConnection({ url: `ws://localhost:${mgr.port}/agent`, ca: ca.certPem, token: 'x', handlers: {} })).toThrow();
  });
});

describe('非法帧后连接保持', () => {
  test.each([
    ['不是 JSON', '{'],
    ['不是对象', '[1]'],
    ['未知通道', '{"ch":"session","sid":"s","seq":1,"msg":{}}'],
    ['缺 cid 的请求以外的 id 不合法', '{"ch":"rpc","id":"a\\nb","method":"session.list","params":{},"cid":"c1"}'],
  ])('%s：丢弃，之后的合法请求照常响应', async (_n, raw) => {
    const { ws, logs } = await setup();
    ws.send(raw);
    ws.send(req('r1', 'session.list'));
    expect(await nextFrame(ws)).toEqual({ ch: 'rpc', id: 'r1', result: { sessions: [] } });
    expect(logs.some((l) => l.event === 'frame_dropped')).toBe(true);
  });

  test('不符合流帧格式的二进制消息丢弃（JSON 原样作为二进制发送），连接保持', async () => {
    const { ws } = await setup();
    ws.send(Buffer.from('{"ch":"rpc"}'), { binary: true });
    ws.send(req('r1', 'session.list'));
    expect((await nextFrame(ws)).id).toBe('r1');
  });

  test('带 id 的非法请求回 BAD_REQUEST、UNKNOWN_METHOD，缺 cid 的回 BAD_REQUEST', async () => {
    const { ws } = await setup();
    ws.send(req('r1', 'session.subscribe', { sid: 's' }));
    expect((await nextFrame(ws)).error.code).toBe('BAD_REQUEST');
    ws.send(req('r2', 'nope'));
    expect((await nextFrame(ws)).error.code).toBe('UNKNOWN_METHOD');
    ws.send(JSON.stringify({ ch: 'rpc', id: 'r3', method: 'session.list', params: {} }));
    expect((await nextFrame(ws)).error.code).toBe('BAD_REQUEST');
  });
});

describe('方法处理', () => {
  const SECRET_PATH = '/home/moor/.claude/.credentials.json';
  const boom = () => {
    const err = new Error(`EACCES: open '${SECRET_PATH}' token=FAKE-LEAK`);
    err.stack = `Error: ${err.message}\n    at handler (${SECRET_PATH}:3:9)`;
    return err;
  };

  test('抛出带路径和堆栈的异常：回 INTERNAL，响应和日志里都没有这些内容，连接保持', async () => {
    const { ws, logs, conn } = await setup({
      handlers: {
        'session.list': () => {
          throw boom();
        },
        exec: async () => Promise.reject(boom()),
      },
    });
    ws.send(req('r1', 'session.list'));
    const out = await nextFrame(ws);
    expect(out).toEqual({ ch: 'rpc', id: 'r1', error: { code: 'INTERNAL', message: 'internal error' } });
    ws.send(req('r2', 'exec', { command: 'id' }));
    const out2 = await nextFrame(ws);
    expect(out2.error.code).toBe('INTERNAL');
    const all = JSON.stringify([out, out2, logs]);
    expect(all).not.toContain(SECRET_PATH);
    expect(all).not.toContain('FAKE-LEAK');
    expect(all).not.toContain('at handler');
    expect(logs.find((l) => l.event === 'internal_error')?.fields).toMatchObject({ method: 'session.list', errorName: 'Error' });
    expect(conn.connected).toBe(true);
  });

  test('RpcFailure 原样回错误码、message 和 data', async () => {
    const { ws } = await setup({
      handlers: { 'session.subscribe': () => Promise.reject(new RpcFailure(rpcError('STREAM_GAP', 'gap', { oldestSeq: 5 }))) },
    });
    ws.send(req('r1', 'session.subscribe', { sid: 's', afterSeq: 0 }));
    expect(await nextFrame(ws)).toEqual({ ch: 'rpc', id: 'r1', error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 5 } } });
  });

  test('没有对应处理函数、或返回 undefined 时回 INTERNAL', async () => {
    const { ws } = await setup({ handlers: { 'session.close': () => undefined as never } });
    ws.send(req('r1', 'session.list'));
    expect((await nextFrame(ws)).error.code).toBe('INTERNAL');
    ws.send(req('r2', 'session.close', { sid: 's' }));
    expect((await nextFrame(ws)).error.code).toBe('INTERNAL');
  });

  test('处理函数拿到 cid 和去掉多余字段后的参数', async () => {
    let seen: unknown;
    const { ws } = await setup({
      handlers: {
        'session.close': (params, ctx) => {
          seen = { params, ctx };
          return {};
        },
      },
    });
    ws.send(req('r1', 'session.close', { sid: 's1', extra: 1 }, 'c42'));
    await nextFrame(ws);
    expect(seen).toEqual({ params: { sid: 's1' }, ctx: { cid: 'c42' } });
  });

  test('响应编码后超过 MAX_FRAME_BYTES 时改回 INTERNAL', async () => {
    const { ws } = await setup({ handlers: { 'session.list': () => ({ sessions: [], pad: 'x'.repeat(MAX_FRAME_BYTES) }) as never } });
    ws.send(req('r1', 'session.list'));
    expect((await nextFrame(ws)).error.code).toBe('INTERNAL');
  });

  test('并发的请求按完成顺序响应', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { ws } = await setup({
      handlers: {
        'session.list': async () => {
          await gate;
          return { sessions: [] };
        },
        'session.close': () => ({}),
      },
    });
    ws.send(req('slow', 'session.list'));
    ws.send(req('fast', 'session.close', { sid: 's' }));
    expect((await nextFrame(ws)).id).toBe('fast');
    release();
    expect((await nextFrame(ws)).id).toBe('slow');
  });
});

describe('client_gone 和事件', () => {
  test('收到 client_gone 时回调 cid', async () => {
    const gone: string[] = [];
    const { ws } = await setup({ onClientGone: (cid) => gone.push(cid) });
    ws.send(JSON.stringify({ ch: 'ctl', type: 'client_gone', cid: 'c7' }));
    await expect.poll(() => gone).toEqual(['c7']);
  });

  test('client_flow 不当作 client_gone', async () => {
    const gone: string[] = [];
    const { ws } = await setup({ onClientGone: (cid) => gone.push(cid) });
    ws.send(JSON.stringify({ ch: 'ctl', type: 'client_flow', cid: 'c8', paused: true }));
    ws.send(JSON.stringify({ ch: 'ctl', type: 'client_gone', cid: 'c9' }));
    await expect.poll(() => gone).toEqual(['c9']);
  });

  test('sendEvent：连上时发出；编码后超过 MAX_FRAME_BYTES 的不发，返回 false', async () => {
    const { ws, conn } = await setup();
    await expect.poll(() => conn.connected).toBe(true);
    expect(conn.sendEvent({ ch: 'session', sid: 's', seq: 1, msg: { a: 1 }, cid: 'c1' })).toBe(true);
    expect(await nextFrame(ws)).toEqual({ ch: 'session', sid: 's', seq: 1, msg: { a: 1 }, cid: 'c1' });
    expect(conn.sendEvent({ ch: 'session', sid: 's', seq: 2, msg: { pad: 'x'.repeat(MAX_FRAME_BYTES) }, cid: 'c1' })).toBe(false);
  });

  test('断开后 sendEvent 返回 false，之后按退避重连', async () => {
    const { mgr, ws, conn } = await setup();
    ws.terminate();
    await expect.poll(() => conn.connected).toBe(false);
    expect(conn.sendEvent({ ch: 'session', sid: 's', seq: 1, msg: {}, cid: 'c1' })).toBe(false);
    await mgr.nextSocket();
    await expect.poll(() => conn.connected).toBe(true);
  });

  test('close 之后不再重连', async () => {
    const { mgr, conn } = await setup();
    await conn.close();
    await new Promise((r) => setTimeout(r, 300));
    expect(mgr.headers).toHaveLength(1);
  });
});

describe('发送积压（design.md 决策 9 资源的最小防护）', () => {
  // 管理端停止读取：TLS socket 暂停后内核缓冲写满，中转端的积压只能留在自己内存里。
  const stopReading = (ws: WebSocket) => (ws as unknown as { _socket: { pause(): void } })._socket.pause();
  const PAD = 'x'.repeat(1024 * 1024);

  test('管理端不读数据时，积压超过 2 × MAX_FRAME_BYTES 就断开，不再增长；之后重连', async () => {
    expect(SEND_BUFFER_LIMIT_BYTES).toBe(2 * MAX_FRAME_BYTES);
    const { mgr, ws, conn, logs } = await setup();
    await expect.poll(() => conn.connected).toBe(true);
    stopReading(ws);
    let sent = 0;
    let refused = false;
    // 积压上限 32 MiB，内核缓冲远小于 64 MiB：发不到 96 条就会被拒。
    for (let i = 0; i < 96; i++) {
      if (!conn.sendEvent({ ch: 'session', sid: 's', seq: i + 1, msg: { pad: PAD }, cid: 'c1' })) {
        refused = true;
        break;
      }
      sent++;
    }
    expect(refused).toBe(true);
    expect(sent).toBeGreaterThanOrEqual(31);
    expect(logs.some((l) => l.event === 'send_buffer_full' && l.level === 'warn')).toBe(true);
    // 日志字段里没有帧内容
    expect(JSON.stringify(logs)).not.toContain('xxxx');
    // 断开后一律不发，随后照常重连
    expect(conn.sendEvent({ ch: 'session', sid: 's', seq: 999, msg: {}, cid: 'c1' })).toBe(false);
    const second = await mgr.nextSocket();
    expect(logs.some((l) => l.event === 'disconnected')).toBe(true);
    await expect.poll(() => conn.connected).toBe(true);
    // 新连接上正常收发
    expect(conn.sendEvent({ ch: 'session', sid: 's', seq: 1000, msg: { a: 1 }, cid: 'c1' })).toBe(true);
    expect((await nextFrame(second)).seq).toBe(1000);
  });

  test('响应同样受积压上限约束', async () => {
    const big = { pad: PAD };
    const { mgr, ws, conn, logs } = await setup({ handlers: { 'session.list': () => big as never } });
    await expect.poll(() => conn.connected).toBe(true);
    stopReading(ws);
    for (let i = 0; i < 96; i++) ws.send(req(`r${i}`, 'session.list'));
    await expect.poll(() => logs.some((l) => l.event === 'send_buffer_full'), { timeout: 5000 }).toBe(true);
    await mgr.nextSocket();
    await expect.poll(() => conn.connected).toBe(true);
  });

  test('管理端正常读取时，连续发出远超上限总量的事件不会断开', async () => {
    const { ws, conn, logs } = await setup();
    await expect.poll(() => conn.connected).toBe(true);
    let received = 0;
    ws.on('message', () => received++);
    for (let round = 0; round < 8; round++) {
      for (let i = 0; i < 16; i++) expect(conn.sendEvent({ ch: 'session', sid: 's', seq: round * 16 + i + 1, msg: { pad: PAD }, cid: 'c1' })).toBe(true);
      await expect.poll(() => received, { timeout: 10000 }).toBe((round + 1) * 16);
    }
    expect(logs.some((l) => l.event === 'send_buffer_full')).toBe(false);
  });
});

// design.md 决策 9：补发按发送积压分批，补发量远超积压上限也不断线（统一审查第 2 轮安全-1、功能-1）。
describe('补发按积压分批', () => {
  const stopReading = (ws: WebSocket) => (ws as unknown as { _socket: { pause(): void; resume(): void } })._socket;
  const PAD = 'x'.repeat(1024 * 1024);
  const TOTAL = 80; // 约 80 MiB，远超 2 × MAX_FRAME_BYTES

  async function filled() {
    const { mgr, ws, conn, logs } = await setup();
    await expect.poll(() => conn.connected).toBe(true);
    const events = new SessionEvents('s1', 1000, (e) => conn.sendEvent(e), () => conn.bufferedAmount);
    for (let i = 0; i < TOTAL; i++) events.publish({ i, pad: PAD });
    const seqs: number[] = [];
    ws.on('message', (d) => seqs.push(JSON.parse(d.toString()).seq));
    return { mgr, ws, conn, logs, events, seqs };
  }

  test('管理端正常读取：补发量远超上限也不断线，事件全部按序到达，订阅随后转为实时', async () => {
    expect(TOTAL * PAD.length).toBeGreaterThan(SEND_BUFFER_LIMIT_BYTES * 2);
    const { mgr, conn, logs, events, seqs } = await filled();
    let peak = 0;
    const sampler = setInterval(() => (peak = Math.max(peak, conn.bufferedAmount)), 1);
    try {
      await events.subscribe('c1', 0);
    } finally {
      clearInterval(sampler);
    }
    events.publish({ live: true });
    const expected = Array.from({ length: TOTAL + 1 }, (_, i) => i + 1);
    await expect.poll(() => seqs, { timeout: 30_000 }).toEqual(expected);
    expect(logs.some((l) => l.event === 'send_buffer_full' || l.event === 'disconnected')).toBe(false);
    expect(mgr.headers).toHaveLength(1);
    // 补发造成的积压不超过 REPLAY_PAUSE_BYTES 加一帧
    expect(peak).toBeLessThanOrEqual(REPLAY_PAUSE_BYTES + PAD.length + 1024);
  }, 60_000);

  test('管理端暂停读取：补发停下等待，不断线；恢复读取后补完', async () => {
    const { mgr, ws, conn, logs, events, seqs } = await filled();
    const sock = stopReading(ws);
    sock.pause();
    const p = events.subscribe('c1', 0);
    await new Promise((r) => setTimeout(r, 500));
    expect(conn.bufferedAmount).toBeGreaterThanOrEqual(REPLAY_PAUSE_BYTES);
    expect(conn.bufferedAmount).toBeLessThanOrEqual(REPLAY_PAUSE_BYTES + PAD.length + 1024);
    expect(conn.connected).toBe(true);
    sock.resume();
    await p;
    await expect.poll(() => seqs.length, { timeout: 30_000 }).toBe(TOTAL);
    expect(seqs).toEqual(Array.from({ length: TOTAL }, (_, i) => i + 1));
    expect(logs.some((l) => l.event === 'send_buffer_full')).toBe(false);
    expect(mgr.headers).toHaveLength(1);
  }, 60_000);
});
