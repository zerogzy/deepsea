// 场景测试：stream-channel 里用下载测的场景（宿主机也跑）。
// 依据：specs/stream-channel/spec.md「用 RPC 打开流」「按额度发送」「超出额度只结束这一个流」「流的结束」；design.md 决策 2、3、4、6。
// 「读文件中途出错」下载 /proc/self/mem，放在 read-error.linux.test.ts。
//
// 拓扑：test-kit 网关 + startTestAgent（homeDir 注入临时目录）+ 使用端测试连接，见 ../file-helpers.ts。
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { STREAM_WINDOW_BYTES } from '@deepsea/protocol';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import { Cleanups, call } from '../session-helpers.ts';
import { expectFsFailed, openDownload, sendFsRpc, setupFiles } from '../file-helpers.ts';
import { expectEnd, expectError, expectResultBeforeFrames, isTerminal, readStream, sid } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('stream-channel / 用 RPC 打开流（下载）', () => {
  test('stream-channel / 用 RPC 打开流 / 结果先于数据：下载非空文件，先收到 RPC 结果，再收到这个流的 DATA', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'data.bin');
    const content = randomBytes(256 * 1024);
    writeFileSync(f, content);
    const id = sendFsRpc(client, 'fs.download', { streamId: 1, path: f });
    const o = await readStream(client, 1, { credit: true });
    const res = await client.next(isResponse(id));
    expect(res.error).toBeUndefined();
    expect(res.result.size).toBe(content.length);
    // 前提：确实收到了 DATA
    expect(o.frames.some((x) => x.op === 'data')).toBe(true);
    expectResultBeforeFrames(client, id, 1);
    expect(o.stdout.equals(content)).toBe(true);
  }, 20_000);

  test('stream-channel / 用 RPC 打开流 / 打开失败：下载不存在的文件，RPC 返回 FS_FAILED，之后这个流 ID 上收不到任何流帧', async () => {
    const { client, home } = await setupFiles(cleanups);
    const p = path.join(home, 'absent.bin');
    const res = await call(client, 'fs.download', { streamId: 1, path: p });
    expect(res.result).toBeUndefined();
    expectFsFailed(res.error, 'not_found', [p]);
    await client.expectNoStream(sid(1), 500);
  }, 20_000);
});

describe('stream-channel / 按额度发送（下载）', () => {
  test('stream-channel / 按额度发送 / 大量数据按顺序送达：下载 20 MiB，收到就补额度，字节完全一致，END bytes 20971520', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'big.bin');
    const content = randomBytes(20 * 1024 * 1024);
    writeFileSync(f, content);
    const r = await openDownload(client, { streamId: 1, path: f });
    expect(r.size).toBe(20971520);
    const o = await readStream(client, 1, { credit: true, frameTimeoutMs: 10_000 });
    expect(expectEnd(o)).toEqual({ bytes: 20971520 });
    expect(o.stdout.length).toBe(20971520);
    expect(o.stdout.equals(content)).toBe(true);
  }, 120_000);
});

describe('stream-channel / 超出额度只结束这一个流（下载）', () => {
  test('stream-channel / 超出额度只结束这一个流 / 补回的额度超过收到的数据：打开下载后还没收到数据就发 CREDIT 100 → 这个流 ERROR BAD_REQUEST，连接保持', async () => {
    const { client, home } = await setupFiles(cleanups);
    // 文件比 100 字节小：不管 CREDIT 在中转端发出多少数据之后才被处理，补回的总量都超过它已经发出的字节数
    const f = path.join(home, 'small.bin');
    writeFileSync(f, randomBytes(50));
    const id = sendFsRpc(client, 'fs.download', { streamId: 1, path: f });
    // 紧跟在打开请求后面发，使用端此时还没收到任何数据
    client.sendStream({ op: 'credit', streamId: 1, credit: 100 });
    const res = await client.next(isResponse(id));
    expect(res.error, `打开失败：${JSON.stringify(res.error)}`).toBeUndefined();
    expect(res.result.size).toBe(50);
    const o = await readStream(client, 1);
    expectError(o, 'BAD_REQUEST');
    expect(o.frames.filter(isTerminal)).toHaveLength(1);
    await client.expectNoStream(sid(1), 300);
    expect(client.isOpen).toBe(true);

    // 连接还能正常用：再下载一次
    const again = path.join(home, 'again.bin');
    const content = randomBytes(STREAM_WINDOW_BYTES + 1000);
    writeFileSync(again, content);
    await openDownload(client, { streamId: 2, path: again });
    const o2 = await readStream(client, 2, { credit: true });
    expect(expectEnd(o2)).toEqual({ bytes: content.length });
    expect(o2.stdout.equals(content)).toBe(true);
  }, 20_000);
});

describe('stream-channel / 流的结束（下载）', () => {
  test('stream-channel / 流的结束 / 下载结束：内容为 abc，合计收到 3 字节，然后 END {"bytes":3}，之后这个流不再有任何帧', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'abc.txt');
    writeFileSync(f, 'abc');
    await openDownload(client, { streamId: 1, path: f });
    const o = await readStream(client, 1);
    expect(o.stdout.toString('utf8')).toBe('abc');
    expect(expectEnd(o)).toEqual({ bytes: 3 });
    expect(Buffer.from((o.terminal as { payload: Uint8Array }).payload).toString('utf8')).toBe('{"bytes":3}');
    expect(o.frames.filter(isTerminal)).toHaveLength(1);
    await client.expectNoStream(sid(1), 500);
  }, 20_000);
});
