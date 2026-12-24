// TestConnection 的 answerUsage：替测试回掉管理端定时发的 agent.usage（p2-manager design.md 决策 14）。
import { afterEach, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { TestConnection } from '../src/index.ts';

let wss: WebSocketServer | undefined;
afterEach(async () => {
  for (const c of wss?.clients ?? []) c.terminate();
  await new Promise<void>((r) => (wss === undefined ? r() : wss.close(() => r())));
  wss = undefined;
});

async function pair(options: ConstructorParameters<typeof TestConnection>[1]): Promise<{ conn: TestConnection; peer: WebSocket; replies: unknown[] }> {
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss!.once('listening', () => r()));
  const port = (wss.address() as { port: number }).port;
  const peerP = new Promise<WebSocket>((r) => wss!.once('connection', (s) => r(s)));
  const conn = new TestConnection(new WebSocket(`ws://127.0.0.1:${port}`), options);
  const peer = await peerP;
  const replies: unknown[] = [];
  peer.on('message', (d) => replies.push(JSON.parse(String(d))));
  await new Promise<void>((r) => (conn.isOpen ? r() : conn.ws.once('open', () => r())));
  return { conn, peer, replies };
}

const req = { ch: 'rpc', id: 'u1', method: 'agent.usage', params: {}, cid: 'mgr' };
const isRequest = (f: { ch?: string; method?: string }): boolean => f.ch === 'rpc' && typeof f.method === 'string';
const DAY = { day: '2026-12-24', model: 'claude-x', inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, costUsd: null };

test('给出时：cid 为 mgr 的 agent.usage 回 {days: 这份}，不进 frames', async () => {
  const { conn, peer, replies } = await pair({ answerUsage: [DAY] });
  peer.send(JSON.stringify(req));
  peer.send(JSON.stringify({ ch: 'rpc', id: '2', method: 'session.list', params: {}, cid: 'c1' }));
  const next = await conn.next(isRequest);
  expect(next.method).toBe('session.list');
  expect(conn.frames).toEqual([next]);
  expect(conn.answeredUsage).toEqual([req]);
  await expect.poll(() => replies, { timeout: 2000 }).toEqual([{ ch: 'rpc', id: 'u1', result: { days: [DAY] } }]);
});

test('给出时：cid 不是 mgr 的不替测试回', async () => {
  const { conn, peer, replies } = await pair({ answerUsage: [] });
  peer.send(JSON.stringify({ ...req, cid: 'c1' }));
  expect((await conn.next(isRequest)).method).toBe('agent.usage');
  expect(conn.answeredUsage).toEqual([]);
  await new Promise((r) => setTimeout(r, 100));
  expect(replies).toEqual([]);
});

test('没给时：照常交给 next', async () => {
  const { conn, peer, replies } = await pair({});
  peer.send(JSON.stringify(req));
  expect(await conn.next(isRequest)).toEqual(req);
  await new Promise((r) => setTimeout(r, 100));
  expect(replies).toEqual([]);
});
