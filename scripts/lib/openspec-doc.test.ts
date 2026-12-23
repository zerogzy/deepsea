import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import {
  extractDecisionRefs,
  extractNameRefs,
  findChangeDir,
  findGroup,
  lookupRequirement,
  parseDecisions,
  parseSpec,
  parseTaskGroups,
  readChange,
  readSpecsDir,
  SpecToolError,
  type Requirement,
} from './openspec-doc.ts';

const CHANGE_SPEC = `## ADDED Requirements

### Requirement: 开会话

中转端 SHALL 开会话。

#### Scenario: 开一个新会话
- **WHEN** 调用
- **THEN** 返回

#### Scenario: 工作目录不存在
- **THEN** 报错

## MODIFIED Requirements

### Requirement: 列出会话

正文。

#### Scenario: 列出会话
- **THEN** 列出

## REMOVED Requirements

### Requirement: 旧需求

**Reason**: 不要了
`;

describe('parseSpec', () => {
  test('按节分出需求和场景，正文含全部场景，到下一个需求为止', () => {
    const reqs = parseSpec('agent-session', CHANGE_SPEC);
    expect(reqs.map((r) => [r.section, r.name, r.scenarios])).toEqual([
      ['ADDED', '开会话', ['开一个新会话', '工作目录不存在']],
      ['MODIFIED', '列出会话', ['列出会话']],
      ['REMOVED', '旧需求', []],
    ]);
    expect(reqs[0]!.capability).toBe('agent-session');
    expect(reqs[0]!.text.startsWith('### Requirement: 开会话\n')).toBe(true);
    expect(reqs[0]!.text).toContain('#### Scenario: 工作目录不存在\n- **THEN** 报错');
    expect(reqs[0]!.text).not.toContain('MODIFIED');
  });

  test('现有规格的 ## Requirements 算 CURRENT；## Purpose 下的不算需求', () => {
    const text = '# x\n\n## Purpose\n\n### Requirement: 不算\n\n## Requirements\n\n### Requirement: 算\r\n\r\n#### Scenario: 甲\r\n';
    const reqs = parseSpec('cap', text);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ section: 'CURRENT', name: '算', scenarios: ['甲'] });
  });
});

const TASKS = `# Tasks

## 怎么做

说明里的「不算」。

## 1. 第一组（agent-session「开会话」）

- [ ] 1.1 按决策 2 做。

## 12. 第十二组

- [ ] 12.1 x
`;

test('parseTaskGroups：只认 ## <数字>. 的组，到下一个 ## 为止', () => {
  const groups = parseTaskGroups(TASKS);
  expect(groups.map((g) => [g.number, g.title])).toEqual([
    ['1', '第一组（agent-session「开会话」）'],
    ['12', '第十二组'],
  ]);
  expect(groups[0]!.text).toBe('## 1. 第一组（agent-session「开会话」）\n\n- [ ] 1.1 按决策 2 做。');
});

test('parseDecisions：### N. 一节到下一个 ### 或 ## 为止', () => {
  const design = '## Decisions\n\n### 1. 甲\n\n甲的正文\n#### 细节\n细节正文\n\n### 2. 乙\n\n乙\n\n## Risks\n\n风险\n';
  const d = parseDecisions(design);
  expect([...d.keys()]).toEqual(['1', '2']);
  expect(d.get('1')).toBe('### 1. 甲\n\n甲的正文\n#### 细节\n细节正文');
  expect(d.get('2')).toBe('### 2. 乙\n\n乙');
});

test('parseDecisions：也认 ### 决策 N：标题；### 12 个文件 这种不算', () => {
  const d = parseDecisions('### 决策 1：甲\n\n一\n\n### 决策2. 乙\n\n二\n\n### 12 个文件\n\n不算\n');
  expect([...d.keys()]).toEqual(['1', '2']);
  expect(d.get('1')).toBe('### 决策 1：甲\n\n一');
});

describe('extractNameRefs', () => {
  test('连写的几个「」共用前面的能力名；去重；前面不是能力名的为 null', () => {
    const text = '（agent-session「开会话」「分叉对话」；session-approval「列出待回答的请求」）按决策 14「场景放在哪一层」，见 `docs/x.md`「什么时候跑什么」，再提「开会话」';
    expect(extractNameRefs(text)).toEqual([
      { capability: 'agent-session', name: '开会话' },
      { capability: 'agent-session', name: '分叉对话' },
      { capability: 'session-approval', name: '列出待回答的请求' },
      { capability: null, name: '场景放在哪一层' },
      { capability: null, name: '什么时候跑什么' },
      { capability: null, name: '开会话' },
    ]);
  });

  test('没有「」时为空', () => {
    expect(extractNameRefs('没有引号')).toEqual([]);
  });
});

test('extractDecisionRefs：本变更的和别的变更的分开，去重', () => {
  const text = '按决策 6、design.md 决策 6 和决策14，参照 p1c-desktop-client 决策 14';
  expect(extractDecisionRefs(text, 'p2-manager')).toEqual([
    { number: '6', otherChange: null },
    { number: '14', otherChange: null },
    { number: '14', otherChange: 'p1c-desktop-client' },
  ]);
  expect(extractDecisionRefs('p2-manager 决策 3', 'p2-manager')).toEqual([{ number: '3', otherChange: null }]);
});

test('extractDecisionRefs：顿号、和连写的几个号都算，逗号隔开的不算', () => {
  const nums = (t: string): string[] => extractDecisionRefs(t, 'x').map((d) => d.number);
  expect(nums('按决策 6、7 做')).toEqual(['6', '7']);
  expect(nums('决策 1、2 和 3')).toEqual(['1', '2', '3']);
  expect(nums('决策 8、10；另见第 4 组')).toEqual(['8', '10']);
  expect(nums('决策 2，3 个场景都要测')).toEqual(['2']);
  expect(nums('决策 2, 3 个文件')).toEqual(['2']);
  expect(extractDecisionRefs('p1c-desktop-client 决策 3、5', 'x')).toEqual([
    { number: '3', otherChange: 'p1c-desktop-client' },
    { number: '5', otherChange: 'p1c-desktop-client' },
  ]);
});

describe('lookupRequirement', () => {
  const req = (capability: string, name: string): Requirement => ({ capability, name, section: 'ADDED', scenarios: [], text: '' });
  const change = [req('a', '开会话'), req('b', '开会话')];
  const current = [req('a', '开会话'), req('c', '只在现有规格里')];

  test('先找变更规格；写了能力名就只取那个能力的', () => {
    expect(lookupRequirement({ capability: null, name: '开会话' }, change, current)).toEqual([change[0], change[1]]);
    expect(lookupRequirement({ capability: 'b', name: '开会话' }, change, current)).toEqual([change[1]]);
  });

  test('变更规格里没有才找现有规格；能力名对不上时不过滤；都没有为空', () => {
    expect(lookupRequirement({ capability: null, name: '只在现有规格里' }, change, current)).toEqual([current[1]]);
    expect(lookupRequirement({ capability: 'zzz', name: '开会话' }, change, current)).toEqual([change[0], change[1]]);
    expect(lookupRequirement({ capability: null, name: '没有' }, change, current)).toEqual([]);
  });
});

describe('findChangeDir 和 readChange', () => {
  function repo(): string {
    const root = makeTempDir('openspec');
    mkdirSync(path.join(root, 'openspec/changes/live-one/specs/cap'), { recursive: true });
    writeFileSync(path.join(root, 'openspec/changes/live-one/specs/cap/spec.md'), CHANGE_SPEC);
    writeFileSync(path.join(root, 'openspec/changes/live-one/tasks.md'), TASKS);
    for (const d of ['2026-12-01-old-one', '2026-12-05-old-one', '2026-12-02-other']) {
      mkdirSync(path.join(root, 'openspec/changes/archive', d), { recursive: true });
    }
    return root;
  }

  test('先找进行中的变更，再找归档的（同名取日期最新的）', () => {
    const root = repo();
    expect(findChangeDir(root, 'live-one')).toBe(path.join(root, 'openspec/changes/live-one'));
    expect(findChangeDir(root, 'old-one')).toBe(path.join(root, 'openspec/changes/archive/2026-12-05-old-one'));
  });

  test('不存在、名字不合法时报 SpecToolError', () => {
    const root = repo();
    expect(() => findChangeDir(root, 'nope')).toThrow(SpecToolError);
    for (const bad of ['../x', 'a/b', 'archive', 'Upper', '']) expect(() => findChangeDir(root, bad)).toThrow(/变更名不合法/);
  });

  test('readChange 读出规格和 tasks；findGroup 按组号找，没有的组报错', () => {
    const change = readChange(repo(), 'live-one');
    expect(change.design).toBeNull();
    expect(change.requirements.map((r) => r.name)).toEqual(['开会话', '列出会话', '旧需求']);
    expect(findGroup(change, '12').title).toBe('第十二组');
    expect(findGroup(change, '01').number).toBe('1');
    expect(() => findGroup(change, '3')).toThrow(/没有第 3 组/);
    expect(() => findGroup(change, 'x')).toThrow(/组号要是数字/);
  });

  test('变更目录、能力目录是链接（junction）时不跟过去', () => {
    const root = repo();
    const outside = makeTempDir('openspec-outside');
    mkdirSync(path.join(outside, 'cap'), { recursive: true });
    writeFileSync(path.join(outside, 'cap/spec.md'), CHANGE_SPEC);
    symlinkSync(outside, path.join(root, 'openspec/changes/linked'), 'junction');
    expect(() => findChangeDir(root, 'linked')).toThrow(/找不到变更/);
    symlinkSync(path.join(outside, 'cap'), path.join(root, 'openspec/changes/live-one/specs/linked-cap'), 'junction');
    expect(readSpecsDir(path.join(root, 'openspec/changes/live-one/specs')).map((r) => r.capability)).toEqual(['cap', 'cap', 'cap']);
  });

  test('没有 tasks.md 时 findGroup 报错', () => {
    const root = repo();
    const change = readChange(root, 'old-one');
    expect(() => findGroup(change, '1')).toThrow(/没有 tasks.md/);
  });
});
