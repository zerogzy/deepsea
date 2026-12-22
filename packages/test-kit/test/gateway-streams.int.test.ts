// 测试连接经 test-kit 网关收发流帧（p1b-files-and-streams 任务 3.1 的验证；管理端从任务 4.3 起转发流帧）。
import { afterEach, expect, test } from 'vitest';
import { streamEndFrame, streamErrorFrame } from '../../protocol/src/index.ts';
import type { StreamFrame } from '../../protocol/src/index.ts';
import { startTestGateway } from '../src/index.ts';
import type { TestConnection, TestGateway } from '../src/index.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

/** 使用端打开一个下载流，模拟中转端回成功；返回中转端看到的 cid。 */
async function open(client: TestConnection, agent: TestConnection, streamId: number): Promise<string> {
  client.send({ ch: 'rpc', id: `open-${streamId}`, method: 'fs.download', params: { streamId, path: 'x' } });
  const req = await agent.next((f) => f.ch === 'rpc' && f.method === 'fs.download' && f.params.streamId === streamId);
  agent.send({ ch: 'rpc', id: req.id, result: { size: 0, mtimeMs: 0 } });
  await client.next((f) => f.ch === 'rpc' && f.id === `open-${streamId}`);
  return req.cid as string;
}

test('使用端发的每种操作码经网关到中转端，加上 cid，内容一致', async () => {
  gw = await startTestGateway();
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  const frames: StreamFrame[] = [
    { op: 'data', streamId: 1, data: new Uint8Array(65536).fill(3) },
    { op: 'credit', streamId: 1, credit: 4096 },
    streamEndFrame(1),
    { op: 'cancel', streamId: 1 },
  ];
  const cid = await open(client, agent, 1);
  for (const f of frames) client.sendStream(f);
  for (const f of frames) expect(await agent.nextStream()).toEqual({ ...f, cid });
});

test('中转端发的每种操作码经网关到使用端，去掉 cid，内容一致', async () => {
  gw = await startTestGateway();
  const agent = await gw.connectAgent('agent-a');
  const client = await gw.connectClient('client-agent-a');
  // END 和 ERROR 会结束流，各用一个流
  const cid1 = await open(client, agent, 1);
  const cid2 = await open(client, agent, 2);
  const frames: Array<[StreamFrame, string]> = [
    [{ op: 'data', streamId: 1, data: Uint8Array.from([1, 2, 3]) }, cid1],
    [{ op: 'data_stderr', streamId: 1, data: Uint8Array.from([4]) }, cid1],
    [{ op: 'credit', streamId: 1, credit: 1 }, cid1],
    [streamEndFrame(1, { bytes: 3 }), cid1],
    [streamErrorFrame(2, { code: 'CANCELLED', message: 'cancelled' }), cid2],
  ];
  for (const [f, cid] of frames) agent.sendStream({ ...f, cid });
  for (const [f] of frames) expect(await client.nextStream()).toEqual(f);
});
