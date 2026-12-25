// 场景测试：session-event-stream / 客户端断开后取消其订阅 / 客户端断开（中转端这一侧）
// 依据：specs/session-event-stream/spec.md；design.md 决策 6（管理端发 client_gone {cid}，中转端据此取消该连接的订阅）。
//
// 经真实网关时，网关自己也会丢弃发给已断开连接的事件，看不出中转端是否真的取消了订阅。
// 所以这里让中转端连一个测试自己写的最小"管理端"（真实 WSS，测试 CA），直接看中转端发出的带 cid 的事件帧。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../../manager/src/tls.ts';
import { createReplaySpawn, loadRecording, testShell } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayProcess } from '../../../../packages/test-kit/src/index.ts';
import { startAgent } from '../../../src/agent.ts';
import { claudeMessages, Cleanups, range, sleep, waitUntil } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 假凭据：只给这个测试里的假管理端看，它不校验。 */
const FAKE_AGENT_TOKEN = 'deepsea-fake-agent-token-3b1d9e7c5a2f4e6d8c0b1a2f3e4d5c6b';

interface FakeManager {
  port: number;
  ca: string;
  /** 中转端连上之后的那条连接。 */
  agent(): Promise<WebSocket>;
  /** 中转端发来的全部帧（解析后）。 */
  frames: any[];
}

async function startFakeManager(): Promise<FakeManager> {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server, path: '/agent' });
  const frames: any[] = [];
  let resolveAgent: (ws: WebSocket) => void;
  const agentP = new Promise<WebSocket>((r) => (resolveAgent = r));
  wss.on('connection', (ws) => {
    ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
    resolveAgent(ws);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.add(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { port: (server.address() as AddressInfo).port, ca: ca.certPem, agent: () => agentP, frames };
}

describe('session-event-stream / 客户端断开后取消其订阅 / 客户端断开', () => {
  test('收到 client_gone 后，中转端不再给这个连接发事件，其他订阅不受影响', async () => {
    const mgr = await startFakeManager();
    const claudes: ReplayProcess[] = [];
    const sh = testShell();
    const agent = startAgent({
      managerUrl: `wss://localhost:${mgr.port}/agent`,
      ca: mgr.ca,
      token: FAKE_AGENT_TOKEN,
      shell: sh.path,
      shellArgs: sh.args,
      spawnClaudeCodeProcess: createReplaySpawn(loadRecording('two-turn'), { onSpawn: (p) => claudes.push(p) }),
      backoff: { initialMs: 50, maxMs: 200, jitter: 0 },
    });
    cleanups.add(() => agent.close());
    const ws = await mgr.agent();

    let n = 0;
    /** 以使用端连接 cid 的身份发一个请求（管理端改写后的形状），等响应。 */
    const rpc = async (cid: string, method: string, params: unknown): Promise<any> => {
      const id = `m${++n}`;
      ws.send(JSON.stringify({ ch: 'rpc', id, cid, method, params }));
      let res: any;
      await waitUntil(() => (res = mgr.frames.find((f) => f.ch === 'rpc' && f.id === id)) !== undefined, 5000, `response ${id}`);
      expect(res.error, JSON.stringify(res.error)).toBeUndefined();
      return res.result;
    };
    const evs = (cid: string, from = 0): any[] => mgr.frames.slice(from).filter((f) => f.ch === 'session' && f.cid === cid);
    const results = (cid: string, from = 0): number => evs(cid, from).filter((f) => f.msg?.type === 'result').length;
    const msg = (text: string) => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });

    const { sid } = await rpc('cA', 'session.open', {});
    expect(await rpc('cA', 'session.subscribe', { sid, afterSeq: 0 })).toEqual({});
    expect(await rpc('cB', 'session.subscribe', { sid, afterSeq: 0 })).toEqual({});
    expect(await rpc('cB', 'session.send', { sid, message: msg('first') })).toEqual({});
    await waitUntil(() => results('cA') === 1 && results('cB') === 1, 5000, 'first turn on both');
    // 前提：两个订阅都收到了第一轮
    const firstTurn = evs('cB').map((f) => f.seq);
    expect(evs('cA').map((f) => f.seq)).toEqual(firstTurn);
    expect(firstTurn).toEqual(range(1, firstTurn.length));

    // cA 断开：管理端通知中转端
    ws.send(JSON.stringify({ ch: 'ctl', type: 'client_gone', cid: 'cA' }));
    const mark = mgr.frames.length;
    expect(await rpc('cB', 'session.send', { sid, message: msg('second') })).toEqual({});
    await waitUntil(() => results('cB', mark) === 1, 5000, 'second turn on cB');
    await sleep(200);

    // 会话之后的事件不再发往 cA；cB 照常收到，不缺不重
    expect(evs('cA', mark)).toEqual([]);
    const all = evs('cB');
    expect(all.map((f) => f.seq)).toEqual(range(1, all.length));
    expect(all.map((f) => f.msg)).toEqual(claudeMessages(claudes[0]!));
    for (const p of claudes) expect(p.errors).toEqual([]);
  });
});
