// 场景测试：agent-files / 下载文件（宿主机也跑的部分）。
// 依据：specs/agent-files/spec.md「下载文件」；specs/stream-channel/spec.md（流帧、额度、结束）；design.md 决策 2、6。
// 「下载管道」用 mkfifo，放在 posix.linux.test.ts。
//
// 拓扑：test-kit 网关 + startTestAgent（homeDir 注入临时目录）+ 使用端测试连接，见 ../file-helpers.ts。
import { randomBytes } from 'node:crypto';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { Cleanups, call } from '../session-helpers.ts';
import { expectFsFailed, openDownload, setupFiles } from '../file-helpers.ts';
import { endValue, expectEnd, isTerminal, readStream, sid } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-files / 下载文件', () => {
  test('agent-files / 下载文件 / 下载一个文件：100 KiB，打开结果 size 为 102400，数据一致，END bytes 为 102400', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'blob.bin');
    const content = randomBytes(100 * 1024);
    writeFileSync(f, content);
    const r = await openDownload(client, { streamId: 1, path: f });
    expect(r.size).toBe(102400);
    expect(Number.isInteger(r.mtimeMs)).toBe(true);
    expect(Math.abs(r.mtimeMs - statSync(f).mtimeMs)).toBeLessThan(1);
    const o = await readStream(client, 1, { credit: true });
    expect(o.stdout.length).toBe(102400);
    expect(o.stdout.equals(content)).toBe(true);
    expect(o.stderr.length).toBe(0);
    expect(expectEnd(o)).toEqual({ bytes: 102400 });
    expect(o.frames.filter(isTerminal)).toHaveLength(1);
  }, 20_000);

  test('agent-files / 下载文件 / 下载空文件：打开结果 size 为 0，不收到 DATA，直接收到 END bytes 0', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'empty.bin');
    writeFileSync(f, '');
    const r = await openDownload(client, { streamId: 1, path: f });
    expect(r.size).toBe(0);
    const first = await client.nextStream(sid(1));
    expect(first.op).toBe('end');
    expect(endValue(first)).toEqual({ bytes: 0 });
    await client.expectNoStream(sid(1), 300);
  }, 20_000);

  test('agent-files / 下载文件 / 下载目录：返回 FS_FAILED is_dir，没有流帧', async () => {
    const { client, home } = await setupFiles(cleanups);
    const d = path.join(home, 'adir');
    mkdirSync(d);
    const res = await call(client, 'fs.download', { streamId: 1, path: d });
    expect(res.result).toBeUndefined();
    expectFsFailed(res.error, 'is_dir', [d]);
    await client.expectNoStream(sid(1), 500);
  }, 20_000);
});
