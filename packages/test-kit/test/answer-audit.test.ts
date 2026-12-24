// TestConnection 的 answerAudit：替测试回掉管理端审计订阅发的 session.list、session.subscribe（p2-manager design.md 决策 10）。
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

const list = { ch: 'rpc', id: 'a1', method: 'session.list', params: {}, cid: 'mgr' };
const sub = { ch: 'rpc', id: 'a2', method: 'session.subscribe', params: { sid: 's1', afterSeq: 0 }, cid: 'mgr' };
const isRequest = (f: { ch?: string; method?: string }): boolean => f.ch === 'rpc' && typeof f.method === 'string';

test('开着时：cid 为 mgr 的 session.list 回空列表、session.subscribe 回 {}，不进 frames', async () => {
  const { conn, peer, replies } = await pair({ answerAudit: true });
  peer.send(JSON.stringify(list));
  peer.send(JSON.stringify(sub));
  peer.send(JSON.stringify({ ch: 'rpc', id: '3', method: 'exec', params: { command: 'x' }, cid: 'mgr' }));
  const next = await conn.next(isRequest);
  expect(next.method).toBe('exec');
  expect(conn.frames).toEqual([next]);
  expect(conn.answeredAudit).toEqual([list, sub]);
  await expect
    .poll(() => replies, { timeout: 2000 })
    .toEqual([
      { ch: 'rpc', id: 'a1', result: { sessions: [] } },
      { ch: 'rpc', id: 'a2', result: {} },
    ]);
});

test('开着时：使用端的 session.list（cid 不是 mgr）不替测试回', async () => {
  const { conn, peer, replies } = await pair({ answerAudit: true });
  peer.send(JSON.stringify({ ...list, cid: 'c1' }));
  expect((await conn.next(isRequest)).method).toBe('session.list');
  expect(conn.answeredAudit).toEqual([]);
  await new Promise((r) => setTimeout(r, 100));
  expect(replies).toEqual([]);
});

test('没开时：照常交给 next', async () => {
  const { conn, peer, replies } = await pair({});
  peer.send(JSON.stringify(sub));
  expect(await conn.next(isRequest)).toEqual(sub);
  await new Promise((r) => setTimeout(r, 100));
  expect(replies).toEqual([]);
});
