// 场景测试：stream-channel / 流的结束、使用端取消流、连接断开时流结束（流式执行，宿主机也跑的部分：收到的帧）。
// 依据：specs/stream-channel/spec.md「流的结束」「使用端取消流」「连接断开时流结束」；design.md 决策 4、5。
// "命令启动的进程是否已结束"依赖 Linux 进程组，放在 process-end.linux.test.ts。下载、上传版本留给第 7 组。
//
// 宿主机上的命令只用 bash 内建命令空转（../stream-helpers.ts 的 busyCommand），中转端只结束 shell 本身也不会留下进程。
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir, startTcpProxy, startTestAgent, startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import { CLIENT, Cleanups, setup, waitUntil } from '../session-helpers.ts';
import {
  busyCommand,
  expectEnd,
  expectError,
  isTerminal,
  minimalClaude,
  openExecStream,
  readStream,
  sendExecStream,
  sid,
} from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('stream-channel / 流的结束（流式执行）', () => {
  test('stream-channel / 流的结束（流式执行）：成功时恰好一个 END，载荷是 exitCode、signal、timedOut；之后这个流不再有任何帧', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: 'echo hi', cwd: makeTempDir('streamlife') });
    const o = await readStream(client, 1);
    expect(o.stdout.toString('utf8')).toBe('hi\n');
    expect(expectEnd(o)).toEqual({ exitCode: 0, signal: null, timedOut: false });
    expect(o.frames.filter(isTerminal)).toHaveLength(1);
    await client.expectNoStream(sid(1), 500);
  }, 20_000);

  test('stream-channel / 流的结束（流式执行）：取消后恰好一个 ERROR CANCELLED，之后这个流不再有任何帧（不再有 END）', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: busyCommand(20), cwd: makeTempDir('streamlife') });
    client.sendStream({ op: 'cancel', streamId: 1 });
    const o = await readStream(client, 1);
    expectError(o, 'CANCELLED');
    await client.expectNoStream(sid(1), 500);
  }, 20_000);
});

describe('stream-channel / 使用端取消流（流式执行，宿主机）', () => {
  test('stream-channel / 使用端取消流 / 取消流式执行（宿主机，不检查子进程）：使用端收到这个流的 ERROR，错误码 CANCELLED', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: busyCommand(20, 'echo started; '), cwd: makeTempDir('streamlife') });
    // 前提：命令已经在运行
    const f = await client.nextStream(sid(1));
    expect(f.op).toBe('data');
    client.sendStream({ op: 'cancel', streamId: 1 });
    const o = await readStream(client, 1);
    expectError(o, 'CANCELLED');
    expect(client.isOpen).toBe(true);
  }, 20_000);

  test('stream-channel / 使用端取消流 / 打开后不等结果立即取消（宿主机，不检查子进程）：RPC 以 CANCELLED 失败且没有流帧，或打开成功后收到 ERROR CANCELLED', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const rpcId = sendExecStream(client, { streamId: 1, command: busyCommand(20), cwd: makeTempDir('streamlife') });
    client.sendStream({ op: 'cancel', streamId: 1 });
    const res = await client.next(isResponse(rpcId));
    if (res.error !== undefined) {
      // 情况一：打开的 RPC 以 CANCELLED 失败，这个流 ID 上没有任何流帧
      expect(res.error.code).toBe('CANCELLED');
      await client.expectNoStream(sid(1), 500);
    } else {
      // 情况二：打开成功，随后收到这个流的 ERROR CANCELLED（不是 END）
      expect(res.result).toEqual({});
      const o = await readStream(client, 1);
      expectError(o, 'CANCELLED');
      expect(o.stdout.length).toBe(0);
      await client.expectNoStream(sid(1), 500);
    }
    expect(client.isOpen).toBe(true);
  }, 20_000);
});

describe('stream-channel / 连接断开时流结束 / 中转端和管理端断开（宿主机）', () => {
  test('stream-channel / 连接断开时流结束 / 中转端和管理端断开（宿主机，不检查进程）：重连后中转端不再为这个流发任何帧', async () => {
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const proxy = await startTcpProxy(gw.port);
    cleanups.add(() => proxy.close());
    const agent = await startTestAgent(gw, { claude: minimalClaude(), via: proxy });
    cleanups.add(() => agent.close());
    const client = await gw.connectClient(CLIENT);

    // 命令每 0.2 秒输出一行：中转端如果没结束它，重连后还会为这个流发 DATA。
    // 宿主机上 sleep 是子进程，中转端只结束 shell 时最多留下一个 0.2 秒的 sleep，它自己很快结束。
    const command = 'while [ $SECONDS -lt 20 ]; do echo tick; sleep 0.2; done';
    await openExecStream(client, { streamId: 1, command, cwd: makeTempDir('streamlife') });
    // 前提：命令已经在输出
    const first = await client.nextStream(sid(1));
    expect(first.op).toBe('data');

    const onlineBefore = gw.logs().filter((e) => e.event === 'agent_online').length;
    proxy.dropAll();
    // 管理端发现中转端离线，对这个流给使用端发 ERROR AGENT_OFFLINE（gateway-routing 的行为，这里作为断线确实发生的前提）
    const rest = await readStream(client, 1);
    expectError(rest, 'AGENT_OFFLINE');

    // 中转端按退避重连，管理端重新登记它上线
    await waitUntil(() => gw.logs().filter((e) => e.event === 'agent_online').length > onlineBefore, 5000, 'agent back online');
    await agent.waitConnected(5000);
    await client.expectNoStream(sid(1), 1000);

    // 使用端在同一条连接上用同一个流 ID 再开一个流：如果旧的命令还在、中转端还为它发帧（使用端连接的 cid 没变，
    // 管理端会把它们当成新流的帧转来），新流里就会混进 tick；中转端的旧登记没注销时，打开会失败。
    await openExecStream(client, { streamId: 1, command: 'echo new', cwd: makeTempDir('streamlife') });
    const o = await readStream(client, 1);
    expect(o.stdout.toString('utf8')).toBe('new\n');
    expect(expectEnd(o)).toEqual({ exitCode: 0, signal: null, timedOut: false });
    await client.expectNoStream(sid(1), 1000);
  }, 30_000);
});
