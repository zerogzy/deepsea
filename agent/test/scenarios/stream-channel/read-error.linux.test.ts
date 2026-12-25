// 场景测试（Linux 专有）：stream-channel / 流的结束 / 读文件中途出错。
// 依据：specs/stream-channel/spec.md「流的结束」；design.md 决策 6、7。
// 做法：下载 /proc/self/mem（self 是中转端进程，也就是测试进程）。开发 VM 实测：中转端用户 uid 1000，
// 用 O_RDONLY|O_NONBLOCK 打开后 fstat 是普通文件、size 0，偏移 0 读出 EIO。所以打开成功，读的时候出错。
// 在开发 VM 里跑（pnpm test:vm）。
import { afterEach, describe, expect, test } from 'vitest';
import { parseFsFailedData } from '@deepsea/protocol';
import { Cleanups } from '../session-helpers.ts';
import { openDownload, setupFiles } from '../file-helpers.ts';
import { expectError, isTerminal, readStream, sid } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('stream-channel / 流的结束（Linux）', () => {
  test('stream-channel / 流的结束 / 读文件中途出错：下载 /proc/self/mem，打开成功，随后这个流 ERROR FS_FAILED，之后不再有任何帧', async () => {
    const { client } = await setupFiles(cleanups);
    // 前提：打开成功（是普通文件，size 0），错误发生在读的时候
    const r = await openDownload(client, { streamId: 1, path: '/proc/self/mem' });
    expect(r.size).toBe(0);
    const o = await readStream(client, 1);
    const e = expectError(o, 'FS_FAILED');
    // EIO 按决策 7 的表映射为 other
    const d = parseFsFailedData(e.data);
    expect(d.ok).toBe(true);
    expect((d as { ok: true; data: { reason: string } }).data.reason).toBe('other');
    expect(e.message).not.toContain('/proc/self/mem');
    expect(o.frames.filter(isTerminal)).toHaveLength(1);
    await client.expectNoStream(sid(1), 500);
    expect(client.isOpen).toBe(true);
  }, 20_000);
});
