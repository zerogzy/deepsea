// 场景测试：agent-files / 上传文件（宿主机也跑）。
// 依据：specs/agent-files/spec.md「上传文件」；specs/stream-channel/spec.md（按额度发送、流的结束）；design.md 决策 2、3、6。
// 取消上传、上传中使用端断开、上传时不等额度在 ../stream-channel/upload.int.test.ts。
//
// 使用端的做法（规格 stream-channel「用 RPC 打开流」「按额度发送」「流的结束」）：等打开成功再发 DATA；
// 按 512 KiB 的窗口发，等中转端的 CREDIT 再发更多；发完发 END（载荷为空），等中转端的 END {bytes}。
// 拓扑：test-kit 网关 + startTestAgent（homeDir 注入临时目录）+ 使用端测试连接，见 ../file-helpers.ts。
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { STREAM_CREDIT_BATCH_BYTES } from '@deepsea/protocol';
import { Cleanups, call } from '../session-helpers.ts';
import {
  expectFsFailed,
  finishUpload,
  openUpload,
  sendUploadData,
  setupFiles,
  tempLeftovers,
  waitNoTempFiles,
  waitTempFile,
} from '../file-helpers.ts';
import { expectEnd, expectError, sid } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-files / 上传文件', () => {
  test('agent-files / 上传文件 / 上传一个文件：3 MiB 到不存在的路径，END bytes 3145728，内容一致，没有留下临时文件', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'up.bin');
    const data = randomBytes(3 * 1024 * 1024);
    await openUpload(client, { streamId: 1, path: target });
    await sendUploadData(client, 1, data);
    const o = await finishUpload(client, 1);
    expect(expectEnd(o)).toEqual({ bytes: 3145728 });
    expect(readFileSync(target).equals(data)).toBe(true);
    expect(tempLeftovers(home)).toEqual([]);
    await client.expectNoStream(sid(1), 300);
  }, 60_000);

  test('agent-files / 上传文件 / 发完之前看不到目标：已发出一部分数据、还没发 END 时，目标路径不存在', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'partial.bin');
    const data = randomBytes(2 * STREAM_CREDIT_BATCH_BYTES);
    await openUpload(client, { streamId: 1, path: target });
    await sendUploadData(client, 1, data);
    // 前提：中转端已经写下了一部分数据（补回了额度），临时文件已经在目标目录里
    const credit = await client.nextStream(sid(1), 5000);
    expect(credit.op).toBe('credit');
    await waitTempFile(home);
    expect(existsSync(target)).toBe(false);

    // 发 END 之后目标才出现，内容完整
    const o = await finishUpload(client, 1);
    expect(expectEnd(o)).toEqual({ bytes: data.length });
    expect(readFileSync(target).equals(data)).toBe(true);
    expect(tempLeftovers(home)).toEqual([]);
  }, 30_000);

  test('agent-files / 上传文件 / 目标已存在：不带 overwrite，返回 FS_FAILED exists，没有流帧，目标文件没变', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'exists.txt');
    writeFileSync(target, 'original');
    const res = await call(client, 'fs.upload', { streamId: 1, path: target });
    expect(res.result).toBeUndefined();
    expectFsFailed(res.error, 'exists', [target]);
    await client.expectNoStream(sid(1), 500);
    expect(readFileSync(target, 'utf8')).toBe('original');
    expect(tempLeftovers(home)).toEqual([]);
  }, 20_000);

  test('agent-files / 上传文件 / 覆盖已有的文件：overwrite 为 true，上传新内容后发 END，收到 END，目标是新数据', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'over.txt');
    writeFileSync(target, 'old content that is longer than the new one');
    const data = Buffer.from('new');
    await openUpload(client, { streamId: 1, path: target, overwrite: true });
    await sendUploadData(client, 1, data);
    const o = await finishUpload(client, 1);
    expect(expectEnd(o)).toEqual({ bytes: 3 });
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(tempLeftovers(home)).toEqual([]);
  }, 20_000);

  test('agent-files / 上传文件 / 上传期间有人建了同名文件：不带 overwrite，END 前别人建了目标 → 流 ERROR FS_FAILED exists，别人的文件没变，临时文件被删除', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'race.txt');
    await openUpload(client, { streamId: 1, path: target });
    await sendUploadData(client, 1, Buffer.from('uploaded data'));
    // 前提：上传已经在写临时文件
    await waitTempFile(home);
    // 另一个写入方在目标路径建了文件（wx：确认此刻目标确实还不存在）
    writeFileSync(target, 'theirs', { flag: 'wx' });

    const o = await finishUpload(client, 1);
    const e = expectError(o, 'FS_FAILED');
    expectFsFailed(e, 'exists', [target]);
    expect(readFileSync(target, 'utf8')).toBe('theirs');
    await waitNoTempFiles(home);
    await client.expectNoStream(sid(1), 300);
  }, 20_000);

  test('agent-files / 上传文件 / 上一级目录不存在：返回 FS_FAILED not_found', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'missing-parent', 'f.txt');
    const res = await call(client, 'fs.upload', { streamId: 1, path: target });
    expect(res.result).toBeUndefined();
    expectFsFailed(res.error, 'not_found', [target]);
    await client.expectNoStream(sid(1), 500);
    expect(existsSync(path.join(home, 'missing-parent'))).toBe(false);
  }, 20_000);

  test('agent-files / 上传文件（补充，规格正文）：目标是目录，返回 FS_FAILED is_dir', async () => {
    const { client, home } = await setupFiles(cleanups);
    const res = await call(client, 'fs.upload', { streamId: 1, path: home, overwrite: true });
    expect(res.result).toBeUndefined();
    expectFsFailed(res.error, 'is_dir', [home]);
    await client.expectNoStream(sid(1), 500);
  }, 20_000);

  test('agent-files / 上传文件 / 上传零字节：打开后直接发 END，收到 END bytes 0，目标是一个空文件', async () => {
    const { client, home } = await setupFiles(cleanups);
    const target = path.join(home, 'zero.bin');
    await openUpload(client, { streamId: 1, path: target });
    const o = await finishUpload(client, 1);
    expect(expectEnd(o)).toEqual({ bytes: 0 });
    expect(statSync(target).isFile()).toBe(true);
    expect(statSync(target).size).toBe(0);
    expect(tempLeftovers(home)).toEqual([]);
  }, 20_000);
});
