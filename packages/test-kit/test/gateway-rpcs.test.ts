// 测试网关的 RPC 记录器（p1c design.md 决策 14）：记下管理端转发给中转端的每个请求的方法和参数。
import { afterEach, expect, test } from 'vitest';
import { startTestGateway } from '../src/index.ts';
import type { TestGateway } from '../src/index.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

test('recordRpcs 为 true 时按顺序记下转发给中转端的方法和参数', async () => {
  gw = await startTestGateway({ agents: ['agent-a', 'agent-b'], recordRpcs: true });
  const agentA = await gw.connectAgent('agent-a');
  const agentB = await gw.connectAgent('agent-b');
  const clientA = await gw.connectClient('client-agent-a');
  const clientB = await gw.connectClient('client-agent-b');
  clientA.send({ ch: 'rpc', id: 'r1', method: 'session.list', params: {} });
  await agentA.next((f) => f.ch === 'rpc' && f.method === 'session.list');
  clientB.send({ ch: 'rpc', id: 'r2', method: 'exec', params: { command: 'echo hi', cwd: '/tmp' } });
  await agentB.next((f) => f.ch === 'rpc' && f.method === 'exec');
  expect(gw.rpcs).toEqual([
    { agentId: 'agent-a', method: 'session.list', params: {} },
    { agentId: 'agent-b', method: 'exec', params: { command: 'echo hi', cwd: '/tmp' } },
  ]);
});

test('没转发出去的请求（不合法、中转端离线）不记', async () => {
  gw = await startTestGateway({ recordRpcs: true });
  const client = await gw.connectClient('client-agent-a');
  client.send({ ch: 'rpc', id: 'r1', method: 'session.list', params: {} });
  const offline = await client.next((f) => f.ch === 'rpc' && f.id === 'r1');
  expect(offline.error.code).toBe('AGENT_OFFLINE');
  const agent = await gw.connectAgent('agent-a');
  client.send({ ch: 'rpc', id: 'r2', method: 'exec', params: {} });
  const bad = await client.next((f) => f.ch === 'rpc' && f.id === 'r2');
  expect(bad.error.code).toBe('BAD_REQUEST');
  await agent.expectNoFrame((f) => f.ch === 'rpc', 200);
  expect(gw.rpcs).toEqual([]);
});

test('重启网关后接着记', async () => {
  gw = await startTestGateway({ recordRpcs: true });
  await gw.restart();
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  client.send({ ch: 'rpc', id: 'r1', method: 'session.list', params: {} });
  await agent.next((f) => f.ch === 'rpc');
  expect(gw.rpcs).toEqual([{ agentId: 'agent-a', method: 'session.list', params: {} }]);
});

test('默认不记', async () => {
  gw = await startTestGateway();
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  client.send({ ch: 'rpc', id: 'r1', method: 'session.list', params: {} });
  await agent.next((f) => f.ch === 'rpc');
  expect(gw.rpcs).toEqual([]);
});
