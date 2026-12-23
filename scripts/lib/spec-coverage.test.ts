import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { SpecToolError, type Requirement } from './openspec-doc.ts';
import {
  checkCoverage,
  extractTestTexts,
  formatCoverage,
  listTestFiles,
  normalizeName,
  requirementsToCheck,
  runCoverage,
  scenarioCovered,
  toTestText,
  type TestText,
} from './spec-coverage.ts';

test('toTestText：去掉空白但记下空白的位置', () => {
  expect(toTestText('ab c\n')).toEqual({ text: 'abc', gaps: [false, false, true, true] });
  expect(toTestText('（x） y')).toEqual({ text: '(x)y', gaps: [false, false, false, true, false] });
});

test('normalizeName：去掉空白和引号，全角标点换成半角', () => {
  expect(normalizeName(' 带模型和 effort（"x"）：「y」，z／w ')).toBe('带模型和effort(x):y,z/w');
});

describe('extractTestTexts', () => {
  test('取 describe/test/it 的名字（含 .each 和换行后的名字）和注释，按出现顺序', () => {
    const src = [
      '// 场景测试：cap / 需求甲',
      '// 第二行',
      "import x from 'https://example.com/a';",
      "describe('cap / 需求甲', () => {",
      "  test.each(['/a', '/b'])('cap / 需求甲 / 场景（%s）', () => {});",
      '  it(',
      '    "换行后的名字",',
      '    () => {},',
      '  );',
      '  const y = 1; // 行尾注释',
      '  /* 块注释',
      '   * 第二行 */',
      '  test(`模板名`, () => {});',
      '});',
    ].join('\n');
    expect(extractTestTexts(src).map((t) => t.text)).toEqual([
      '场景测试:cap/需求甲第二行',
      'cap/需求甲',
      'cap/需求甲/场景(%s)',
      '换行后的名字',
      '行尾注释',
      '块注释第二行',
      '模板名',
    ]);
  });

  test('连续几行行注释之间算空白：换行处是名字的分界', () => {
    // 第二行 // 后面不带空格，换行是唯一的分界
    const [t] = extractTestTexts('// 覆盖 cap / 需求甲 的\n//场景一\n');
    expect(t!.text).toBe('覆盖cap/需求甲的场景一');
    expect(t!.gaps[t!.text.indexOf('场景一')]).toBe(true);
    expect(scenarioCovered({ capability: 'cap', requirement: '需求甲', scenario: '场景一' }, [t!])).toBe(true);
  });

  test('.skip、.todo 的名字不算；RE.test(…) 这种方法调用不算测试名', () => {
    const src = [
      "test.todo('cap / 需求 / 待写');",
      "it.skip('cap / 需求 / 跳过');",
      "describe.skip('cap / 需求');",
      "expect(RE.test('cap / 需求 / 正则')).toBe(true);",
      "obj.it('方法');",
      "test.concurrent('cap / 需求 / 并发', () => {});",
    ].join('\n');
    expect(extractTestTexts(src).map((t) => t.text)).toEqual(['cap/需求/并发']);
  });
});

describe('scenarioCovered', () => {
  const ref = { capability: 'cap', requirement: '需求甲', scenario: '场景一' };
  const texts = (...t: string[]): TestText[] => t.map(toTestText);

  test('a. 一处写了 能力 / 需求 / 场景', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲 / 场景一：细节'))).toBe(true);
  });

  test('b. 写了 能力 / 需求 之后到下一条需求之前出现场景名', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲', '场景一：细节'))).toBe(true);
    expect(scenarioCovered(ref, texts('场景测试：cap / 需求甲', '无关', '对应场景：别的、场景一（补充）'))).toBe(true);
    expect(scenarioCovered(ref, texts('场景测试：cap / 需求甲 的场景：场景一'))).toBe(true);
  });

  test('名字要前后是分隔符：场景名是别的场景名、需求名的一部分时不算', () => {
    // 场景"允许"不因为写了"本次对话总是允许"就算对上
    const allow = { capability: 'cap', requirement: '卡片', scenario: '允许' };
    expect(scenarioCovered(allow, texts('cap / 卡片 / 本次对话总是允许'))).toBe(false);
    expect(scenarioCovered(allow, texts('cap / 卡片', '本次对话总是允许'))).toBe(false);
    expect(scenarioCovered(allow, texts('cap / 卡片 / 允许：点了允许'))).toBe(true);
    // 场景名就是需求名时，只写 describe('能力 / 需求') 不算
    const same = { capability: 'cap', requirement: '切换模型', scenario: '切换模型' };
    expect(scenarioCovered(same, texts('cap / 切换模型', '换成 opus'))).toBe(false);
    expect(scenarioCovered(same, texts('cap / 切换模型', '切换模型：换成 opus'))).toBe(true);
    // 前缀相同的名字
    expect(scenarioCovered(ref, texts('cap / 需求甲 / 场景一二'))).toBe(false);
    expect(scenarioCovered(ref, texts('cap / 需求甲', '场景一的设置'))).toBe(false);
    expect(scenarioCovered(ref, texts('cap', '需求甲 / 场景一二'))).toBe(false);
  });

  test('原文的空白和 ！？— 也算分界；名字里的空白不影响比较', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲 / 场景一 时报错'))).toBe(true);
    expect(scenarioCovered(ref, texts('cap / 需求甲', '场景一 成功'))).toBe(true);
    expect(scenarioCovered(ref, texts('// cap / 需求甲', '覆盖 场景一'))).toBe(true);
    expect(scenarioCovered(ref, texts('cap / 需求甲 / 场景一！'))).toBe(true);
    expect(scenarioCovered(ref, texts('cap / 需求甲 / 场景一——补'))).toBe(true);
    const spaced = { capability: 'cap', requirement: '需求', scenario: '带模型和 effort' };
    expect(scenarioCovered(spaced, texts('cap / 需求 / 带模型和effort'))).toBe(true);
    expect(scenarioCovered(spaced, texts('cap / 需求', '带模型和 effort：细节'))).toBe(true);
  });

  test('需求名、能力名也要整段：需求甲甲、my-cap、cap-x 都不算', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲甲 / 场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('cap / 需求甲甲', '场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('my-cap / 需求甲 / 场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('my-cap / 需求甲', '场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('cap-x', '需求甲 / 场景一'))).toBe(false);
    // 更短的需求名"需求"写过之后，"需求甲"那一段照常开始
    const short = { capability: 'cap', requirement: '需求', scenario: '场景一' };
    expect(scenarioCovered(short, texts('cap / 需求甲', '场景一'))).toBe(false);
    // 能力名前面紧挨着中文照样认
    expect(scenarioCovered(ref, texts('场景测试：cap / 需求甲 里的几个场景', '场景一'))).toBe(true);
  });

  test('b. 场景名出现在别的需求那一段里、或者在 能力 / 需求 之前，不算', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲', '别的场景', 'cap / 需求乙', '场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('场景一', 'cap / 需求甲'))).toBe(false);
    expect(scenarioCovered(ref, texts('场景一 见 cap / 需求甲'))).toBe(false);
    expect(scenarioCovered(ref, texts('cap / 需求甲 见 场景一'))).toBe(true);
  });

  test('b. 一处文字里写了几条需求时也逐个分段', () => {
    const two = { capability: 'cap', requirement: '需求甲', scenario: '场景二' };
    expect(scenarioCovered(two, texts('cap / 需求甲 / 场景一；cap / 需求乙 / 场景二'))).toBe(false);
    expect(scenarioCovered(two, texts('cap / 需求甲、cap / 需求乙 的 场景二'))).toBe(false);
    expect(scenarioCovered(two, texts('cap / 需求甲；cap / 需求乙', '场景二'))).toBe(false);
    // 反过来：需求乙在前、需求甲在后，需求甲那段里的场景照常算，状态延续到下一处
    expect(scenarioCovered(two, texts('cap / 需求乙 / 场景一；cap / 需求甲 的 场景二'))).toBe(true);
    expect(scenarioCovered(two, texts('cap / 需求乙；cap / 需求甲', '场景二'))).toBe(true);
    // 段前面的部分沿用上一处的状态
    expect(scenarioCovered(two, texts('cap / 需求甲', '场景二；cap / 需求乙'))).toBe(true);
    expect(scenarioCovered(two, texts('cap / 需求乙', '场景二；cap / 需求甲'))).toBe(false);
  });

  test('c. 写了能力，另一处写了 需求 / 场景', () => {
    expect(scenarioCovered(ref, texts('场景测试：cap 里的场景：需求甲 / 场景一；需求乙 / 场景二'))).toBe(true);
    expect(scenarioCovered(ref, texts('// cap', '需求甲 / 场景一'))).toBe(true);
  });

  test('能力名不对、需求名不对、只有场景名，都不算', () => {
    expect(scenarioCovered(ref, texts('other / 需求甲 / 场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('cap / 需求乙 / 场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('cap', '场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('需求甲 / 场景一'))).toBe(false);
  });
});

const req = (capability: string, name: string, section: Requirement['section'], scenarios: string[]): Requirement => ({
  capability,
  name,
  section,
  scenarios,
  text: '',
});

describe('requirementsToCheck', () => {
  const reqs = [req('a', '甲', 'ADDED', ['s1']), req('a', '乙', 'MODIFIED', ['s2']), req('a', '丙', 'REMOVED', ['s3'])];

  test('不带组号：ADDED、MODIFIED 的，不含 REMOVED', () => {
    expect(requirementsToCheck(reqs, null).map((r) => r.name)).toEqual(['甲', '乙']);
  });

  test('带组号：只取组里「」引到的；引到 REMOVED 的也不算', () => {
    expect(requirementsToCheck(reqs, '## 3. x（a「乙」「丙」「不是需求」）').map((r) => r.name)).toEqual(['乙']);
    expect(requirementsToCheck(reqs, '## 4. 没有引用')).toEqual([]);
  });
});

test('checkCoverage 和 formatCoverage：没对上的一行一个，最后一行是合计', () => {
  const reqs = [req('cap', '需求甲', 'ADDED', ['场景一', '场景二']), req('cap', '需求乙', 'ADDED', ['场景三'])];
  const files = new Map([
    ['a.test.ts', [toTestText('cap / 需求甲 / 场景一')]],
    ['b.test.ts', [toTestText('cap / 需求乙'), toTestText('场景三')]],
  ]);
  const result = checkCoverage(reqs, files);
  expect(result.missing).toEqual([{ capability: 'cap', requirement: '需求甲', scenario: '场景二' }]);
  expect(formatCoverage(result)).toEqual(['没对上：cap / 需求甲 / 场景二', '合计：3 个场景，对上 2 个，没对上 1 个']);
});

test('formatCoverage：带组号而组里没引到需求时多一行提示，合计仍在最后', () => {
  const empty = { scenarios: [], missing: [] };
  expect(formatCoverage(empty, true)).toEqual([
    '这一组没有用「需求名」引到变更规格里 ADDED、MODIFIED 的需求，没有可对照的场景',
    '合计：0 个场景，对上 0 个，没对上 0 个',
  ]);
  expect(formatCoverage(empty)).toEqual(['合计：0 个场景，对上 0 个，没对上 0 个']);
});

function write(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

test('listTestFiles：只找 *.test.ts，不进 node_modules，不跟随链接', () => {
  const root = makeTempDir('speccov');
  write(root, 'agent/test/a.test.ts', '');
  write(root, 'agent/test/a.int.test.ts', '');
  write(root, 'agent/src/a.ts', '');
  write(root, 'packages/p/test/b.test.ts', '');
  write(root, 'packages/p/node_modules/dep/c.test.ts', '');
  write(root, 'reference/orca/d.test.ts', '');
  const outside = makeTempDir('speccov-outside');
  write(outside, 'e.test.ts', '');
  symlinkSync(outside, path.join(root, 'agent/linked'), 'junction');
  expect(listTestFiles(root)).toEqual(['agent/test/a.int.test.ts', 'agent/test/a.test.ts', 'packages/p/test/b.test.ts']);
});

describe('runCoverage', () => {
  function repo(): string {
    const root = makeTempDir('speccov');
    write(
      root,
      'openspec/changes/demo/specs/cap/spec.md',
      '## ADDED Requirements\n\n### Requirement: 需求甲\n\n#### Scenario: 场景一\n\n#### Scenario: 场景二\n\n' +
        '## REMOVED Requirements\n\n### Requirement: 删掉的\n\n#### Scenario: 不算\n',
    );
    write(root, 'openspec/changes/demo/tasks.md', '## 1. 组一（cap「需求甲」）\n\n## 2. 组二\n');
    write(root, 'agent/test/x.test.ts', "describe('cap / 需求甲', () => { test('场景一：细节', () => {}); });\n");
    return root;
  }

  test('对上的和没对上的；REMOVED 的不算', () => {
    const r = runCoverage(repo(), 'demo', null);
    expect(r.scenarios).toHaveLength(2);
    expect(r.missing.map((m) => m.scenario)).toEqual(['场景二']);
  });

  test('带组号只看这一组引到的需求；组不存在报错', () => {
    const root = repo();
    expect(runCoverage(root, 'demo', '1').scenarios).toHaveLength(2);
    expect(runCoverage(root, 'demo', '2').scenarios).toHaveLength(0);
    expect(() => runCoverage(root, 'demo', '9')).toThrow(SpecToolError);
    expect(() => runCoverage(root, 'nope', null)).toThrow(SpecToolError);
  });
});
