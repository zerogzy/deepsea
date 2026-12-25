// 场景测试：stream-channel 里用上传测的场景（宿主机也跑）。
// 依据：specs/stream-channel/spec.md「超出额度只结束这一个流」「使用端取消流」「连接断开时流结束」；design.md 决策 3、4、6。
//
// 规格没规定临时文件的删除和终止帧谁先谁后，失败、取消、断开之后用 waitNoTempFiles 轮询一个短期限（见 ../file-helpers.ts）。
// 拓扑：test-kit 网关 + startTestAgent（homeDir 注入临时目录）+ 使用端测试连接。
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { STREAM_MAX_DATA_BYTES, STREAM_WINDOW_BYTES } from '@deepsea/protocol';
import { Cleanups, waitUntil } from '../session-helpers.ts';
import { openDownload, openUpload, sendUploadData, setupFiles, tempLeftovers, waitNoTempFiles, waitTempFile } from '../file-helpers.ts';
import { expectEnd, expectError, readStream, sid } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('stream-channel / 超出额度只结束这一个流（上传）', () => {
  test('stream-channel / 超出额度只结束这一个流 / 上传时不等额度：不等 CREDIT 连发 600 KiB → 上传流 ERROR BAD_REQUEST，目标不存在、没有临时文件；同时进行的下载照常完成，连接没断', async () => {
    const { client, home } = await setupFiles(cleanups);
    // 另一个正在进行的下载（流 1）：比窗口大，不补额度时停在 512 KiB
    const src = path.join(home, 'src.bin');
    const content = randomBytes(2 * 1024 * 1024);
    writeFileSync(src, content);
    await openDownload(client, { streamId: 1, path: src });
    const first = await client.nextStream(sid(1));
    expect(first.op).toBe('data'); // 前提：下载已经在进行

    // 上传（流 2）：打开成功后，不等 CREDIT 连续发 600 KiB
    const target = path.join(home, 'up.bin');
    await openUpload(client, { streamId: 2, path: target });
    const data = randomBytes(600 * 1024);
    expect(data.length).toBeGreaterThan(STREAM_WINDOW_BYTES); // 前提：超过窗口
    for (let off = 0; off < data.length; off += STREAM_MAX_DATA_BYTES) {
      client.sendStream({ op: 'data', streamId: 2, data: data.subarray(off, off + STREAM_MAX_DATA_BYTES) });
    }
    const up = await readStream(client, 2);
    expectError(up, 'BAD_REQUEST');
    await client.expectNoStream(sid(2), 300);
    expect(existsSync(target)).toBe(false);
    await waitNoTempFiles(home);

    // 下载照常完成：先为已经收到的第一帧补额度，之后收到就补
    if (first.op !== 'data') throw new Error('unreachable');
    client.sendStream({ op: 'credit', streamId: 1, credit: first.data.byteLength });
    const rest = await readStream(client, 1, { credit: true, frameTimeoutMs: 10_000 });
    expect(expectEnd(rest)).toEqual({ bytes: content.length });
    expect(Buffer.concat([Buffer.from(first.data), rest.stdout]).equals(content)).toBe(true);
    expect(client.isOpen).toBe(true);
  }, 30_000);
});

describe('stream-channel / 使用端取消流（上传）', () => {
  test('stream-channel / 使用端取消流 / 取消上传：发了一部分数据后 CANCEL → ERROR CANCELLED，目标路径不存在，没有留下临时文件', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'cancel.bin');
    await openUpload(client, { streamId: 1, path: target });
    await sendUploadData(client, 1, randomBytes(100 * 1024));
    // 前提：上传已经在写临时文件
    await waitTempFile(home);
    client.sendStream({ op: 'cancel', streamId: 1 });
    const o = await readStream(client, 1);
    expectError(o, 'CANCELLED');
    expect(existsSync(target)).toBe(false);
    await waitNoTempFiles(home);
    expect(existsSync(target)).toBe(false);
    await client.expectNoStream(sid(1), 300);
    expect(client.isOpen).toBe(true);
  }, 20_000);
});

describe('stream-channel / 连接断开时流结束（上传）', () => {
  test('stream-channel / 连接断开时流结束 / 上传中使用端断开：中转端删除临时文件，目标路径不存在', async () => {
    const { gw, client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'gone.bin');
    await openUpload(client, { streamId: 1, path: target });
    await sendUploadData(client, 1, randomBytes(100 * 1024));
    // 前提：上传已经在写临时文件
    await waitTempFile(home);
    client.terminate();
    // 前提：管理端已经发现这条使用端连接断开
    await gw.waitForLog('client_disconnected');
    await waitUntil(() => tempLeftovers(home).length === 0, 3000, 'upload temp file removed after client disconnect');
    expect(existsSync(target)).toBe(false);
    // 过一会儿也没有出现目标（中转端没有把半截的临时文件放到目标路径）
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(target)).toBe(false);
    expect(tempLeftovers(home)).toEqual([]);
  }, 20_000);
});
