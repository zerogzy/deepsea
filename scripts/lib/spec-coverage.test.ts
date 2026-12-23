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
} from './spec-coverage.ts';

test('normalizeName：去掉空白和引号，全角标点换成半角', () => {
  expect(normalizeName(' 带模型和 effort（"x"）：「y」，z／w ')).toBe('带模型和effort(x):y,z/w');
});

describe('extractTestTexts', () => {
  test('取 describe/test/it 的名字（含 .each、.skip 和换行后的名字）和注释，按出现顺序', () => {
    const src = [
      '// 场景测试：cap / 需求甲',
      '// 第二行',
      "import x from 'https://example.com/a';",
      "describe('cap / 需求甲', () => {",
      "  test.each(['/a', '/b'])('cap / 需求甲 / 场景（%s）', () => {});",
      '  it.skip(',
      '    "换行后的名字",',
      '    () => {},',
      '  );',
      '  const y = 1; // 行尾注释',
      '  /* 块注释',
      '   * 第二行 */',
      '  test(`模板名`, () => {});',
      '});',
    ].join('\n');
    expect(extractTestTexts(src)).toEqual([
      '场景测试:cap/需求甲第二行',
      'cap/需求甲',
      'cap/需求甲/场景(%s)',
      '换行后的名字',
      '行尾注释',
      '块注释第二行',
      '模板名',
    ]);
  });
});

describe('scenarioCovered', () => {
  const ref = { capability: 'cap', requirement: '需求甲', scenario: '场景一' };
  const texts = (...t: string[]): string[] => t.map(normalizeName);

  test('a. 一处写了 能力 / 需求 / 场景', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲 / 场景一：细节'))).toBe(true);
  });

  test('b. 写了 能力 / 需求 之后到下一条需求之前出现场景名', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲', '场景一：细节'))).toBe(true);
    expect(scenarioCovered(ref, texts('场景测试：cap / 需求甲', '无关', '前面有字的场景一'))).toBe(true);
  });

  test('b. 场景名出现在别的需求那一段里、或者在 能力 / 需求 之前，不算', () => {
    expect(scenarioCovered(ref, texts('cap / 需求甲', '别的场景', 'cap / 需求乙', '场景一'))).toBe(false);
    expect(scenarioCovered(ref, texts('场景一', 'cap / 需求甲'))).toBe(false);
  });

  test('c. 写了能力，另一处写了 需求 / 场景', () => {
    expect(scenarioCovered(ref, texts('场景测试：cap 里的场景：需求甲 / 场景一；需求乙 / 场景二'))).toBe(true);
    expect(scenarioCovered(ref, texts('// cap', 'describe 需求甲 / 场景一'))).toBe(true);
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
    ['a.test.ts', [normalizeName('cap / 需求甲 / 场景一')]],
    ['b.test.ts', [normalizeName('cap / 需求乙'), '场景三']],
  ]);
  const result = checkCoverage(reqs, files);
  expect(result.missing).toEqual([{ capability: 'cap', requirement: '需求甲', scenario: '场景二' }]);
  expect(formatCoverage(result)).toEqual(['没对上：cap / 需求甲 / 场景二', '合计：3 个场景，对上 2 个，没对上 1 个']);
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
