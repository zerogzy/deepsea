// upload-allowlist.ts 的单元测试（p1c tasks 13.2、13.0 的 S1）。
// 用真实的临时目录（deepsea-test- 前缀）；目录链接用 junction（Windows 上不要管理员权限，Linux 上就是普通符号链接）。
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, lstatSync } from 'node:fs';
import { canonicalTmpdir } from '../../packages/test-kit/src/index.ts';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { UploadAllowlist } from '../src/main/upload-allowlist.ts';

const root = mkdtempSync(path.join(canonicalTmpdir(), 'deepsea-test-allow-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function file(rel: string, text = 'x'): string {
  const p = path.join(root, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, text);
  return p;
}

/** 会计数的 lstat：断言被拒绝的路径没有碰文件系统。 */
function countingLstat(): { calls: string[]; lstat: (p: string) => { isSymbolicLink(): boolean } } {
  const calls: string[] = [];
  return { calls, lstat: (p) => { calls.push(p); return lstatSync(p); } };
}

describe('UploadAllowlist', () => {
  it('没登记过的路径被拒绝，而且没有碰文件系统', () => {
    const secret = file('secret/deepsea-secret.txt');
    const picked = file('picked/deepsea-up.txt');
    const c = countingLstat();
    const a = new UploadAllowlist({ lstat: c.lstat });
    a.allow(picked);
    expect(a.check(secret)).toBeNull();
    expect(c.calls).toEqual([]);
  });

  it('登记过的文件可以上传，返回 resolve 后的路径', () => {
    const picked = file('picked2/deepsea-up.txt');
    const a = new UploadAllowlist();
    a.allow(picked);
    expect(a.check(picked)).toBe(path.resolve(picked));
    // 写法不同（多余的 . 段）但解析后相同
    expect(a.check(path.join(path.dirname(picked), '.', 'deepsea-up.txt'))).toBe(path.resolve(picked));
  });

  it('登记过的文件夹下的文件可以上传', () => {
    const dir = path.join(root, 'folder');
    const inner = file('folder/sub/b.txt');
    const a = new UploadAllowlist();
    a.allow(dir);
    expect(a.check(inner)).toBe(path.resolve(inner));
    expect(a.check(path.join(dir, 'sub'))).toBe(path.resolve(dir, 'sub'));
  });

  it('文件夹下经过符号链接的路径被拒绝', () => {
    const dir = path.join(root, 'withlink');
    mkdirSync(dir, { recursive: true });
    const outside = path.join(root, 'outside');
    file('outside/deepsea-secret.txt');
    const link = path.join(dir, 'link');
    symlinkSync(outside, link, 'junction');
    // 前提：这个链接确实被看成符号链接
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const a = new UploadAllowlist();
    a.allow(dir);
    expect(a.check(path.join(link, 'deepsea-secret.txt'))).toBeNull();
    expect(a.check(link)).toBeNull();
  });

  it('直接选中的链接本身可以上传它下面的文件', () => {
    const dir = path.join(root, 'withlink2');
    mkdirSync(dir, { recursive: true });
    const target = path.join(root, 'target2');
    const inner = file('target2/a.txt');
    const link = path.join(dir, 'link');
    symlinkSync(target, link, 'junction');
    const a = new UploadAllowlist();
    a.allow(dir);
    a.allow(link);
    expect(a.check(path.join(link, path.basename(inner)))).toBe(path.resolve(link, 'a.txt'));
  });

  it('带 .. 解析到登记的文件夹外面的被拒绝', () => {
    const dir = path.join(root, 'inside');
    mkdirSync(dir, { recursive: true });
    const secret = file('deepsea-secret2.txt');
    const a = new UploadAllowlist();
    a.allow(dir);
    expect(a.check(path.join(dir, '..', path.basename(secret)))).toBeNull();
  });

  it('只是前缀相同的路径不算在文件夹里', () => {
    const dir = path.join(root, 'pre');
    mkdirSync(dir, { recursive: true });
    const other = file('prefix-other/x.txt');
    const sibling = file('pre-x/x.txt');
    const a = new UploadAllowlist();
    a.allow(dir);
    expect(a.check(other)).toBeNull();
    expect(a.check(sibling)).toBeNull();
  });

  it('名字以 .. 开头的子项仍在文件夹里', () => {
    const dir = path.join(root, 'dots');
    const inner = file('dots/..deepsea.txt');
    const a = new UploadAllowlist();
    a.allow(dir);
    expect(a.check(inner)).toBe(path.resolve(inner));
  });

  it('空串、非字符串、带 NUL 的路径既登记不了也通不过', () => {
    const a = new UploadAllowlist();
    expect(a.allow('')).toBeNull();
    expect(a.allow(undefined)).toBeNull();
    expect(a.allow({ path: root })).toBeNull();
    expect(a.allow(`${root}\0x`)).toBeNull();
    expect(a.check('')).toBeNull();
    expect(a.check(42)).toBeNull();
    expect(a.check(root)).toBeNull();
  });

  it('Windows 路径不分大小写', () => {
    const a = new UploadAllowlist({ pathImpl: path.win32, lstat: () => ({ isSymbolicLink: () => false }) });
    a.allow('C:\\Users\\DeepSea\\Picked');
    expect(a.check('c:\\users\\deepsea\\picked\\a.txt')).toBe('c:\\users\\deepsea\\picked\\a.txt');
    expect(a.check('C:\\USERS\\DEEPSEA\\PICKED')).toBe('C:\\USERS\\DEEPSEA\\PICKED');
    expect(a.check('C:\\Users\\DeepSea\\PickedX\\a.txt')).toBeNull();
  });

  it('文件夹下的路径读不到（lstat 出错）时拒绝', () => {
    const a = new UploadAllowlist({ pathImpl: path.posix, lstat: () => { throw new Error('ENOENT'); } });
    a.allow('/deepsea/picked');
    expect(a.check('/deepsea/picked/missing.txt')).toBeNull();
  });
});
