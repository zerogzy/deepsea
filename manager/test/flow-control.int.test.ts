// 网关流控的补充测试（p1b-files-and-streams 任务 5.2 的验证）：合法的最大突发不被误断。
//
// 按踩坑要点"加'超过就断开'的上限前……测合法的最大突发一次写出不会被误断"：
// 8 个下载流各送满一个额度（512 KiB）的同时，中转端回一条接近帧上限（16 MiB）的 exec 响应。
// 使用端照常读。连接不断开；一条 16 MiB 的响应交给 ws 时积压就超过 8 MiB，所以可以发 client_flow，
// 但积压降下来后要发 paused: false，会话事件随后照常送达（用户决定，见 tasks.md 5.2）。
import { EXEC_MAX_OUTPUT_BYTES, MAX_FRAME_BYTES, MAX_STREAMS_PER_CONNECTION, STREAM_MAX_DATA_BYTES, STREAM_WINDOW_BYTES } from '@deepsea/protocol';
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { CLIENT_FLOW_PAUSE_BYTES } from '../src/gateway.ts';
import { startTestGateway, underlyingSocket } from '../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../packages/test-kit/src/index.ts';
import { isEvent, isRequest, isResponse, sendRpc, subscribe } from './scenarios/helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

const isClientFlow = (f: unknown): boolean => typeof f === 'object' && f !== null && (f as { type?: unknown }).type === 'client_flow';

test('合法的最大突发：8 个流各送满额度，同时回一条近 16 MiB 的响应，连接不断开，client_flow 成对，会话事件照常送达', async () => {
  gw = await startTestGateway();
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  const cid = await subscribe(client, agent, 's1');

  // 打开 8 个下载流
  for (let id = 1; id <= MAX_STREAMS_PER_CONNECTION; id++) {
    sendRpc(client, `open-${id}`, 'fs.download', { streamId: id, path: `/tmp/deepsea-test-${id}` });
    const req = await agent.next((f) => isRequest(f) && f.method === 'fs.download' && f.params?.streamId === id);
    agent.send({ ch: 'rpc', id: req.id, result: { size: STREAM_WINDOW_BYTES, mtimeMs: 0 } });
    expect((await client.next(isResponse(`open-${id}`))).error).toBeUndefined();
  }
  // 一条大输出的 exec
  sendRpc(client, 'big', 'exec', { command: 'cat big' });
  const execReq = await agent.next((f) => isRequest(f) && f.method === 'exec');
  const half = EXEC_MAX_OUTPUT_BYTES - 1024;
  const response = JSON.stringify({
    ch: 'rpc',
    id: execReq.id,
    result: { exitCode: 0, signal: null, stdout: 'o'.repeat(half), stderr: 'e'.repeat(half), timedOut: false, truncated: false },
  });
  // 前提：这条响应确实接近帧上限，并且一条就超过使用端连接的高水位
  expect(response.length).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  expect(response.length).toBeGreaterThan(CLIENT_FLOW_PAUSE_BYTES);

  // 每个流先送一半额度，再送响应，再送另一半
  const chunk = new Uint8Array(STREAM_MAX_DATA_BYTES).fill(7);
  const perStream = STREAM_WINDOW_BYTES / STREAM_MAX_DATA_BYTES;
  const sendHalf = () => {
    for (let id = 1; id <= MAX_STREAMS_PER_CONNECTION; id++) {
      for (let i = 0; i < perStream / 2; i++) agent.sendStream({ op: 'data', streamId: id, data: chunk, cid });
    }
  };
  sendHalf();
  agent.sendRaw(response);
  sendHalf();

  // 使用端照常读：全部流数据和响应都送达
  const res = await client.next(isResponse('big'), 30_000);
  expect((res.result as { stdout: string }).stdout.length).toBe(half);
  let bytes = 0;
  while (bytes < MAX_STREAMS_PER_CONNECTION * STREAM_WINDOW_BYTES) {
    const f = await client.nextStream((s) => s.op === 'data', 30_000);
    if (f.op === 'data') bytes += f.data.byteLength;
  }
  expect(bytes).toBe(MAX_STREAMS_PER_CONNECTION * STREAM_WINDOW_BYTES);

  // client_flow：paused: true 之后必须有 paused: false（只在状态变化时发，所以成对出现）
  const flows = () => agent.frames.filter(isClientFlow) as Array<{ cid: string; paused: boolean }>;
  // 前提：近 16 MiB 的响应交给 ws 时积压必然超过 8 MiB，所以至少暂停过一次；这样下面"成对"的断言才有意义
  expect(flows().some((f) => f.paused)).toBe(true);
  await agent.next((f) => isClientFlow(f) && (f as { paused?: unknown }).paused === false, 10_000);
  const seen = flows();
  expect(seen.every((f) => f.cid === cid)).toBe(true);
  expect(seen.map((f) => f.paused)).toEqual(seen.map((_, i) => i % 2 === 0));
  expect(seen.length % 2).toBe(0);

  // 会话事件随后照常送达
  agent.send({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant' }, cid });
  expect(await client.next(isEvent('s1'), 10_000)).toMatchObject({ seq: 1 });

  // 两条连接都没断开，管理端没有按积压断开任何连接
  expect(client.ws.readyState).toBe(WebSocket.OPEN);
  expect(agent.ws.readyState).toBe(WebSocket.OPEN);
  expect(gw.logs().some((e) => e.event === 'send_buffer_full' || e.event === 'agent_offline' || e.event === 'client_disconnected')).toBe(false);
}, 60_000);

test('中转端在使用端暂停期间重新上线：新连接先收到这个 cid 的 client_flow paused: true，使用端恢复读取后收到 paused: false（统一审查第 1 轮 F-manager-1）', async () => {
  gw = await startTestGateway({ heartbeat: { intervalMs: 1000, timeoutMs: 30_000 } });
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  const cid = await subscribe(client, agent, 's1');
  // 使用端停止读取，中转端推大事件，直到管理端报出对这条连接的积压
  underlyingSocket(client).pause();
  const pad = 'p'.repeat(256 * 1024);
  for (let seq = 1; !agent.frames.some((f) => isClientFlow(f) && (f as { paused?: unknown }).paused === true) && seq <= 200; seq++) {
    agent.send({ ch: 'session', sid: 's1', seq, msg: { type: 'assistant', pad }, cid });
    await new Promise((r) => setTimeout(r, 5));
  }
  // 前提：已经暂停
  expect(agent.frames.some((f) => isClientFlow(f) && (f as { paused?: unknown }).paused === true), '管理端没有报出积压').toBe(true);

  // 中转端断开，再连上：新连接不知道之前的暂停状态
  agent.ws.terminate();
  await new Promise((r) => setTimeout(r, 100));
  const agent2 = await gw.connectAgent('agent-a');
  const first = await agent2.next((f) => isClientFlow(f), 5000);
  expect(first).toMatchObject({ ch: 'ctl', type: 'client_flow', cid, paused: true });

  // 使用端恢复读取：积压降下来后发 paused: false
  underlyingSocket(client).resume();
  await agent2.next((f) => isClientFlow(f) && (f as { paused?: unknown }).paused === false, 30_000);
}, 60_000);
