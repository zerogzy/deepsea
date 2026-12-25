// 场景测试：agent-files / 列目录、查看文件信息、建目录、改名和移动、删除、取真实路径（宿主机也跑的部分）。
// 依据：specs/agent-files/spec.md 同名各节；design.md 决策 7。
// 符号链接、权限 000、名字含 0xFF 字节的场景放在 posix.linux.test.ts、symlinks.linux.test.ts。
//
// 拓扑：test-kit 网关 + startTestAgent（homeDir 注入临时目录）+ 使用端测试连接，见 ../file-helpers.ts。
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { FS_LIST_MAX_ENTRIES } from '@deepsea/protocol';
import { Cleanups } from '../session-helpers.ts';
import { fsFails, fsOk, makeTestDir, setupFiles } from '../file-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-files / 列目录', () => {
  test('agent-files / 列目录（补充，宿主机也跑）：文件、子目录、以点开头的文件都列出，类型和大小对，不含 . 和 ..，truncated false、omitted 0', async () => {
    const { client } = await setupFiles(cleanups);
    const dir = makeTestDir(cleanups, 'list');
    writeFileSync(path.join(dir, 'a.txt'), 'hello');
    mkdirSync(path.join(dir, 'sub'));
    writeFileSync(path.join(dir, '.hidden'), 'h');
    const r = await fsOk(client, 'fs.list', { path: dir });
    const byName = new Map(r.entries.map((e) => [e.name, e]));
    expect([...byName.keys()].sort()).toEqual(['.hidden', 'a.txt', 'sub']);
    expect(byName.get('a.txt')).toMatchObject({ type: 'file', size: 5 });
    expect(byName.get('sub')!.type).toBe('dir');
    expect(byName.get('.hidden')).toMatchObject({ type: 'file', size: 1 });
    for (const e of r.entries) {
      expect(Number.isInteger(e.mtimeMs)).toBe(true);
      expect(Number.isInteger(e.atimeMs)).toBe(true);
    }
    // 时间取整毫秒，和本地看到的相差不到 1 毫秒
    expect(Math.abs(byName.get('a.txt')!.mtimeMs - statSync(path.join(dir, 'a.txt')).mtimeMs)).toBeLessThan(1);
    expect(r.truncated).toBe(false);
    expect(r.omitted).toBe(0);
  }, 20_000);

  test('agent-files / 列目录 / 条目太多：10001 个文件，返回 10000 个条目，truncated 为 true', async () => {
    expect(FS_LIST_MAX_ENTRIES).toBe(10000);
    const { client } = await setupFiles(cleanups);
    const dir = makeTestDir(cleanups, 'many');
    const total = 10001;
    const names = Array.from({ length: total }, (_, i) => `f${String(i).padStart(5, '0')}`);
    // 建 10001 个文件本身要几秒（Windows 上更慢），分批并发写
    for (let i = 0; i < total; i += 500) {
      await Promise.all(names.slice(i, i + 500).map((n) => writeFile(path.join(dir, n), '')));
    }
    const r = await fsOk(client, 'fs.list', { path: dir }, 30_000);
    expect(r.entries).toHaveLength(10000);
    expect(r.truncated).toBe(true);
    // 返回的是目录里真实存在、互不重复的条目
    const all = new Set(names);
    const got = new Set(r.entries.map((e) => e.name));
    expect(got.size).toBe(10000);
    for (const n of got) expect(all.has(n)).toBe(true);
  }, 120_000);

  test('agent-files / 列目录 / 列的不是目录：对普通文件调 fs.list，返回 FS_FAILED not_dir', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'plain.txt');
    writeFileSync(f, 'x');
    await fsFails(client, 'fs.list', { path: f }, 'not_dir');
  }, 20_000);
});

describe('agent-files / 查看文件信息', () => {
  test('agent-files / 查看文件信息 / 查看文件：5 字节的文件，type 为 file，size 为 5', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'five.txt');
    writeFileSync(f, '12345');
    const st = await fsOk(client, 'fs.stat', { path: f });
    expect(st.type).toBe('file');
    expect(st.size).toBe(5);
    expect(Number.isInteger(st.mtimeMs)).toBe(true);
    expect(Number.isInteger(st.atimeMs)).toBe(true);
    expect(Math.abs(st.mtimeMs - statSync(f).mtimeMs)).toBeLessThan(1);
  }, 20_000);

  test('agent-files / 查看文件信息（补充）：对目录调 fs.stat，type 为 dir', async () => {
    const { client, home } = await setupFiles(cleanups);
    mkdirSync(path.join(home, 'd'));
    const st = await fsOk(client, 'fs.stat', { path: path.join(home, 'd') });
    expect(st.type).toBe('dir');
  }, 20_000);
});

describe('agent-files / 建目录', () => {
  test('agent-files / 建目录 / 建一级目录：已存在目录下的新名字，返回成功，目录已建好', async () => {
    const { client, home } = await setupFiles(cleanups);
    const p = path.join(home, 'newdir');
    expect(await fsOk(client, 'fs.mkdir', { path: p })).toEqual({});
    expect(statSync(p).isDirectory()).toBe(true);
  }, 20_000);

  test('agent-files / 建目录 / 目录已存在：不带 recursive，返回 FS_FAILED exists', async () => {
    const { client, home } = await setupFiles(cleanups);
    const p = path.join(home, 'existing');
    mkdirSync(p);
    await fsFails(client, 'fs.mkdir', { path: p }, 'exists');
  }, 20_000);

  test('agent-files / 建目录（补充，规格正文）：不带 recursive、上一级不存在，返回 FS_FAILED not_found，什么都没建', async () => {
    const { client, home } = await setupFiles(cleanups);
    await fsFails(client, 'fs.mkdir', { path: path.join(home, 'nope', 'child') }, 'not_found');
    expect(existsSync(path.join(home, 'nope'))).toBe(false);
  }, 20_000);

  test('agent-files / 建目录 / 按需建好各级目录：a/b/c，a 不存在，recursive 为 true，成功；再调一次也成功', async () => {
    const { client, home } = await setupFiles(cleanups);
    expect(existsSync(path.join(home, 'a'))).toBe(false);
    expect(await fsOk(client, 'fs.mkdir', { path: 'a/b/c', recursive: true })).toEqual({});
    expect(statSync(path.join(home, 'a', 'b', 'c')).isDirectory()).toBe(true);
    expect(await fsOk(client, 'fs.mkdir', { path: 'a/b/c', recursive: true })).toEqual({});
    expect(statSync(path.join(home, 'a', 'b', 'c')).isDirectory()).toBe(true);
  }, 20_000);
});

describe('agent-files / 改名和移动', () => {
  test('agent-files / 改名和移动 / 改名：a.txt 改名为不存在的 b.txt，b.txt 是原内容，a.txt 不存在', async () => {
    const { client, home } = await setupFiles(cleanups);
    const a = path.join(home, 'a.txt');
    const b = path.join(home, 'b.txt');
    writeFileSync(a, 'content of a');
    expect(await fsOk(client, 'fs.rename', { from: a, to: b })).toEqual({});
    expect(readFileSync(b, 'utf8')).toBe('content of a');
    expect(existsSync(a)).toBe(false);
  }, 20_000);

  test('agent-files / 改名和移动 / 目标已存在：不带 overwrite，返回 FS_FAILED exists，两个文件都没变', async () => {
    const { client, home } = await setupFiles(cleanups);
    const a = path.join(home, 'a.txt');
    const b = path.join(home, 'b.txt');
    writeFileSync(a, 'AAA');
    writeFileSync(b, 'BBB');
    await fsFails(client, 'fs.rename', { from: a, to: b }, 'exists');
    expect(readFileSync(a, 'utf8')).toBe('AAA');
    expect(readFileSync(b, 'utf8')).toBe('BBB');
  }, 20_000);

  test('agent-files / 改名和移动 / 覆盖目标：overwrite 为 true，to 的内容是原来 from 的内容', async () => {
    const { client, home } = await setupFiles(cleanups);
    const a = path.join(home, 'a.txt');
    const b = path.join(home, 'b.txt');
    writeFileSync(a, 'AAA');
    writeFileSync(b, 'BBB');
    expect(await fsOk(client, 'fs.rename', { from: a, to: b, overwrite: true })).toEqual({});
    expect(readFileSync(b, 'utf8')).toBe('AAA');
    expect(existsSync(a)).toBe(false);
  }, 20_000);
});

describe('agent-files / 删除', () => {
  test('agent-files / 删除 / 删除不空的目录：不带 recursive，返回 FS_FAILED not_empty，目录和内容都还在', async () => {
    const { client, home } = await setupFiles(cleanups);
    const d = path.join(home, 'full');
    mkdirSync(d);
    writeFileSync(path.join(d, 'f.txt'), 'keep');
    await fsFails(client, 'fs.remove', { path: d }, 'not_empty');
    expect(readFileSync(path.join(d, 'f.txt'), 'utf8')).toBe('keep');
  }, 20_000);

  test('agent-files / 删除 / 递归删除：含子目录和文件的目录，recursive 为 true，成功，目录不存在', async () => {
    const { client, home } = await setupFiles(cleanups);
    const d = path.join(home, 'tree');
    mkdirSync(path.join(d, 'sub', 'deeper'), { recursive: true });
    writeFileSync(path.join(d, 'f.txt'), '1');
    writeFileSync(path.join(d, 'sub', 'g.txt'), '2');
    writeFileSync(path.join(d, 'sub', 'deeper', 'h.txt'), '3');
    expect(await fsOk(client, 'fs.remove', { path: d, recursive: true })).toEqual({});
    expect(existsSync(d)).toBe(false);
  }, 20_000);

  test('agent-files / 删除（补充，规格正文）：不带 recursive 删除文件、删除空目录都成功', async () => {
    const { client, home } = await setupFiles(cleanups);
    const f = path.join(home, 'f.txt');
    const d = path.join(home, 'empty');
    writeFileSync(f, 'x');
    mkdirSync(d);
    expect(await fsOk(client, 'fs.remove', { path: f })).toEqual({});
    expect(existsSync(f)).toBe(false);
    expect(await fsOk(client, 'fs.remove', { path: d })).toEqual({});
    expect(existsSync(d)).toBe(false);
  }, 20_000);
});

describe('agent-files / 取真实路径', () => {
  test('agent-files / 取真实路径 / 取家目录：path 为 . 时返回中转端用户家目录的绝对路径（真实路径）', async () => {
    const { client, home } = await setupFiles(cleanups);
    const r = await fsOk(client, 'fs.realpath', { path: '.' });
    expect(path.isAbsolute(r.path)).toBe(true);
    // 真实路径：用系统的 realpath 比较（宿主机上临时目录可能经过 8.3 短名或大小写不同的写法）
    expect(r.path).toBe(realpathSync.native(home));
  }, 20_000);
});
