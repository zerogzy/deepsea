// TestConnection 的 answerSetReclaim：替测试回掉管理端在中转端连上时下发的 agent.setReclaim（p2-manager design.md 决策 15）。
import { afterEach, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { TestConnection } from '../src/index.ts';

let wss: WebSocketServer | undefined;
afterEach(async () => {
  for (const c of wss?.clients ?? []) c.terminate();
  await new Promise<void>((r) => (wss === undefined ? r() : wss.close(() => r())));
  wss = undefined;
});

/** 起一个本机 ws 服务端；连上后由 onPeer 拿到服务端这端的 socket。 */
async function pair(answerSetReclaim: boolean): Promise<{ conn: TestConnection; peer: WebSocket; replies: unknown[] }> {
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss!.once('listening', () => r()));
  const port = (wss.address() as { port: number }).port;
  const peerP = new Promise<WebSocket>((r) => wss!.once('connection', (s) => r(s)));
  const conn = new TestConnection(new WebSocket(`ws://127.0.0.1:${port}`), { answerSetReclaim });
  const peer = await peerP;
  const replies: unknown[] = [];
  peer.on('message', (d) => replies.push(JSON.parse(String(d))));
  await new Promise<void>((r) => (conn.isOpen ? r() : conn.ws.once('open', () => r())));
  return { conn, peer, replies };
}

const push = { ch: 'rpc', id: 'm1', method: 'agent.setReclaim', params: { idleMs: 300000, unattendedMs: 600000 }, cid: 'mgr' };
const isRequest = (f: { ch?: string; method?: string }): boolean => f.ch === 'rpc' && typeof f.method === 'string';

test('开着时：cid 为 mgr 的 agent.setReclaim 自动回 {}，不进 frames、next 取不到，之后的帧照常', async () => {
  const { conn, peer, replies } = await pair(true);
  peer.send(JSON.stringify(push));
  peer.send(JSON.stringify({ ch: 'rpc', id: '2', method: 'session.list', params: {}, cid: 'c1' }));
  const next = await conn.next(isRequest);
  expect(next.method).toBe('session.list');
  expect(conn.frames).toEqual([next]);
  expect(conn.answeredSetReclaim).toEqual([push]);
  await expect.poll(() => replies).toEqual([{ ch: 'rpc', id: 'm1', result: {} }]);
});

test('开着时：cid 不是 mgr 的 agent.setReclaim 不替测试回，照常交给 next', async () => {
  const { conn, peer, replies } = await pair(true);
  peer.send(JSON.stringify({ ...push, cid: 'c1' }));
  const f = await conn.next(isRequest);
  expect(f.method).toBe('agent.setReclaim');
  expect(conn.answeredSetReclaim).toEqual([]);
  await conn.expectNoFrame(() => true, 100);
  expect(replies).toEqual([]);
});

test('关着时：agent.setReclaim 照常交给 next，不自动回', async () => {
  const { conn, peer, replies } = await pair(false);
  peer.send(JSON.stringify(push));
  const f = await conn.next(isRequest);
  expect(f).toEqual(push);
  expect(conn.answeredSetReclaim).toEqual([]);
  await new Promise((r) => setTimeout(r, 100));
  expect(replies).toEqual([]);
});
