// 场景测试：agent-files / 路径的解析、文件操作失败时的错误（宿主机也跑的部分）。
// 依据：specs/agent-files/spec.md「路径的解析」「文件操作失败时的错误」；design.md 决策 7、12。
// 「没有权限」要求中转端不是 root、目录权限 000，放在 posix.linux.test.ts。
//
// 拓扑：test-kit 网关 + startTestAgent（homeDir 注入临时目录）+ 使用端测试连接，见 ../file-helpers.ts。
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { Cleanups, fails } from '../session-helpers.ts';
import { expectFsFailed, fsFails, fsOk, makeTestDir, setupFiles } from '../file-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-files / 路径的解析', () => {
  test('agent-files / 路径的解析 / 相对路径按家目录解析：fs.stat notes.txt 返回家目录下这个文件的信息', async () => {
    const { client, home } = await setupFiles(cleanups);
    writeFileSync(path.join(home, 'notes.txt'), 'seven b');
    // 前提：测试进程的当前目录下没有 notes.txt（否则分不清按哪个目录解析）
    expect(existsSync(path.resolve('notes.txt'))).toBe(false);
    const st = await fsOk(client, 'fs.stat', { path: 'notes.txt' });
    expect(st.type).toBe('file');
    expect(st.size).toBe(7);
  }, 20_000);

  test('agent-files / 路径的解析 / 能访问家目录以外的路径：fs.list 另一个可读目录的绝对路径，正常返回它的条目', async () => {
    const { client } = await setupFiles(cleanups);
    const other = makeTestDir(cleanups, 'outside');
    writeFileSync(path.join(other, 'x.txt'), 'x');
    const r = await fsOk(client, 'fs.list', { path: other });
    expect(r.entries.map((e) => e.name)).toEqual(['x.txt']);
    expect(r.entries[0]!.type).toBe('file');
    expect(r.truncated).toBe(false);
  }, 20_000);

  test('agent-files / 路径的解析 / 路径含 NUL：fs.stat 返回 BAD_REQUEST', async () => {
    const { client, home } = await setupFiles(cleanups);
    await fails(client, 'fs.stat', { path: `${home}${path.sep}a\u0000b` }, 'BAD_REQUEST');
  }, 20_000);

  test('agent-files / 路径的解析 / 路径含落单的代理项：fs.remove a\\ud800，家目录下有 a\\ufffd，返回 BAD_REQUEST，a\\ufffd 仍在', async () => {
    const { client, home } = await setupFiles(cleanups);
    const replaced = path.join(home, 'a�');
    writeFileSync(replaced, 'keep');
    // 前提：a� 确实建出来了（NTFS/ext4 都能存 U+FFFD 文件名）
    expect(existsSync(replaced)).toBe(true);
    const lone = 'a\ud800';
    // 前提：发出去的 JSON 里是 \ud800 转义（TestConnection.send 用 JSON.stringify），对端解码后仍是落单的代理项
    const wire = JSON.stringify({ path: lone });
    expect(wire).toContain('\\ud800');
    expect((JSON.parse(wire) as { path: string }).path).toBe(lone);
    await fails(client, 'fs.remove', { path: lone }, 'BAD_REQUEST');
    expect(existsSync(replaced)).toBe(true);
  }, 20_000);

  test('agent-files / 路径的解析 / 波浪号不展开：fs.stat ~，家目录下没有 ~，返回 FS_FAILED not_found', async () => {
    const { client, home } = await setupFiles(cleanups);
    // 前提：家目录下没有名为 ~ 的条目；家目录本身存在（展开成家目录的话会成功）
    expect(existsSync(path.join(home, '~'))).toBe(false);
    expect(existsSync(home)).toBe(true);
    await fsFails(client, 'fs.stat', { path: '~' }, 'not_found');
  }, 20_000);
});

describe('agent-files / 文件操作失败时的错误', () => {
  test('agent-files / 文件操作失败时的错误 / 不存在的路径：FS_FAILED not_found，message 不含这个路径', async () => {
    const { client, home } = await setupFiles(cleanups);
    const name = 'no-such-entry-5d2c';
    const p = path.join(home, name);
    const error = await fsFails(client, 'fs.stat', { path: p }, 'not_found');
    expectFsFailed(error, 'not_found', [p]);
    expect(error.message).not.toContain(p);
    expect(error.message).not.toContain(name);
    expect(error.message).not.toContain(home);
  }, 20_000);
});
