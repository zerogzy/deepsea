// TestConnection 的 answerHealth：替测试回掉管理端每 60 秒发的 agent.health（p2-manager design.md 决策 13）。
import { afterEach, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { EMPTY_HEALTH, TestConnection } from '../src/index.ts';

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

const req = { ch: 'rpc', id: 'h1', method: 'agent.health', params: {}, cid: 'mgr' };
const isRequest = (f: { ch?: string; method?: string }): boolean => f.ch === 'rpc' && typeof f.method === 'string';

test('给出时：cid 为 mgr 的 agent.health 自动回这份健康信息，不进 frames', async () => {
  const health = { ...EMPTY_HEALTH, claudeVersion: '2.1.330 (Claude Code)' };
  const { conn, peer, replies } = await pair({ answerHealth: health });
  peer.send(JSON.stringify(req));
  peer.send(JSON.stringify({ ch: 'rpc', id: '2', method: 'session.list', params: {}, cid: 'c1' }));
  const next = await conn.next(isRequest);
  expect(next.method).toBe('session.list');
  expect(conn.frames).toEqual([next]);
  expect(conn.answeredHealth).toEqual([req]);
  await expect.poll(() => replies).toEqual([{ ch: 'rpc', id: 'h1', result: health }]);
});

test('给出时：cid 不是 mgr 的不替测试回', async () => {
  const { conn, peer, replies } = await pair({ answerHealth: EMPTY_HEALTH });
  peer.send(JSON.stringify({ ...req, cid: 'c1' }));
  expect((await conn.next(isRequest)).method).toBe('agent.health');
  expect(conn.answeredHealth).toEqual([]);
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
