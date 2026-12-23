import { describe, expect, test } from 'vitest';
import { formatFailures, parseTscErrors, parseVitestFailures, stripAnsi, tailLines } from './test-failures.ts';

const E = '\u001b';

// 照 CI 上一次真实失败的输出（fix/ci 5663caf，ui (1)）缩写：彩色，层名是带背景色的 ` ui `。
const COLORED = [
  ` ${E}[31m❯${E}[39m ${E}[30m${E}[45m ui ${E}[49m${E}[39m client/test/a.ui.test.ts (1 test | 1 failed)`,
  `${E}[31m⎯⎯⎯⎯⎯⎯⎯${E}[39m${E}[1m${E}[41m Failed Tests 1 ${E}[49m${E}[22m${E}[31m⎯⎯⎯⎯⎯⎯⎯${E}[39m`,
  '',
  `${E}[41m${E}[1m FAIL ${E}[22m${E}[49m ${E}[30m${E}[45m ui ${E}[49m${E}[39m client/test/a.ui.test.ts${E}[2m > ${E}[22m数据目录 / 改到别的目录`,
  `${E}[31m${E}[1mAssertionError${E}[22m: expected true to be false // Object.is equality${E}[39m`,
  '',
  `${E}[32m- Expected${E}[39m`,
  `${E}[31m+ Received${E}[39m`,
  '',
  `${E}[36m ${E}[2m❯${E}[22m client/test/a.ui.test.ts:${E}[2m66:58${E}[22m${E}[39m`,
  `    ${E}[90m 66|${E}[39m   expect(x).toBe(false);`,
  '',
  `${E}[31m${E}[2m⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯${E}[22m${E}[39m`,
  '',
  ` Test Files  1 failed | 13 passed (14)`,
  '      Tests  1 failed | 64 passed (65)',
].join('\n');

describe('parseVitestFailures', () => {
  test('彩色输出：取用例名（去掉层名）、断言信息和位置', () => {
    expect(parseVitestFailures(COLORED)).toEqual([
      {
        name: 'client/test/a.ui.test.ts > 数据目录 / 改到别的目录',
        message: 'AssertionError: expected true to be false // Object.is equality',
        location: 'client/test/a.ui.test.ts:66:58',
      },
    ]);
  });

  test('gh run view --log-failed 把 ESC 写成字面的 ^[，照样认', () => {
    const caret = COLORED.replaceAll(E, '^[');
    expect(caret).not.toContain(E);
    expect(parseVitestFailures(caret)).toEqual(parseVitestFailures(COLORED));
    expect(parseVitestFailures(caret)).toHaveLength(1);
  });

  test('无色输出的层名 |unit| 也去掉；同一个错误连写的几行 FAIL 各算一个', () => {
    const out = [
      '⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯',
      '',
      ' FAIL  |unit| scripts/lib/x.test.ts > 组 > 甲',
      ' FAIL  |unit| scripts/lib/x.test.ts > 组 > 乙',
      'Error: 坏了',
      ' ❯ scripts/lib/x.test.ts:3:9',
      '⎯⎯⎯⎯[1/1]⎯',
    ].join('\r\n');
    expect(parseVitestFailures(out)).toEqual([
      { name: 'scripts/lib/x.test.ts > 组 > 甲', message: 'Error: 坏了', location: 'scripts/lib/x.test.ts:3:9' },
      { name: 'scripts/lib/x.test.ts > 组 > 乙', message: 'Error: 坏了', location: 'scripts/lib/x.test.ts:3:9' },
    ]);
  });

  test('导入失败的文件（Failed Suites）和未处理的错误也列出来', () => {
    const out = [
      '⎯⎯ Failed Suites 1 ⎯⎯',
      ' FAIL  |integration| agent/test/b.int.test.ts [ agent/test/b.int.test.ts ]',
      "Error: Cannot find module './gone.ts'",
      ' ❯ agent/test/b.int.test.ts:2:1',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯',
      'TypeError: x is not a function',
      ' ❯ agent/src/c.ts:10:5',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯',
    ].join('\n');
    const got = parseVitestFailures(out);
    expect(got.map((f) => f.name)).toEqual(['agent/test/b.int.test.ts [ agent/test/b.int.test.ts ]', 'Unhandled Rejection']);
    expect(got[1]).toEqual({ name: 'Unhandled Rejection', message: 'TypeError: x is not a function', location: 'agent/src/c.ts:10:5' });
  });

  test('同一个失败在日志里出现两次只算一个；全部通过时为空', () => {
    const block = ' FAIL  |unit| a.test.ts > t\nError: e\n ❯ a.test.ts:1:1\n⎯⎯⎯⎯';
    expect(parseVitestFailures(`${block}\n${block}`)).toHaveLength(1);
    expect(parseVitestFailures(' Test Files  3 passed (3)\n      Tests  9 passed (9)')).toEqual([]);
  });

  test('没有位置行时 location 为 null', () => {
    expect(parseVitestFailures(' FAIL  |unit| a.test.ts > t\nError: e\n⎯⎯⎯⎯')).toEqual([
      { name: 'a.test.ts > t', message: 'Error: e', location: null },
    ]);
  });
});

describe('parseTscErrors', () => {
  test('普通格式和 pretty 格式都认，其余行忽略', () => {
    const out = [
      "scripts/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.",
      '  这是续行',
      `${E}[96mscripts/b.ts${E}[0m:${E}[93m3${E}[0m:${E}[93m5${E}[0m - ${E}[91merror${E}[0m${E}[90m TS2304: ${E}[0mCannot find name 'y'.`,
      'Found 2 errors.',
    ].join('\n');
    expect(parseTscErrors(out)).toEqual([
      { name: 'TS2322', message: "Type 'string' is not assignable to type 'number'.", location: 'scripts/a.ts:1:14' },
      { name: 'TS2304', message: "Cannot find name 'y'.", location: 'scripts/b.ts:3:5' },
    ]);
  });
});

describe('formatFailures', () => {
  test('每个失败两行，超过上限的只写个数，过长的信息截短', () => {
    const fs = [1, 2, 3].map((n) => ({ name: `t${n}`, message: n === 1 ? 'x'.repeat(200) : '', location: n === 2 ? 'a.ts:1:1' : null }));
    const lines = formatFailures(fs, 2, '  ');
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe('  ✗ t1');
    expect(lines[1]).toBe(`    ${'x'.repeat(160)}…`);
    expect(lines[3]).toBe('    （没有错误信息）（a.ts:1:1）');
    expect(lines[4]).toBe('  …另有 1 个失败，见完整日志');
  });
});

test('stripAnsi 和 tailLines', () => {
  expect(stripAnsi(`${E}[31mred${E}[39m`)).toBe('red');
  expect(stripAnsi('^[[41m^[[1m FAIL ^[[22m')).toBe(' FAIL ');
  expect(tailLines('a\n\n b \r\nc\n', 2)).toEqual([' b', 'c']);
});
