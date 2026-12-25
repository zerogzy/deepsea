// 场景测试：stream-channel / 按额度发送、超出额度只结束这一个流（用流式执行测的部分）。
// 依据：specs/stream-channel/spec.md「按额度发送」「超出额度只结束这一个流」；design.md 决策 3、4。
// 下载、上传版本的场景留给第 7 组。
//
// 拓扑：test-kit 网关 + startTestAgent + 使用端测试连接。命令只用 bash 内建命令（见 ../stream-helpers.ts），
// 宿主机上中转端只结束 shell 本身，不会留下子进程。
import { afterEach, describe, expect, test } from 'vitest';
import { STREAM_WINDOW_BYTES } from '@deepsea/protocol';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { TestConnection } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups, setup } from '../session-helpers.ts';
import {
  blocksCommand,
  blocksData,
  busyCommand,
  expectEnd,
  expectError,
  minimalClaude,
  openExecStream,
  readStream,
  sid,
} from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 读这个流的 DATA，直到合计至少 bytes 字节；不补额度。中途收到终止帧就报错。 */
async function readAtLeast(client: TestConnection, streamId: number, bytes: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  while (total < bytes) {
    const f = await client.nextStream(sid(streamId), 10_000);
    if (f.op !== 'data') throw new Error(`expected DATA, got ${f.op}`);
    parts.push(Buffer.from(f.data));
    total += f.data.byteLength;
  }
  return Buffer.concat(parts);
}

describe('stream-channel / 按额度发送', () => {
  test('stream-channel / 按额度发送 / 接收方不补额度时发送方停下，补回额度后接着发：先正好收到 512 KiB 后停下；补回后收完 2 MiB，内容一致，最后 END', async () => {
    const blocks = 512; // 512 × 4096 = 2 MiB
    const expected = blocksData(blocks);
    expect(expected.length).toBe(2 * 1024 * 1024);
    expect(STREAM_WINDOW_BYTES).toBe(512 * 1024);

    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await openExecStream(client, { streamId: 1, command: blocksCommand(blocks), cwd: makeTempDir('streamcredit') });

    // 「接收方不补额度时发送方停下」：收到的数据合计正好 512 KiB，之后不再收到 DATA，也收不到 END
    const first = await readAtLeast(client, 1, STREAM_WINDOW_BYTES);
    expect(first.length).toBe(STREAM_WINDOW_BYTES);
    await client.expectNoStream(sid(1), 1000);

    // 「补回额度后接着发」：为已收到的数据补回额度，之后每收到数据就补回
    client.sendStream({ op: 'credit', streamId: 1, credit: first.length });
    const rest = await readStream(client, 1, { credit: true, frameTimeoutMs: 10_000 });
    expect(expectEnd(rest)).toEqual({ exitCode: 0, signal: null, timedOut: false });
    const all = Buffer.concat([first, rest.stdout]);
    expect(all.length).toBe(expected.length);
    expect(all.equals(expected)).toBe(true);
  }, 60_000);
});

describe('stream-channel / 超出额度只结束这一个流（流式执行）', () => {
  /** 打开一个一直运行、没有输出的执行流（流 1）和一个正常进行的执行流（流 2），确认流 2 已经开始输出。 */
  async function twoStreams(client: TestConnection): Promise<void> {
    const dir = makeTempDir('streamcredit');
    await openExecStream(client, { streamId: 2, command: 'echo first; sleep 2; echo second', cwd: dir });
    const f = await client.nextStream(sid(2));
    expect(f.op).toBe('data');
    expect(Buffer.from((f as { data: Uint8Array }).data).toString('utf8')).toBe('first\n');
    await openExecStream(client, { streamId: 1, command: busyCommand(20), cwd: dir });
  }

  /** 流 1 违规后：流 1 收到 ERROR BAD_REQUEST，之后没有帧；流 2 照常完成；连接保持。 */
  async function expectOnlyStream1Ended(client: TestConnection): Promise<void> {
    const o1 = await readStream(client, 1);
    expect(o1.stdout.length).toBe(0);
    expectError(o1, 'BAD_REQUEST');

    const o2 = await readStream(client, 2);
    expect(o2.stdout.toString('utf8')).toBe('second\n');
    expect(expectEnd(o2)).toEqual({ exitCode: 0, signal: null, timedOut: false });

    await client.expectNoStream(sid(1), 300);
    expect(client.isOpen).toBe(true);
  }

  test('stream-channel / 超出额度只结束这一个流 / 补回的额度超过收到的数据（用流式执行代替下载）：还没收到数据就发 CREDIT 100 → ERROR BAD_REQUEST，连接保持，另一个流照常完成', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await twoStreams(client);
    // 前提：流 1 还没有任何数据
    expect(client.frames.some((f) => client.decodeStream(f)?.streamId === 1)).toBe(false);
    client.sendStream({ op: 'credit', streamId: 1, credit: 100 });
    await expectOnlyStream1Ended(client);
  }, 30_000);

  test('stream-channel / 超出额度只结束这一个流（补充，design.md 决策 4）：执行流收到使用端的 DATA（这个方向不该收）→ ERROR BAD_REQUEST，连接保持，另一个流照常完成', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await twoStreams(client);
    client.sendStream({ op: 'data', streamId: 1, data: new TextEncoder().encode('x') });
    await expectOnlyStream1Ended(client);
  }, 30_000);

  test('stream-channel / 超出额度只结束这一个流（补充，design.md 决策 4）：执行流收到使用端的 END（这个方向不该收）→ ERROR BAD_REQUEST，连接保持，另一个流照常完成', async () => {
    const { client } = await setup(cleanups, { claude: minimalClaude() });
    await twoStreams(client);
    client.sendStream({ op: 'end', streamId: 1, payload: new Uint8Array(0) });
    await expectOnlyStream1Ended(client);
  }, 30_000);
});
