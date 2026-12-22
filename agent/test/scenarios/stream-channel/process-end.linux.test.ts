// 场景测试（Linux 专有）：流式执行的命令在取消、使用端断开、违规、中转端和管理端断开时，连同子进程一起结束。
// 依据：specs/stream-channel/spec.md「使用端取消流」「连接断开时流结束」「超出额度只结束这一个流」（执行的命令被结束）；
// design.md 决策 4、5（取消、client_gone、断开、违规都向整个进程组发 SIGKILL）。
// 在开发 VM 里跑（pnpm test:vm）。找进程的方法见 ../proc-helpers.ts。
//
// 规格没有规定进程在多久之内结束（终止帧可能先于进程退出发出），这里给 3 秒，期间轮询。
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir, startTcpProxy, startTestAgent, startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import { killMarked, liveMarked, markPrefix, newMarker, waitMarkedCount, waitMarkedGone } from '../proc-helpers.ts';
import { CLIENT, Cleanups, setup, waitUntil } from '../session-helpers.ts';
import { expectError, minimalClaude, openExecStream, readStream, sendExecStream, sid, sleepMs } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(async () => {
  await cleanups.run();
  killMarked();
});

const GONE_WITHIN_MS = 3000;

describe('stream-channel / 使用端取消流（Linux）', () => {
  test('stream-channel / 使用端取消流 / 取消流式执行：收到 ERROR CANCELLED，命令启动的两个 sleep 都已结束', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const marker = newMarker();
    await openExecStream(client, { streamId: 1, command: `${markPrefix(marker)}sleep 100 & sleep 100; wait`, cwd: makeTempDir('streamproc') });
    // 前提：两个 sleep 都已启动
    await waitMarkedCount(marker, 'sleep', 2);

    client.sendStream({ op: 'cancel', streamId: 1 });
    const o = await readStream(client, 1);
    expectError(o, 'CANCELLED');
    await waitMarkedGone(marker, 'sleep', GONE_WITHIN_MS);
  }, 20_000);

  test('stream-channel / 使用端取消流 / 打开后不等结果立即取消：两种结果之一，两种情况下 sleep 都已结束', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const marker = newMarker();
    const rpcId = sendExecStream(client, { streamId: 1, command: `${markPrefix(marker)}sleep 100`, cwd: makeTempDir('streamproc') });
    client.sendStream({ op: 'cancel', streamId: 1 });
    const res = await client.next(isResponse(rpcId));
    if (res.error !== undefined) {
      expect(res.error.code).toBe('CANCELLED');
      await client.expectNoStream(sid(1), 300);
    } else {
      expect(res.result).toEqual({});
      const o = await readStream(client, 1);
      expectError(o, 'CANCELLED');
    }
    await waitMarkedGone(marker, 'sleep', GONE_WITHIN_MS);
    // 结束之后也不会再冒出来（进程组被整个结束，不会有晚启动的 sleep）
    await sleepMs(500);
    expect(liveMarked(marker, 'sleep')).toEqual([]);
  }, 20_000);
});

describe('stream-channel / 连接断开时流结束（Linux）', () => {
  test('stream-channel / 连接断开时流结束 / 流式执行中使用端断开：命令启动的两个 sleep 都已结束', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const marker = newMarker();
    await openExecStream(client, { streamId: 1, command: `${markPrefix(marker)}sleep 100 & sleep 100; wait`, cwd: makeTempDir('streamproc') });
    await waitMarkedCount(marker, 'sleep', 2);

    client.terminate();
    await client.closed;
    await waitMarkedGone(marker, 'sleep', GONE_WITHIN_MS);
  }, 20_000);

  test('stream-channel / 连接断开时流结束 / 中转端和管理端断开：中转端结束这个 sleep 进程', async () => {
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const proxy = await startTcpProxy(gw.port);
    cleanups.add(() => proxy.close());
    const agent = await startTestAgent(gw, { claude: minimalClaude(), via: proxy });
    cleanups.add(() => agent.close());
    const client = await gw.connectClient(CLIENT);

    const marker = newMarker();
    await openExecStream(client, { streamId: 1, command: `${markPrefix(marker)}sleep 100`, cwd: makeTempDir('streamproc') });
    await waitMarkedCount(marker, 'sleep', 1);

    proxy.dropAll();
    await waitUntil(() => !agent.agent.connection.connected, 2000, 'agent notices the disconnect');
    await waitMarkedGone(marker, 'sleep', GONE_WITHIN_MS);
    // 重连后不再为这个流发任何帧（使用端先收到管理端发的 AGENT_OFFLINE）
    const o = await readStream(client, 1);
    expectError(o, 'AGENT_OFFLINE');
    await agent.waitConnected(5000);
    await client.expectNoStream(sid(1), 1000);
  }, 20_000);
});

describe('stream-channel / 超出额度只结束这一个流（Linux）', () => {
  test('stream-channel / 超出额度只结束这一个流 / 补回的额度超过收到的数据（流式执行）：ERROR BAD_REQUEST，执行的命令被结束', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const marker = newMarker();
    await openExecStream(client, { streamId: 1, command: `${markPrefix(marker)}sleep 100 & sleep 100; wait`, cwd: makeTempDir('streamproc') });
    await waitMarkedCount(marker, 'sleep', 2);

    client.sendStream({ op: 'credit', streamId: 1, credit: 100 });
    const o = await readStream(client, 1);
    expectError(o, 'BAD_REQUEST');
    await waitMarkedGone(marker, 'sleep', GONE_WITHIN_MS);
    expect(client.isOpen).toBe(true);
  }, 20_000);
});
