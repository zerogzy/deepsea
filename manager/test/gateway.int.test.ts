// 网关在 WebSocket 层面的细节（场景测试之外的补充）：限速日志不含帧内容、超限暂停和恢复的日志、心跳超时、未知路径、普通 HTTP 请求。
import https from 'node:https';
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { CLOSE_CODES } from '../src/gateway.ts';
import { startTestGateway } from '../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../packages/test-kit/src/index.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

test('使用端超限的日志只有连接、路径和超限种类，没有帧内容；连接不关闭', async () => {
  gw = await startTestGateway({ limits: { client: { framesBurst: 2, framesPerSec: 0.5 } } });
  await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  const marker = 'FRAME-CONTENT-MARKER';
  for (let i = 0; i < 3; i++) client.send({ ch: 'rpc', id: `r${i}`, method: 'session.send', params: { sid: 's', message: { type: 'user', message: { role: 'user', content: marker } } } });
  const entry = await gw.waitForLog('rate_limited');
  expect(entry).toMatchObject({ path: '/client', kind: 'frames', cid: expect.any(String) });
  expect(gw.logLines.join('\n')).not.toContain(marker);
  expect(client.ws.readyState).toBe(WebSocket.OPEN);
});

// p1b design.md 决策 8 第 1 条：使用端超限改为暂停读取（原来的 1008 关闭已由规格 MODIFIED 去掉）。
test('使用端超限暂停后，令牌够了恢复读取：client_resumed 和 rate_limited 是同一条连接、同一种超限', async () => {
  gw = await startTestGateway({ limits: { client: { framesBurst: 2, framesPerSec: 20 } } });
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  for (let i = 0; i < 4; i++) client.send({ ch: 'rpc', id: `r${i}`, method: 'session.list' });
  const limited = await gw.waitForLog('rate_limited');
  const resumed = await gw.waitForLog('client_resumed');
  expect(resumed).toMatchObject({ cid: limited.cid, path: '/client', kind: limited.kind });
  // 四个请求都转给了中转端，没有丢
  for (let i = 0; i < 4; i++) expect(await agent.next()).toMatchObject({ ch: 'rpc', method: 'session.list' });
  expect(client.ws.readyState).toBe(WebSocket.OPEN);
});

test('使用端不回 pong、也不发数据时，心跳超时后关闭连接', async () => {
  gw = await startTestGateway({ heartbeat: { intervalMs: 50, timeoutMs: 200 } });
  const ws = new WebSocket(`${gw.url}/client`, {
    ca: gw.ca,
    headers: { authorization: `Bearer ${gw.clientToken('client-agent-a')}` },
    autoPong: false,
  });
  const code = await new Promise<number>((resolve, reject) => {
    ws.on('close', (c) => resolve(c));
    ws.on('error', reject);
  });
  // 管理端先发关闭帧再断开；客户端收到的是心跳超时的关闭码，或者没收到关闭帧时是 1006
  expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(code);
  // 4001 是"账号已停用"，使用端收到会删掉保存的凭据，心跳超时不能用它（p2-manager design.md 决策 5）
  expect(CLOSE_CODES.heartbeatTimeout).toBe(4004);
});

test('正常回 pong 的连接不会因心跳断开', async () => {
  gw = await startTestGateway({ heartbeat: { intervalMs: 50, timeoutMs: 200 } });
  const client = await gw.connectClient('client-agent-a');
  await new Promise((r) => setTimeout(r, 600));
  expect(client.isOpen).toBe(true);
});

test('未知路径回 404，不升级', async () => {
  gw = await startTestGateway();
  const r = await gw.connect('/admin', gw.clientToken('client-agent-a'));
  expect(r).toEqual({ ok: false, status: 404 });
});

test('路径带查询串时按路径鉴权', async () => {
  gw = await startTestGateway();
  const r = await gw.connect('/agent?x=1', gw.agentToken('agent-a'));
  expect(r.ok).toBe(true);
});

test('不是 WebSocket 升级的 HTTPS 请求回 426', async () => {
  gw = await startTestGateway();
  const status = await new Promise<number>((resolve, reject) => {
    const req = https.get({ host: 'localhost', port: gw!.port, path: '/client', ca: gw!.ca }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
  });
  expect(status).toBe(426);
});

test('鉴权失败的日志不含 Authorization 头里的任何内容', async () => {
  gw = await startTestGateway();
  await gw.connect('/agent', undefined, { header: 'Bearer WRONG-TOKEN-VALUE' });
  await gw.connect('/client', undefined, { header: 'Basic QUJD' });
  await gw.connect('/client', undefined);
  const entries = gw.logs().filter((e) => e.event === 'auth_failed');
  expect(entries).toHaveLength(3);
  expect(gw.logLines.join('\n')).not.toMatch(/WRONG-TOKEN-VALUE|QUJD/);
});

test('网关关闭时现有连接以 1001 关闭', async () => {
  gw = await startTestGateway();
  const client = await gw.connectClient('client-agent-a');
  const g = gw;
  gw = undefined;
  const closing = g.close();
  const info = await client.closed;
  await closing;
  expect([CLOSE_CODES.shutdown, 1006]).toContain(info.code);
});
