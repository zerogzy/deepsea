// 中转端连接的细节（tasks 5.2）：用一个最小的 WSS 服务器扮演管理端，直接给中转端发帧。
// 非法帧后连接保持、方法异常回 INTERNAL 且不含异常内容、RpcFailure 原样回、响应和事件的大小上限。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { MAX_FRAME_BYTES, decodeStreamFrame, encodeStreamFrame, rpcError } from '@deepsea/protocol';
import type { AgentStreamFrame } from '@deepsea/protocol';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { generateCa, issueServerCert } from '../../manager/src/tls.ts';
import { RpcFailure, SEND_BUFFER_LIMIT_BYTES, startAgentConnection } from '../src/connection.ts';
import type { AgentConnection, AgentConnectionOptions } from '../src/connection.ts';
import { REPLAY_PAUSE_BYTES, SessionEvents } from '../src/events.ts';
import { backlogOnlyFlow } from '../src/flow-control.ts';
import { loadRecording, underlyingSocket } from '../../packages/test-kit/src/index.ts';
import type { ReplayScript } from '../../packages/test-kit/src/index.ts';
import { isResponse, sendRpc } from '../../manager/test/scenarios/helpers.ts';
import {
  CLIENT,
  Cleanups,
  events,
  isDelta,
  openSession,
  range,
  setup as setupEnv,
  sleep,
  subscribe,
  userMessage,
  waitSession,
  waitUntil,
} from './scenarios/session-helpers.ts';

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
  const SECRET_PATH = '/home/deepsea/.claude/.credentials.json';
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
    const events = new SessionEvents('s1', 1000, (e) => conn.sendEvent(e), backlogOnlyFlow(() => conn.bufferedAmount));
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

describe('流（p1b-files-and-streams 任务 6.3）', () => {
  const openReq = (id: string, streamId: number) =>
    JSON.stringify({ ch: 'rpc', id, method: 'fs.download', params: { streamId, path: '/tmp/deepsea-test-x' }, cid: 'c1' });

  /** 收下一条消息，文本按 JSON 解析，二进制按带 cid 的流帧解码。 */
  function nextMessage(ws: WebSocket, timeoutMs = 3000): Promise<{ text?: any; stream?: AgentStreamFrame }> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no message')), timeoutMs);
      ws.once('message', (d: Buffer, isBinary: boolean) => {
        clearTimeout(t);
        if (!isBinary) return resolve({ text: JSON.parse(d.toString()) });
        const r = decodeStreamFrame(new Uint8Array(d), { withCid: true });
        if (!r.ok) return reject(new Error(r.reason));
        resolve({ stream: r.frame });
      });
    });
  }

  test('打开流的请求：结果发出之后才调 onStreamOpened(ok: true)，在它里面发的流帧排在结果后面', async () => {
    const opened: Array<[string, number, boolean]> = [];
    let conn!: AgentConnection;
    const { ws, conn: c } = await setup({
      handlers: { 'fs.download': () => ({ size: 1, mtimeMs: 0 }) },
      onStreamOpened: (cid, streamId, ok) => {
        opened.push([cid, streamId, ok]);
        conn.sendStream({ op: 'data', streamId, data: new Uint8Array([7]), cid });
      },
    });
    conn = c;
    await expect.poll(() => conn.connected).toBe(true);
    ws.send(openReq('r1', 3));
    expect((await nextMessage(ws)).text).toEqual({ ch: 'rpc', id: 'r1', result: { size: 1, mtimeMs: 0 } });
    const second = await nextMessage(ws);
    expect(second.stream).toMatchObject({ op: 'data', streamId: 3, cid: 'c1' });
    expect(opened).toEqual([['c1', 3, true]]);
  });

  test('打开失败（RpcFailure 或未预料的异常）：回错误后调 onStreamOpened(ok: false)；普通方法不调', async () => {
    const opened: Array<[number, boolean]> = [];
    const { ws, conn } = await setup({
      handlers: {
        'fs.download': (p) => {
          if (p.streamId === 1) throw new RpcFailure(rpcError('FS_FAILED', 'file operation failed', { reason: 'not_found' }));
          throw new Error('boom');
        },
        'session.list': () => ({ sessions: [] }),
      },
      onStreamOpened: (_cid, streamId, ok) => opened.push([streamId, ok]),
    });
    await expect.poll(() => conn.connected).toBe(true);
    ws.send(openReq('r1', 1));
    expect((await nextFrame(ws)).error.code).toBe('FS_FAILED');
    ws.send(openReq('r2', 2));
    expect((await nextFrame(ws)).error.code).toBe('INTERNAL');
    ws.send(JSON.stringify({ ch: 'rpc', id: 'r3', method: 'session.list', params: {}, cid: 'c1' }));
    await nextFrame(ws);
    expect(opened).toEqual([
      [1, false],
      [2, false],
    ]);
  });

  test('流帧和请求按收到的顺序处理：紧跟在打开请求后面的 CANCEL，在处理函数登记之后才交给 onStreamFrame', async () => {
    const order: string[] = [];
    const { ws, conn } = await setup({
      handlers: {
        'fs.download': () => {
          order.push('handler');
          return new Promise(() => {});
        },
      },
      onStreamFrame: (f) => order.push(`frame:${f.op}:${f.cid}:${f.streamId}`),
    });
    await expect.poll(() => conn.connected).toBe(true);
    // 两条消息一起写出，中转端在同一次读取里收到
    const sock = (ws as unknown as { _socket: { cork(): void; uncork(): void } })._socket;
    sock.cork();
    ws.send(openReq('r1', 4));
    ws.send(encodeStreamFrame({ op: 'cancel', streamId: 4 }, 'c1'), { binary: true });
    sock.uncork();
    await expect.poll(() => order).toEqual(['handler', 'frame:cancel:c1:4']);
  });

  test('sendStream：连上时以二进制消息发出，带 cid；连接关闭后返回 false', async () => {
    const { ws, conn } = await setup();
    await expect.poll(() => conn.connected).toBe(true);
    expect(conn.sendStream({ op: 'credit', streamId: 9, credit: 100, cid: 'c2' })).toBe(true);
    expect((await nextMessage(ws)).stream).toEqual({ op: 'credit', streamId: 9, credit: 100, cid: 'c2' });
    await conn.close();
    expect(conn.connected).toBe(false);
    expect(conn.sendStream({ op: 'credit', streamId: 9, credit: 100, cid: 'c2' })).toBe(false);
  });

  test('不合格的二进制消息被丢弃，不交给 onStreamFrame，连接保持', async () => {
    const frames: unknown[] = [];
    const { ws, conn, logs } = await setup({ onStreamFrame: (f) => frames.push(f) });
    await expect.poll(() => conn.connected).toBe(true);
    ws.send(new Uint8Array([9, 9, 9]), { binary: true });
    ws.send(JSON.stringify({ ch: 'rpc', id: 'r1', method: 'session.list', params: {}, cid: 'c1' }));
    expect((await nextFrame(ws)).id).toBe('r1');
    expect(frames).toEqual([]);
    expect(logs.some((l) => l.event === 'frame_dropped')).toBe(true);
  });
});

// p1b-files-and-streams 任务 8.3（design.md 决策 10）：经真实管理端（test-kit 网关）收到 client_flow 后，中转端不再向这个
// cid 推事件。模拟的 claude 一轮吐出 FLOW_EVENTS 条约 1 MiB 的 stream_event；使用端停止读取。
// 没有游标推送时，中转端照推不误，管理端到这条使用端连接的积压会超过 32 MiB 的断开上限（Windows 内核另吸收约 6 MiB，
// 总量留足余量），连接被断开；有游标推送时，管理端在 8 MiB 时发 client_flow，中转端停推，连接保持，恢复后按序补齐。
describe('经真实管理端的 client_flow（p1b 任务 8.3）', () => {
  const MiB = 1024 * 1024;
  const FLOW_EVENTS = 64;
  const cleanups = new Cleanups();
  afterEach(() => cleanups.run());

  /** 把 single 录制里那条 content_block_delta 换成 FLOW_EVENTS 条、每条约 1 MiB 的文本。 */
  function bigScript(): ReplayScript {
    const base = loadRecording('single');
    const i = base.lines.findIndex((l) => l.dir === 'out' && l.line.includes('"content_block_delta"'));
    expect(i).toBeGreaterThan(0);
    const line = base.lines[i]!;
    const tmpl = JSON.parse(line.line) as Record<string, any>;
    const copies = Array.from({ length: FLOW_EVENTS }, (_, k) => ({
      ...line,
      line: JSON.stringify({ ...tmpl, event: { ...tmpl.event, delta: { type: 'text_delta', text: `${k}:`.padEnd(MiB, 'x') } } }),
    }));
    return { ...base, lines: [...base.lines.slice(0, i), ...copies, ...base.lines.slice(i + 1)] };
  }

  test('使用端停止读取：管理端发 client_flow 后中转端停推，连接不被断开；恢复读取后事件按序补齐', async () => {
    const big = { bytesPerSec: 256 * MiB, bytesBurst: 256 * MiB, framesPerSec: 10_000, framesBurst: 10_000 };
    const { gw, client } = await setupEnv(cleanups, { claude: bigScript() }, { limits: { agent: big } });
    const watcher = await gw.connectClient(CLIENT);
    const sid = await openSession(client);
    await subscribe(client, sid, 0);

    const sock = underlyingSocket(client);
    sock.pause();
    sendRpc(client, 'flow-send', 'session.send', { sid, message: userMessage('hello') });

    // 前提：管理端到这条连接的积压达到了 8 MiB，发了 client_flow
    const paused = await gw.waitForLog('client_flow', (e) => e.paused === true, 30_000);
    // 这一轮全部发布完（另一条不订阅的连接查 session.list）
    const done = await waitSession(watcher, sid, (s) => s.state === 'idle' && s.lastSeq > FLOW_EVENTS, 30_000);
    // 前提：发布的事件总量远超断开上限
    expect(FLOW_EVENTS * MiB).toBeGreaterThan(32 * MiB + 16 * MiB);
    await sleep(500);
    expect(gw.logs().some((e) => e.event === 'send_buffer_full')).toBe(false);
    expect(client.isOpen).toBe(true);

    sock.resume();
    await waitUntil(() => events(client, sid).length >= done.lastSeq, 60_000, 'all events after resume');
    expect(events(client, sid).map((e) => e.seq)).toEqual(range(1, done.lastSeq));
    const texts = events(client, sid)
      .filter(isDelta)
      .map((e) => e.msg.event.delta.text as string);
    expect(texts.map((t) => t.slice(0, t.indexOf(':')))).toEqual(Array.from({ length: FLOW_EVENTS }, (_, k) => String(k)));
    expect(texts.every((t) => t.length === MiB)).toBe(true);
    expect((await client.next(isResponse('flow-send'), 5000)).result).toEqual({});
    await gw.waitForLog('client_flow', (e) => e.cid === paused.cid && e.paused === false, 10_000);
    expect(client.isOpen).toBe(true);
  }, 120_000);

  test('暂停期间事件被挤出保留范围：使用端收到 subscription_lost（sid、oldestSeq），之后不再收到这个会话的事件', async () => {
    const big = { bytesPerSec: 256 * MiB, bytesBurst: 256 * MiB, framesPerSec: 10_000, framesBurst: 10_000 };
    const CAPACITY = 16;
    const { gw, client } = await setupEnv(cleanups, { claude: bigScript(), eventBufferSize: CAPACITY }, { limits: { agent: big } });
    const watcher = await gw.connectClient(CLIENT);
    const sid = await openSession(client);
    await subscribe(client, sid, 0);

    const sock = underlyingSocket(client);
    sock.pause();
    sendRpc(client, 'lost-send', 'session.send', { sid, message: userMessage('hello') });
    // 前提：暂停了，并且这一轮产生的事件远多于保留上限
    await gw.waitForLog('client_flow', (e) => e.paused === true, 30_000);
    const done = await waitSession(watcher, sid, (s) => s.state === 'idle' && s.lastSeq > FLOW_EVENTS, 30_000);
    expect(done.lastSeq).toBeGreaterThan(2 * CAPACITY);

    sock.resume();
    const lost = await client.next((f) => f.ch === 'ctl' && f.type === 'subscription_lost', 60_000);
    expect(lost).toEqual({ ch: 'ctl', type: 'subscription_lost', sid, oldestSeq: expect.any(Number) });
    const oldestSeq = lost.oldestSeq as number;
    expect(oldestSeq).toBeGreaterThan(1);
    expect(oldestSeq).toBeLessThanOrEqual(done.lastSeq);
    // 收到的事件从 1 起连续，并且都早于通知里的 oldestSeq（被挤出的那条没有发出）
    await sleep(500);
    const seqs = events(client, sid).map((e) => e.seq);
    expect(seqs).toEqual(range(1, seqs.length));
    expect(seqs.length).toBeLessThan(oldestSeq);
    // 之后的新事件不发给这条连接：再发一轮，回放脚本已用完，会话结束，产生新的状态事件
    const before = events(client, sid).length;
    sendRpc(watcher, 'lost-send-2', 'session.send', { sid, message: userMessage('again') });
    await waitSession(watcher, sid, (s) => s.lastSeq > done.lastSeq, 30_000);
    await sleep(300);
    expect(events(client, sid).length).toBe(before);
    expect(client.isOpen).toBe(true);
  }, 120_000);
});
