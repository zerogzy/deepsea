// 中转端整体接线：打开流的结果按这一次打开请求的标记交回 StreamManager（统一审查第 1 轮 F-agent-2，第 2 轮 F2-server-3）。
// streams.test.ts 只守住 StreamManager 这一层；这里走 startAgent，守住 agent.ts 把 openToken 传下去。
// 做法：同一个 cid 连发两个 streamId 相同的 exec.stream。第一个还在异步查 cwd（打开中），第二个登记时就因 ID 重复失败；
// 第二个的失败不能收尾第一个。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { decodeStreamFrame, parseStreamEndPayload } from '@deepsea/protocol';
import type { AgentStreamFrame } from '@deepsea/protocol';
import { afterEach, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../manager/src/tls.ts';
import { testShell } from '../../packages/test-kit/src/index.ts';
import { startAgent } from '../src/agent.ts';
import { Cleanups, waitUntil } from './scenarios/session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 假凭据：只给这个测试里的假管理端看，它不校验。 */
const FAKE_AGENT_TOKEN = 'deepsea-fake-agent-token-7c2e4a9b1d3f5e6a8b0c2d4e6f8a1b3c';

async function startFakeManager() {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server, path: '/agent' });
  const texts: any[] = [];
  const streams: AgentStreamFrame[] = [];
  let resolveAgent: (ws: WebSocket) => void;
  const agentP = new Promise<WebSocket>((r) => (resolveAgent = r));
  wss.on('connection', (ws) => {
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        texts.push(JSON.parse(data.toString()));
        return;
      }
      const r = decodeStreamFrame(new Uint8Array(data), { withCid: true });
      if (r.ok) streams.push(r.frame as AgentStreamFrame);
    });
    resolveAgent(ws);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.add(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { port: (server.address() as AddressInfo).port, ca: ca.certPem, agent: () => agentP, texts, streams };
}

test('同一个流 ID 的第二个打开请求登记失败：打开中的第一个流不受影响，照常回结果、输出和 END', async () => {
  const mgr = await startFakeManager();
  const sh = testShell();
  const agent = startAgent({
    managerUrl: `wss://localhost:${mgr.port}/agent`,
    ca: mgr.ca,
    token: FAKE_AGENT_TOKEN,
    shell: sh.path,
    shellArgs: sh.args,
    backoff: { initialMs: 50, maxMs: 200, jitter: 0 },
  });
  cleanups.add(() => agent.close());
  const ws = await mgr.agent();
  const open = (id: string) => JSON.stringify({ ch: 'rpc', id, cid: 'c1', method: 'exec.stream', params: { streamId: 4, command: 'echo deepsea-open-token' } });
  // 两条在同一次读取里先后到达：第一个停在查 cwd 的 await 上，第二个同步登记
  ws.send(open('r1'));
  ws.send(open('r2'));

  const response = (id: string) => mgr.texts.find((f) => f.ch === 'rpc' && f.id === id);
  await waitUntil(() => response('r1') !== undefined && response('r2') !== undefined, 5000, 'both responses');
  // 前提：第二个确实是因 ID 重复被拒（不是别的原因）
  expect(response('r2').error?.code).toBe('BAD_REQUEST');
  // 前提：r2 失败时 r1 还在打开中（中转端发出 r1 的结果之后才把它标为已打开），所以 r2 的响应排在 r1 前面（第 3 轮 F3-3）
  expect(mgr.texts.findIndex((f) => f.id === 'r2')).toBeLessThan(mgr.texts.findIndex((f) => f.id === 'r1'));
  expect(response('r1'), JSON.stringify(response('r1'))).toEqual({ ch: 'rpc', id: 'r1', result: {} });
  await waitUntil(() => mgr.streams.some((f) => f.op === 'end' || f.op === 'error'), 5000, 'terminal frame');
  const out = Buffer.concat(mgr.streams.filter((f) => f.op === 'data').map((f) => (f as { data: Uint8Array }).data)).toString();
  expect(out).toContain('deepsea-open-token');
  const end = mgr.streams.find((f) => f.op === 'end');
  expect(end, JSON.stringify(mgr.streams.map((f) => f.op))).toBeDefined();
  expect(parseStreamEndPayload((end as { payload: Uint8Array }).payload)).toMatchObject({ ok: true, value: { exitCode: 0 } });
  expect(mgr.streams.every((f) => f.streamId === 4 && f.cid === 'c1')).toBe(true);
});
