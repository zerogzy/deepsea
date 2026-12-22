// 场景测试（Linux 专有）：agent-files 里和符号链接有关的场景。
// 依据：specs/agent-files/spec.md「列目录」「查看文件信息」「改名和移动」「删除」「取真实路径」；design.md 决策 7、15。
// Windows 上建符号链接要特权，所以放在开发 VM 里跑（pnpm test:vm）。
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { Cleanups } from '../session-helpers.ts';
import { fsFails, fsOk, makeTestDir, setupFiles } from '../file-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-files / 列目录（符号链接）', () => {
  test('agent-files / 列目录 / 列出各种条目：a.txt(5 字节) file、sub dir、link symlink、.hidden file；truncated false，omitted 0', async () => {
    const { client } = await setupFiles(cleanups);
    const dir = makeTestDir(cleanups, 'kinds');
    writeFileSync(path.join(dir, 'a.txt'), 'hello');
    mkdirSync(path.join(dir, 'sub'));
    symlinkSync('sub', path.join(dir, 'link'));
    writeFileSync(path.join(dir, '.hidden'), '');
    const r = await fsOk(client, 'fs.list', { path: dir });
    const byName = new Map(r.entries.map((e) => [e.name, e]));
    expect([...byName.keys()].sort()).toEqual(['.hidden', 'a.txt', 'link', 'sub']);
    expect(byName.get('a.txt')).toMatchObject({ type: 'file', size: 5 });
    expect(byName.get('sub')!.type).toBe('dir');
    expect(byName.get('link')!.type).toBe('symlink');
    expect(byName.get('.hidden')!.type).toBe('file');
    expect(r.truncated).toBe(false);
    expect(r.omitted).toBe(0);
  }, 20_000);
});

describe('agent-files / 查看文件信息（符号链接）', () => {
  test('agent-files / 查看文件信息 / 跟随符号链接：指向目录的符号链接，type 为 dir', async () => {
    const { client, home } = await setupFiles(cleanups);
    mkdirSync(path.join(home, 'target'));
    const link = path.join(home, 'link');
    symlinkSync(path.join(home, 'target'), link);
    // 前提：确实是符号链接
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const st = await fsOk(client, 'fs.stat', { path: link });
    expect(st.type).toBe('dir');
  }, 20_000);

  test('agent-files / 查看文件信息 / 断开的符号链接：指向不存在路径的符号链接，返回 FS_FAILED not_found', async () => {
    const { client, home } = await setupFiles(cleanups);
    const link = path.join(home, 'dangling');
    symlinkSync(path.join(home, 'nowhere'), link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    await fsFails(client, 'fs.stat', { path: link }, 'not_found');
  }, 20_000);
});

describe('agent-files / 改名和移动（符号链接）', () => {
  test('agent-files / 改名和移动（补充，规格正文）：to 是指向不存在目标的符号链接，不带 overwrite，返回 FS_FAILED exists，什么都没变', async () => {
    const { client, home } = await setupFiles(cleanups);
    const from = path.join(home, 'a.txt');
    const to = path.join(home, 'dangling');
    writeFileSync(from, 'AAA');
    symlinkSync(path.join(home, 'nowhere'), to);
    await fsFails(client, 'fs.rename', { from, to }, 'exists');
    expect(readFileSync(from, 'utf8')).toBe('AAA');
    expect(lstatSync(to).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(home, 'nowhere'))).toBe(false);
  }, 20_000);
});

describe('agent-files / 删除（符号链接）', () => {
  test('agent-files / 删除 / 删除符号链接不影响目标：d 里的 link 指向外部目录 t，递归删除 d，d 不存在，t 和它里面的文件都还在', async () => {
    const { client, home } = await setupFiles(cleanups);
    const t = makeTestDir(cleanups, 'linktarget');
    writeFileSync(path.join(t, 'keep.txt'), 'keep');
    mkdirSync(path.join(t, 'inner'));
    writeFileSync(path.join(t, 'inner', 'deep.txt'), 'deep');
    const d = path.join(home, 'd');
    mkdirSync(d);
    symlinkSync(t, path.join(d, 'link'));
    expect(await fsOk(client, 'fs.remove', { path: d, recursive: true })).toEqual({});
    expect(existsSync(d)).toBe(false);
    expect(readFileSync(path.join(t, 'keep.txt'), 'utf8')).toBe('keep');
    expect(readFileSync(path.join(t, 'inner', 'deep.txt'), 'utf8')).toBe('deep');
  }, 20_000);

  test('agent-files / 删除（补充，规格正文）：不带 recursive 删除指向目录的符号链接，删的是链接本身，目录和内容还在', async () => {
    const { client, home } = await setupFiles(cleanups);
    const t = path.join(home, 't');
    mkdirSync(t);
    writeFileSync(path.join(t, 'f.txt'), 'f');
    const link = path.join(home, 'link');
    symlinkSync(t, link);
    expect(await fsOk(client, 'fs.remove', { path: link })).toEqual({});
    expect(existsSync(link)).toBe(false);
    expect(readFileSync(path.join(t, 'f.txt'), 'utf8')).toBe('f');
  }, 20_000);
});

describe('agent-files / 取真实路径（符号链接）', () => {
  test('agent-files / 取真实路径 / 解析符号链接：指向目录 x 的符号链接，返回 x 的真实路径', async () => {
    const { client, home } = await setupFiles(cleanups);
    const x = makeTestDir(cleanups, 'realx');
    const link = path.join(home, 'tox');
    symlinkSync(x, link);
    const r = await fsOk(client, 'fs.realpath', { path: link });
    expect(r.path).toBe(realpathSync(x));
    expect(r.path).not.toBe(link);
  }, 20_000);
});
