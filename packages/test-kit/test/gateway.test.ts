// 网关测试脚手架本身（tasks 4.2）：能启动管理端、完成握手，连接和日志工具按说明工作。
import { afterEach, expect, test } from 'vitest';
import { DEFAULT_LIMITS } from '../../../manager/src/config.ts';
import { startTestGateway } from '../src/index.ts';
import type { TestGateway } from '../src/index.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

test('启动管理端，中转端和使用端都能完成握手', async () => {
  gw = await startTestGateway();
  expect(gw.port).toBeGreaterThan(0);
  expect(gw.url).toBe(`wss://localhost:${gw.port}`);
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  expect(agent.isOpen).toBe(true);
  expect(client.isOpen).toBe(true);
});

test('每次启动的端口、CA 和 token 都不同', async () => {
  gw = await startTestGateway();
  const other = await startTestGateway();
  try {
    expect(other.port).not.toBe(gw.port);
    expect(other.ca).not.toBe(gw.ca);
    expect(other.agentToken('agent-a')).not.toBe(gw.agentToken('agent-a'));
  } finally {
    await other.close();
  }
});

test('connect 在握手被拒绝时返回 HTTP 状态码', async () => {
  gw = await startTestGateway();
  const r = await gw.connect('/agent', 'not-a-real-token');
  expect(r).toEqual({ ok: false, status: 401 });
});

test('未知的中转端或使用端名字直接报错', async () => {
  gw = await startTestGateway();
  await expect(gw.connectAgent('nope')).rejects.toThrow();
  expect(() => gw!.clientToken('nope')).toThrow();
});

test('配置按选项生成：多台中转端、指定的使用端绑定、覆盖的限速和心跳', async () => {
  gw = await startTestGateway({
    agents: ['a1', 'a2'],
    clients: [{ name: 'c1', agentId: 'a2' }],
    limits: { client: { framesBurst: 3 } },
    heartbeat: { intervalMs: 100 },
  });
  expect(gw.config.agents.map((a) => a.id)).toEqual(['a1', 'a2']);
  expect(gw.config.clients).toEqual([expect.objectContaining({ name: 'c1', agentId: 'a2' })]);
  expect(gw.config.limits.client.framesBurst).toBe(3);
  expect(gw.config.limits.client.framesPerSec).toBe(DEFAULT_LIMITS.client.framesPerSec);
  expect(gw.config.heartbeat.intervalMs).toBe(100);
  // 配置里只有哈希
  expect(JSON.stringify(gw.config)).not.toContain(gw.agentToken('a1'));
});

test('next 按条件取帧、超时报错；expectNoFrame 遇到帧报错；close 后 closed 带关闭码', async () => {
  gw = await startTestGateway();
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  client.send({ ch: 'rpc', id: 'r1', method: 'session.list', params: {} });
  const req = await agent.next((f) => f.ch === 'rpc');
  expect(req.method).toBe('session.list');
  await expect(agent.next((f) => f.ch === 'nothing', 50)).rejects.toThrow(/no matching frame/);
  agent.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
  await expect(client.expectNoFrame((f) => f.ch === 'rpc', 300)).rejects.toThrow(/unexpected frame/);
  const info = await client.close(1000);
  expect(info.code).toBe(1000);
});

test('waitForLog 能等到网关写的日志', async () => {
  gw = await startTestGateway();
  await gw.connect('/client', 'wrong');
  const entry = await gw.waitForLog('auth_failed');
  expect(entry.path).toBe('/client');
});

test('restart 后用同一个端口、同样的 token 能重新连上，旧连接已断开', async () => {
  gw = await startTestGateway();
  const port = gw.port;
  const agent = await gw.connectAgent('agent-a');
  await gw.restart(50);
  await agent.closed;
  const again = await gw.connectAgent('agent-a');
  expect(again.isOpen).toBe(true);
  expect(gw.port).toBe(port);
});

test('restart 带 revokeClients：删掉的使用端握手回 401，其他使用端和中转端照常', async () => {
  gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
  const revokedToken = gw.clientToken('client-agent-a');
  await gw.restart(0, { revokeClients: ['client-agent-a'] });
  expect(await gw.connect('/client', revokedToken)).toEqual({ ok: false, status: 401 });
  const other = await gw.connectClient('client-agent-b');
  expect(other.isOpen).toBe(true);
  const agent = await gw.connectAgent('agent-a');
  expect(agent.isOpen).toBe(true);
  expect(gw.config.clients.map((c) => c.name)).toEqual(['client-agent-b']);
});

test('restart 的 revokeClients 里有不认识的使用端时报错，网关不重启', async () => {
  gw = await startTestGateway();
  await expect(gw.restart(0, { revokeClients: ['no-such-client'] })).rejects.toThrow('unknown client no-such-client');
  // 出错时网关保持原样，还能连
  expect((await gw.connectClient('client-agent-a')).isOpen).toBe(true);
});
