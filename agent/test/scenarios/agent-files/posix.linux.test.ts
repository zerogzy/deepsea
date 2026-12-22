// 场景测试（Linux 专有）：agent-files / 没有权限、名字不是合法 UTF-8、下载管道。
// 依据：specs/agent-files/spec.md「文件操作失败时的错误」「列目录」「下载文件」；design.md 决策 6、7、15。
// 在开发 VM 里跑（pnpm test:vm）：权限 000 要求中转端不是 root；名字含 0xFF 字节、命名管道只在 Linux 上建得出来。
// 中转端和测试在同一个进程里（startTestAgent），所以测试进程的 uid 就是中转端的 uid。
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, mkdirSync, openSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { Cleanups } from '../session-helpers.ts';
import { expectFsFailed, fsFails, fsOk, makeTestDir, sendFsRpc, setupFiles } from '../file-helpers.ts';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import { sid } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-files / 文件操作失败时的错误（Linux）', () => {
  test('agent-files / 文件操作失败时的错误 / 没有权限：中转端不是 root，fs.list 权限为 000 的目录，返回 FS_FAILED permission', async () => {
    // 前提：中转端进程（就是测试进程）不是 root，否则 000 拦不住它
    expect(process.getuid!()).not.toBe(0);
    const { client, home } = await setupFiles(cleanups);
    const d = path.join(home, 'locked');
    mkdirSync(d);
    writeFileSync(path.join(d, 'inside.txt'), 'x');
    chmodSync(d, 0o000);
    // 清理时先恢复权限，否则删不掉（Cleanups 按相反顺序执行，这一项先于删除临时目录）
    cleanups.add(() => chmodSync(d, 0o700));
    await fsFails(client, 'fs.list', { path: d }, 'permission');
  }, 20_000);
});

describe('agent-files / 列目录（Linux）', () => {
  test('agent-files / 列目录 / 名字不是合法 UTF-8：一个名字含 0xFF 字节的文件和一个普通文件，只返回普通文件，omitted 为 1', async () => {
    const { client } = await setupFiles(cleanups);
    const dir = makeTestDir(cleanups, 'badname');
    writeFileSync(path.join(dir, 'ok.txt'), 'ok');
    const badName = Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff]), Buffer.from('.txt')]);
    writeFileSync(Buffer.concat([Buffer.from(dir + '/'), badName]), 'bad');
    // 前提：目录里确实是这两个条目，其中一个名字含 0xFF
    const raw = readdirSync(dir, { encoding: 'buffer' });
    expect(raw).toHaveLength(2);
    expect(raw.some((n) => n.includes(0xff))).toBe(true);

    const r = await fsOk(client, 'fs.list', { path: dir });
    expect(r.entries.map((e) => e.name)).toEqual(['ok.txt']);
    expect(r.entries[0]).toMatchObject({ type: 'file', size: 2 });
    expect(r.omitted).toBe(1);
    expect(r.truncated).toBe(false);
  }, 20_000);
});

describe('agent-files / 下载文件（Linux）', () => {
  test('agent-files / 下载文件 / 下载管道：没有写入方的命名管道，1 秒内返回 FS_FAILED other，没有流帧', async () => {
    const { client, home } = await setupFiles(cleanups);
    const fifo = path.join(home, 'pipe');
    const mk = spawnSync('mkfifo', [fifo]);
    expect(mk.status, `mkfifo 失败：${mk.stderr?.toString()}`).toBe(0);
    // 万一中转端以阻塞方式打开卡住了：清理时以非阻塞写方式打开一次，让卡住的打开返回，不留下卡住的线程
    cleanups.add(() => {
      try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {
        // 没有读者（中转端没卡住）时 ENXIO，正常
      }
    });

    const start = Date.now();
    const id = sendFsRpc(client, 'fs.download', { streamId: 1, path: fifo });
    const res = await client.next(isResponse(id), 1000);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(res.result).toBeUndefined();
    expectFsFailed(res.error, 'other', [fifo]);
    await client.expectNoStream(sid(1), 300);
  }, 20_000);
});
