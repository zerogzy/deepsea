// ls 的排序和每行的格式（p1b design.md 决策 14）。
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../test-kit/src/index.ts';
import { compareCodePoints, formatEntry, placeDownloaded } from '../src/transfer.ts';

describe('compareCodePoints', () => {
  test('按码点排序：增补平面的字符排在 U+E000–U+FFFF 之后（按 UTF-16 码元会排在前面）', () => {
    const names = ['￿', '\u{1f600}', 'b', 'a', 'B', 'ab', '', ''];
    expect([...names].sort(compareCodePoints)).toEqual(['', 'B', 'a', 'ab', 'b', '', '￿', '\u{1f600}']);
    expect(compareCodePoints('a', 'a')).toBe(0);
  });
});

describe('formatEntry', () => {
  test('<类型> <大小> <修改时间（UTC ISO 8601）> <名字>', () => {
    const base = { size: 12, mtimeMs: Date.UTC(2026, 0, 2, 3, 4, 5, 6), atimeMs: 0 };
    expect(formatEntry({ ...base, type: 'file', name: 'a.txt' })).toBe('- 12 2026-01-02T03:04:05.006Z a.txt');
    expect(formatEntry({ ...base, type: 'dir', name: 'sub' })).toMatch(/^d 12 /);
    expect(formatEntry({ ...base, type: 'symlink', name: 'l' })).toMatch(/^l 12 /);
    expect(formatEntry({ ...base, type: 'other', name: 'p' })).toMatch(/^\? 12 /);
  });

  test('名字转义后只占一行', () => {
    const line = formatEntry({ type: 'file', size: 0, mtimeMs: 0, atimeMs: 0, name: 'x\ny\u001bz' });
    expect(line).toBe('- 0 1970-01-01T00:00:00.000Z x\\x0ay\\x1bz');
    expect(line).not.toMatch(/[\n\u001b]/);
  });

  test('修改时间超出 Date 的范围：写成 ?，不抛错', () => {
    expect(formatEntry({ type: 'file', size: 0, mtimeMs: 9e15, atimeMs: 0, name: 'a' })).toBe('- 0 ? a');
  });
});

describe('placeDownloaded（下载放到目标，统一审查第 1 轮 S-client-3）', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const setup = () => {
    const dir = makeTempDir('place');
    dirs.push(dir);
    const tmp = path.join(dir, '.t.deepsea-00000000.part');
    const target = path.join(dir, 't');
    writeFileSync(tmp, 'new');
    return { tmp, target };
  };

  test('不覆盖、目标不存在：放到目标，临时文件不在了', async () => {
    const { tmp, target } = setup();
    expect(await placeDownloaded(tmp, target, false)).toBe('ok');
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(existsSync(tmp)).toBe(false);
  });

  test('不覆盖、目标在下载期间被建出来：回 exists，目标不变，临时文件留给调用方删', async () => {
    const { tmp, target } = setup();
    writeFileSync(target, 'old');
    expect(await placeDownloaded(tmp, target, false)).toBe('exists');
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(existsSync(tmp)).toBe(true);
  });

  test('覆盖：替换已有的目标', async () => {
    const { tmp, target } = setup();
    writeFileSync(target, 'old');
    expect(await placeDownloaded(tmp, target, true)).toBe('ok');
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(existsSync(tmp)).toBe(false);
  });
});
