import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { parseRelatedArgs, UsageError } from './related-args.ts';

/** 造一个假仓库：src/a.ts、test/scenarios/cap/s.test.ts、node_modules 和一个指向外部的链接。 */
function fakeRepo(): string {
  const root = makeTempDir('related');
  for (const f of ['src/a.ts', 'src/readme.md', 'test/scenarios/cap/s.test.ts', 'test/scenarios/cap/nested/t.test.ts']) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), '');
  }
  mkdirSync(path.join(root, 'test/scenarios/cap/node_modules/dep'), { recursive: true });
  writeFileSync(path.join(root, 'test/scenarios/cap/node_modules/dep/index.d.ts'), '');
  const outside = makeTempDir('outside');
  writeFileSync(path.join(outside, 'x.ts'), '');
  symlinkSync(outside, path.join(root, 'test/scenarios/cap/linked'), 'junction');
  mkdirSync(path.join(root, 'reference/orca'), { recursive: true });
  writeFileSync(path.join(root, 'reference/orca/big.ts'), '');
  mkdirSync(path.join(root, 'test/scenarios/cap/reference'), { recursive: true });
  writeFileSync(path.join(root, 'test/scenarios/cap/reference/r.test.ts'), '');
  mkdirSync(path.join(root, 'empty'));
  writeFileSync(path.join(root, 'empty/notes.md'), '');
  return root;
}

const neverInHead = (): boolean => false;

describe('parseRelatedArgs', () => {
  test('目录展开成其中的 .ts 文件，不进入 node_modules，不跟随链接', () => {
    const root = fakeRepo();
    const { files, options } = parseRelatedArgs(['test/scenarios/cap'], { root, existsInHead: neverInHead });
    expect(files.sort()).toEqual([
      'test/scenarios/cap/nested/t.test.ts',
      'test/scenarios/cap/reference/r.test.ts',
      'test/scenarios/cap/s.test.ts',
    ]);
    expect(options).toEqual([]);
  });

  test('展开仓库根时不进入 reference/', () => {
    const root = fakeRepo();
    const { files } = parseRelatedArgs(['.'], { root, existsInHead: neverInHead });
    expect(files.some((f) => f.startsWith('reference/'))).toBe(false);
    expect(files).toContain('src/a.ts');
    // 只跳过仓库根下的 reference/，包里叫 reference 的子目录照常展开。
    expect(files).toContain('test/scenarios/cap/reference/r.test.ts');
  });

  test('直接指定仓库根下的 reference/ 时报错', () => {
    const root = fakeRepo();
    expect(() => parseRelatedArgs(['reference/orca'], { root, existsInHead: neverInHead })).toThrow(UsageError);
    expect(() => parseRelatedArgs(['reference'], { root, existsInHead: neverInHead })).toThrow(UsageError);
  });

  test('文件原样保留，路径统一为相对仓库根、/ 分隔', () => {
    const root = fakeRepo();
    const { files } = parseRelatedArgs([path.join(root, 'src', 'a.ts'), 'src/a.ts'], { root, existsInHead: neverInHead });
    expect(files).toEqual(['src/a.ts', 'src/a.ts']);
  });

  test('-- 之后的参数原样作为 vitest 选项，带独立取值的选项不会吞掉文件', () => {
    const root = fakeRepo();
    const { files, options } = parseRelatedArgs(['src/a.ts', '--', '--reporter', 'verbose'], {
      root,
      existsInHead: neverInHead,
    });
    expect(files).toEqual(['src/a.ts']);
    expect(options).toEqual(['--reporter', 'verbose']);
  });

  test('-- 之前出现选项时报错', () => {
    const root = fakeRepo();
    expect(() => parseRelatedArgs(['src/a.ts', '--reporter', 'verbose'], { root, existsInHead: neverInHead })).toThrow(
      UsageError,
    );
  });

  test('没有给路径时报错', () => {
    const root = fakeRepo();
    expect(() => parseRelatedArgs([], { root, existsInHead: neverInHead })).toThrow(UsageError);
    expect(() => parseRelatedArgs(['--', '--reporter=dot'], { root, existsInHead: neverInHead })).toThrow(UsageError);
  });

  test('路径不存在、HEAD 里也没有（多半是写错了）时报错，不会悄悄"没有找到测试"', () => {
    const root = fakeRepo();
    expect(() => parseRelatedArgs(['test/scenarioz/cap'], { root, existsInHead: neverInHead })).toThrow(UsageError);
  });

  test('路径不存在但 HEAD 里有（改动是删除文件）时原样交给 vitest', () => {
    const root = fakeRepo();
    const asked: string[] = [];
    const { files } = parseRelatedArgs(['src/deleted.ts'], {
      root,
      existsInHead: (p) => {
        asked.push(p);
        return true;
      },
    });
    expect(asked).toEqual(['src/deleted.ts']);
    expect(files).toEqual(['src/deleted.ts']);
  });

  test('目录里没有 .ts 文件时报错', () => {
    const root = fakeRepo();
    expect(() => parseRelatedArgs(['empty'], { root, existsInHead: neverInHead })).toThrow(UsageError);
  });

  test('仓库外的路径报错', () => {
    const root = fakeRepo();
    expect(() => parseRelatedArgs(['../elsewhere.ts'], { root, existsInHead: () => true })).toThrow(UsageError);
  });
});
