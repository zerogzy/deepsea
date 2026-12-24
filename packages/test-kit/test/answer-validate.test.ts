// TestConnection 的自动回复先照中转端的解码校验整帧（第 1 轮审查 E4）：管理端发的请求参数不合格时，真的中转端会回
// BAD_REQUEST，测试连接也要这样回，并记进 rejectedAutoRequests；TestManager.stop() 时有这样的记录就报错，
// 免得测试连接替管理端掩盖"发了中转端不收的请求"。
import { existsSync } from 'node:fs';
import { afterEach, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { EMPTY_HEALTH, TestConnection, startTestManager } from '../src/index.ts';
import type { TestManager } from '../src/index.ts';

let wss: WebSocketServer | undefined;
let tm: TestManager | undefined;
afterEach(async () => {
  for (const c of wss?.clients ?? []) c.terminate();
  await new Promise<void>((r) => (wss === undefined ? r() : wss.close(() => r())));
  wss = undefined;
  // 故意塞了不合格记录的用例自己 stop 过；这里只收拾没 stop 的
  await tm?.stop().catch(() => {});
  tm = undefined;
});

const ALL = { answerSetReclaim: true, answerHealth: EMPTY_HEALTH, answerAudit: true, answerUsage: [] };

async function pair(): Promise<{ conn: TestConnection; peer: WebSocket; replies: Array<Record<string, unknown>> }> {
  wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss!.once('listening', () => r()));
  const port = (wss.address() as { port: number }).port;
  const peerP = new Promise<WebSocket>((r) => wss!.once('connection', (s) => r(s)));
  const conn = new TestConnection(new WebSocket(`ws://127.0.0.1:${port}`), ALL);
  const peer = await peerP;
  const replies: Array<Record<string, unknown>> = [];
  peer.on('message', (d) => replies.push(JSON.parse(String(d)) as Record<string, unknown>));
  await new Promise<void>((r) => (conn.isOpen ? r() : conn.ws.once('open', () => r())));
  return { conn, peer, replies };
}

const BAD: Array<[string, Record<string, unknown>]> = [
  ['agent.setReclaim 时长为负', { ch: 'rpc', id: 'b1', method: 'agent.setReclaim', params: { idleMs: -1, unattendedMs: 0 }, cid: 'mgr' }],
  ['agent.setReclaim 缺参数', { ch: 'rpc', id: 'b1', method: 'agent.setReclaim', params: { idleMs: 1 }, cid: 'mgr' }],
  ['agent.health 多余参数', { ch: 'rpc', id: 'b1', method: 'agent.health', params: { extra: 1 }, cid: 'mgr' }],
  ['agent.usage 多余参数', { ch: 'rpc', id: 'b1', method: 'agent.usage', params: { since: '2026-12-01' }, cid: 'mgr' }],
  ['session.subscribe 缺 sid', { ch: 'rpc', id: 'b1', method: 'session.subscribe', params: {}, cid: 'mgr' }],
  ['session.list 参数是数组', { ch: 'rpc', id: 'b1', method: 'session.list', params: [], cid: 'mgr' }],
];

test.each(BAD)('%s：回 BAD_REQUEST，记进 rejectedAutoRequests，不进 answered* 和 frames', async (_name, frame) => {
  const { conn, peer, replies } = await pair();
  peer.send(JSON.stringify(frame));
  await expect.poll(() => replies, { timeout: 2000 }).toHaveLength(1);
  expect(replies[0]).toMatchObject({ ch: 'rpc', id: 'b1', error: { code: 'BAD_REQUEST' } });
  expect(conn.rejectedAutoRequests).toEqual([frame]);
  expect([...conn.answeredSetReclaim, ...conn.answeredHealth, ...conn.answeredAudit, ...conn.answeredUsage]).toEqual([]);
  expect(conn.frames).toEqual([]);
});

test('对照：合格的请求照常回结果，不记进 rejectedAutoRequests', async () => {
  const { conn, peer, replies } = await pair();
  const good = [
    { ch: 'rpc', id: 'g1', method: 'agent.setReclaim', params: { idleMs: 1, unattendedMs: 0 }, cid: 'mgr' },
    { ch: 'rpc', id: 'g2', method: 'agent.health', params: {}, cid: 'mgr' },
    { ch: 'rpc', id: 'g3', method: 'agent.usage', params: {}, cid: 'mgr' },
    { ch: 'rpc', id: 'g4', method: 'session.list', params: {}, cid: 'mgr' },
    { ch: 'rpc', id: 'g5', method: 'session.subscribe', params: { sid: '00000000-0000-0000-0000-000000000001', afterSeq: 0 }, cid: 'mgr' },
  ];
  for (const f of good) peer.send(JSON.stringify(f));
  await expect.poll(() => replies, { timeout: 2000 }).toHaveLength(good.length);
  expect(replies.every((r) => 'result' in r)).toBe(true);
  expect(conn.rejectedAutoRequests).toEqual([]);
});

test('TestManager.stop()：connectAgent 开的连接里有拒过的请求时，照常收尾后报错', async () => {
  tm = await startTestManager();
  const { agentToken } = await tm.createVm('vm-a');
  const r = await tm.connectAgent(agentToken);
  if (!r.ok) throw new Error('connectAgent failed');
  // 管理端本身不会发不合格的请求；这里直接塞一条记录，只测 stop 的报告
  r.conn.rejectedAutoRequests.push({ ch: 'rpc', id: 'x', method: 'agent.health', params: { extra: 1 }, cid: 'mgr' });
  const dir = tm.dir;
  await expect(tm.stop()).rejects.toThrow(/agent\.health/);
  // 报错之前已经收尾：数据目录删掉了
  expect(existsSync(dir)).toBe(false);
});

test('对照：没有拒过的请求时 stop() 正常返回', async () => {
  tm = await startTestManager();
  const { agentToken } = await tm.createVm('vm-a');
  const r = await tm.connectAgent(agentToken);
  expect(r.ok).toBe(true);
  await expect(tm.stop()).resolves.toBeUndefined();
});
