// session-idle-reclaim 里要以 cid `mgr` 往中转端发请求的场景测试共用的小工具（不是测试文件）。
// 只依赖接口定义、测试脚手架和协议包，不依赖中转端实现。
//
// 为什么不用 test-kit 的网关：经网关时使用端发不出 cid 为 mgr 的帧（cid 由网关分配），也发不出 agent.*（网关直接回
// UNKNOWN_METHOD）；TestGateway 也没有暴露 requestAgent。所以这里让 startTestAgent 连一个测试自己写的最小"管理端"
// （真实 WSS，测试 CA，监听 127.0.0.1:0），测试站在管理端的位置直接收发原始帧，每一帧自己写 cid：
// - 使用端连接用 c1、c2 这样的 cid；"使用端断开"由测试发 {"ch":"ctl","type":"client_gone","cid":...} 表示；
// - 管理端自己的请求和审计订阅用 cid `mgr`（RESERVED_CID）。
// 做法同 agent-connection/mgr-methods.int.test.ts，只是中转端用 startTestAgent 起（claude 换成录制回放）。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { expect } from 'vitest';
import { WebSocketServer } from 'ws';
import { generateCa, issueServerCert } from '../../../../manager/src/tls.ts';
import { startTestAgent, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestAgent, TestAgentOptions } from '../../../../packages/test-kit/src/index.ts';
import { waitUntil } from '../session-helpers.ts';
import type { Cleanups } from '../session-helpers.ts';

/** 假凭据：只给这个测试里的假管理端看，它不校验。 */
const FAKE_AGENT_TOKEN = 'deepsea-fake-agent-token-3d5f7a9c1e2b4d6f8a0c2e4f6a8b0d2f';

/** 管理端这一侧看到的中转端连接。times 和 conn.frames 下标一一对应，是每一帧到达时的 Date.now()。 */
export interface AgentLink {
  conn: TestConnection;
  times: number[];
}

export interface DirectEnv {
  agent: TestAgent;
  link: AgentLink;
}

/** 起假管理端和连到它的测试中转端，都登记到清理列表（先关中转端，再关假管理端）。 */
export async function setupDirect(cleanups: Cleanups, agentOptions: TestAgentOptions): Promise<DirectEnv> {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server, path: '/agent' });
  let resolveLink!: (l: AgentLink) => void;
  const linkP = new Promise<AgentLink>((r) => (resolveLink = r));
  wss.on('connection', (ws) => {
    const conn = new TestConnection(ws, { streamWithCid: true });
    const times: number[] = [];
    // TestConnection 在构造时先注册了自己的监听，回调到这里时这一帧已经进了 conn.frames
    ws.on('message', () => {
      times[conn.frames.length - 1] = Date.now();
    });
    resolveLink({ conn, times });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.add(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  const port = (server.address() as AddressInfo).port;
  const agent = await startTestAgent({ port, ca: ca.certPem, agentToken: () => FAKE_AGENT_TOKEN }, agentOptions);
  cleanups.add(() => agent.close());
  return { agent, link: await linkP };
}

let counter = 0;

/** 以给定 cid 发一个请求，等这个 id 的响应（原始帧）。params 为 undefined 时不带 params 字段。 */
export async function rpc(link: AgentLink, cid: string, method: string, params?: unknown, timeoutMs = 5000): Promise<ReceivedFrame> {
  const id = `d${++counter}`;
  link.conn.send(params === undefined ? { ch: 'rpc', id, method, cid } : { ch: 'rpc', id, method, params, cid });
  return link.conn.next((f) => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc' && f.method === undefined && f.id === id, timeoutMs);
}

/** 以给定 cid 发一个请求，断言成功，返回 result。 */
export async function rpcOk(link: AgentLink, cid: string, method: string, params?: unknown): Promise<any> {
  const res = await rpc(link, cid, method, params);
  expect(res.error, `${method} failed: ${JSON.stringify(res.error)}`).toBeUndefined();
  return res.result;
}

/** 以给定 cid 发一个请求，断言以给定错误码失败、没有 result。 */
export async function rpcFails(link: AgentLink, cid: string, method: string, params: unknown, code: string): Promise<void> {
  const res = await rpc(link, cid, method, params);
  expect(res.result, `${method} unexpectedly succeeded`).toBeUndefined();
  expect(res.error?.code).toBe(code);
}

/** 通知中转端：cid 这条使用端连接断开了。 */
export function clientGone(link: AgentLink, cid: string): void {
  link.conn.send({ ch: 'ctl', type: 'client_gone', cid });
}

export interface LinkEv {
  seq: number;
  msg: any;
  /** 到达时刻（Date.now()）。 */
  at: number;
}

/** 中转端发给 cid、属于 sid 的会话事件，按到达顺序。 */
export function linkEvents(link: AgentLink, cid: string, sid: string): LinkEv[] {
  const out: LinkEv[] = [];
  link.conn.frames.forEach((f, i) => {
    if (typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid && f.cid === cid) {
      out.push({ seq: f.seq as number, msg: f.msg, at: link.times[i]! });
    }
  });
  return out;
}

/** 等中转端发给 cid、属于 sid、满足条件的第一条事件。 */
export async function waitLinkEvent(link: AgentLink, cid: string, sid: string, pred: (e: LinkEv) => boolean, timeoutMs = 5000): Promise<LinkEv> {
  let hit: LinkEv | undefined;
  await waitUntil(() => (hit = linkEvents(link, cid, sid).find(pred)) !== undefined, timeoutMs, `event for ${sid} to ${cid}`);
  return hit!;
}

/** 以 cid 开一个会话（参数原样给 session.open），返回 sid。 */
export async function openAs(link: AgentLink, cid: string, params: Record<string, unknown> = {}): Promise<string> {
  const result = await rpcOk(link, cid, 'session.open', params);
  expect(typeof result?.sid).toBe('string');
  return result.sid as string;
}

export async function subscribeAs(link: AgentLink, cid: string, sid: string, afterSeq = 0): Promise<void> {
  expect(await rpcOk(link, cid, 'session.subscribe', { sid, afterSeq })).toEqual({});
}

export async function sendAs(link: AgentLink, cid: string, sid: string, text = 'hello'): Promise<void> {
  const message = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
  expect(await rpcOk(link, cid, 'session.send', { sid, message })).toEqual({});
}

/** 以 cid 调 session.list，取这个会话那一项。 */
export async function sessionOf(link: AgentLink, cid: string, sid: string): Promise<any> {
  const result = await rpcOk(link, cid, 'session.list', {});
  const s = (result.sessions as any[]).find((x) => x.sid === sid);
  if (s === undefined) throw new Error(`session ${sid} not listed`);
  return s;
}

/** 轮询 session.list（以一个不订阅的 cid），等会话变成 dormant，返回看到 dormant 那次响应之后的时刻。 */
export async function waitDormantVia(link: AgentLink, cid: string, sid: string, timeoutMs = 5000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await sessionOf(link, cid, sid);
    if (s.state === 'dormant') return Date.now();
    if (Date.now() > deadline) throw new Error(`session ${sid} did not go dormant within ${timeoutMs} ms: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
