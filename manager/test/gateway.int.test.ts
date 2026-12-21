// 网关在 WebSocket 层面的细节（场景测试之外的补充）：限速日志不含帧内容、心跳超时、未知路径、普通 HTTP 请求。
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

test('使用端超限的日志只有连接、路径和超限种类，没有帧内容', async () => {
  gw = await startTestGateway({ limits: { client: { framesBurst: 2, framesPerSec: 0.5 } } });
  await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  const marker = 'FRAME-CONTENT-MARKER';
  for (let i = 0; i < 3; i++) client.send({ ch: 'rpc', id: `r${i}`, method: 'session.send', params: { sid: 's', message: { type: 'user', message: { role: 'user', content: marker } } } });
  expect((await client.closed).code).toBe(CLOSE_CODES.rateLimited);
  const entry = await gw.waitForLog('rate_limited');
  expect(entry).toMatchObject({ path: '/client', kind: 'frames', cid: expect.any(String) });
  expect(gw.logLines.join('\n')).not.toContain(marker);
});

// 统一审查第 1 轮功能-3（管理端）：超限后只发关闭帧的话，ws 在 CLOSING 状态下照常读、照常解析，
// 不配合关闭的对端最多还能被读 30 秒（ws 默认的关闭超时）。
test('使用端超限被 1008 关闭后不回关闭帧：管理端很快断开 TCP，不再读它', async () => {
  gw = await startTestGateway({ limits: { client: { framesBurst: 2, framesPerSec: 0.5 } } });
  await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  // 不读 socket：收不到关闭帧，也就不会回关闭帧
  (client.ws as unknown as { _socket: { pause(): void } })._socket.pause();
  for (let i = 0; i < 3; i++) client.send({ ch: 'rpc', id: `r${i}`, method: 'session.list' });
  await gw.waitForLog('rate_limited');
  const t0 = Date.now();
  // 不配合的对端继续发数据
  const flood = setInterval(() => {
    if (client.ws.readyState === WebSocket.OPEN) client.send({ ch: 'rpc', id: 'x', method: 'session.list' });
  }, 20);
  try {
    await gw.waitForLog('client_disconnected', undefined, 5000);
  } finally {
    clearInterval(flood);
  }
  expect(Date.now() - t0).toBeLessThan(3000);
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
  // 管理端先发关闭帧再断开；客户端收到的是 4001，或者没收到关闭帧时是 1006
  expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(code);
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
