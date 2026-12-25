// 场景测试：agent-exec / 流式执行命令、流式执行的超时（宿主机也跑的部分）。
// 依据：specs/agent-exec/spec.md「流式执行命令」「流式执行的超时」；design.md 决策 2、5。
// "命令超时"里"两个 sleep 都已结束"依赖 Linux 进程组，放在 stream-timeout.linux.test.ts。
//
// 拓扑：test-kit 网关 + startTestAgent（exec 用 testShell，宿主机上是 Git Bash）+ 使用端测试连接。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { EXEC_MAX_OUTPUT_BYTES, EXEC_MAX_TIMEOUT_MS } from '@deepsea/protocol';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedStreamFrame } from '../../../../packages/test-kit/src/index.ts';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import { Cleanups, setup } from '../session-helpers.ts';
import {
  blocksCommand,
  blocksData,
  busyCommand,
  callExecStream,
  expectEnd,
  expectResultBeforeFrames,
  minimalClaude,
  openExecStream,
  readStream,
  sendExecStream,
  sid,
} from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-exec / 流式执行命令', () => {
  test('agent-exec / 流式执行命令 / 输出边产生边送：1.5 秒内收到 a，之后收到 b，最后 END exitCode 0、timedOut false', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const dir = makeTempDir('execstream');
    const start = Date.now();
    const rpcId = sendExecStream(client, { streamId: 1, command: 'echo a; sleep 2; echo b', cwd: dir });
    const res = await client.next(isResponse(rpcId));
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});

    const arrivals: Array<{ f: ReceivedStreamFrame; at: number }> = [];
    const o = await readStream(client, 1, { onFrame: (f, at) => arrivals.push({ f, at }) });
    expect(o.stdout.toString('utf8')).toBe('a\nb\n');
    expect(o.stderr.length).toBe(0);
    expect(expectEnd(o)).toEqual({ exitCode: 0, signal: null, timedOut: false });

    // a 在命令开始后 1.5 秒内到达；b 在 a 之后（不是攒到最后一起送）
    let acc = '';
    let aAt: number | undefined;
    let bAt: number | undefined;
    for (const { f, at } of arrivals) {
      if (f.op !== 'data') continue;
      acc += Buffer.from(f.data).toString('utf8');
      if (aAt === undefined && acc.startsWith('a\n')) aAt = at;
      if (bAt === undefined && acc === 'a\nb\n') bAt = at;
    }
    expect(aAt).toBeDefined();
    expect(bAt).toBeDefined();
    expect(aAt! - start).toBeLessThan(1500);
    expect(bAt!).toBeGreaterThan(aAt!);
    expectResultBeforeFrames(client, rpcId, 1);
  }, 20_000);

  test('agent-exec / 流式执行命令 / 标准输出和标准错误分开：DATA 合起来是 out，DATA_STDERR 合起来是 err，exitCode 3', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: 'echo out; echo err >&2; exit 3', cwd: makeTempDir('execstream') });
    const o = await readStream(client, 1);
    expect(o.stdout.toString('utf8')).toBe('out\n');
    expect(o.stderr.toString('utf8')).toBe('err\n');
    expect(expectEnd(o)).toEqual({ exitCode: 3, signal: null, timedOut: false });
  }, 20_000);

  test('agent-exec / 流式执行命令 / 传入标准输入：cat 读到 abc，exitCode 0', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: 'cat', stdin: 'abc', cwd: makeTempDir('execstream') });
    const o = await readStream(client, 1);
    expect(o.stdout.toString('utf8')).toBe('abc');
    expect(expectEnd(o).exitCode).toBe(0);
  }, 20_000);

  test('agent-exec / 流式执行命令（补充）：没给 stdin 时标准输入立即关闭，cat 立即结束、没有输出', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: 'cat', cwd: makeTempDir('execstream') });
    const o = await readStream(client, 1);
    expect(o.stdout.length).toBe(0);
    expect(expectEnd(o)).toEqual({ exitCode: 0, signal: null, timedOut: false });
  }, 20_000);

  test('agent-exec / 流式执行命令 / 输出超过 exec 的上限：20 MiB 收到的和命令写出的完全一致，exitCode 0', async () => {
    const blocks = 5120; // 5120 × 4096 = 20 MiB
    const expected = blocksData(blocks);
    // 前提：确实超过 exec 的输出上限
    expect(expected.length).toBe(20 * 1024 * 1024);
    expect(expected.length).toBeGreaterThan(EXEC_MAX_OUTPUT_BYTES);

    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: blocksCommand(blocks), cwd: makeTempDir('execstream') });
    const o = await readStream(client, 1, { credit: true, frameTimeoutMs: 10_000 });
    expect(expectEnd(o)).toEqual({ exitCode: 0, signal: null, timedOut: false });
    expect(o.stdout.length).toBe(expected.length);
    expect(o.stdout.equals(expected)).toBe(true);
  }, 120_000);

  test('agent-exec / 流式执行命令 / 工作目录不存在：RPC 返回 EXEC_FAILED，没有流帧', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const missing = path.join(makeTempDir('execstream'), 'no-such-dir');
    expect(existsSync(missing)).toBe(false);
    const res = await callExecStream(client, { streamId: 1, command: 'echo hi', cwd: missing });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe('EXEC_FAILED');
    await client.expectNoStream(sid(1), 500);
  }, 20_000);
});

describe('agent-exec / 流式执行的超时', () => {
  test('agent-exec / 流式执行的超时 / 命令超时（宿主机，不检查子进程）：收到 started，约 0.5 秒后 END timedOut 为 true', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const start = Date.now();
    await openExecStream(client, { streamId: 1, command: busyCommand(20, 'echo started; '), cwd: makeTempDir('execstream'), timeoutMs: 500 });
    const o = await readStream(client, 1);
    const elapsed = Date.now() - start;
    expect(o.stdout.toString('utf8')).toBe('started\n');
    expect(expectEnd(o).timedOut).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(3000);
  }, 20_000);

  test('agent-exec / 流式执行的超时 / 超时取值超出范围：timeoutMs 大于 10 分钟返回 BAD_REQUEST，没有执行命令', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    const dir = makeTempDir('execstream');
    const witness = path.join(dir, 'ran');
    expect(EXEC_MAX_TIMEOUT_MS).toBe(10 * 60_000);
    const res = await callExecStream(client, { streamId: 1, command: 'echo x > ran', cwd: dir, timeoutMs: EXEC_MAX_TIMEOUT_MS + 1 });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe('BAD_REQUEST');
    await client.expectNoStream(sid(1), 500);
    expect(existsSync(witness)).toBe(false);
  }, 20_000);

  test('agent-exec / 流式执行的超时（补充）：timeoutMs 取最大值 10 分钟时正常执行', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: 'echo ok', cwd: makeTempDir('execstream'), timeoutMs: EXEC_MAX_TIMEOUT_MS });
    const o = await readStream(client, 1);
    expect(o.stdout.toString('utf8')).toBe('ok\n');
    expect(expectEnd(o)).toEqual({ exitCode: 0, signal: null, timedOut: false });
  }, 20_000);
});
