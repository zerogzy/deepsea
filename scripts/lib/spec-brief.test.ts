import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { SpecToolError } from './openspec-doc.ts';
import { buildBrief } from './spec-brief.ts';

function write(root: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

function repo(): string {
  const root = makeTempDir('specbrief');
  const ch = 'openspec/changes/demo';
  write(
    root,
    `${ch}/tasks.md`,
    [
      '# Tasks',
      '',
      '## 1. 甲组（cap-a「新需求」「改过的需求」；cap-b「现有需求」）',
      '',
      '- [ ] 1.1 按决策 2、决策 9 和 other-change 决策 1 做，读「什么时候跑什么」。',
      '',
      '## 2. 乙组',
      '',
      '- [ ] 2.1 没有引用。',
      '',
    ].join('\n'),
  );
  write(
    root,
    `${ch}/design.md`,
    '## Decisions\n\n### 1. 不该出现\n\n一\n\n### 2. 第二个决策\n\n决策二的正文\n\n## Risks\n',
  );
  write(
    root,
    `${ch}/specs/cap-a/spec.md`,
    '## ADDED Requirements\n\n### Requirement: 新需求\n\n新需求正文\n\n#### Scenario: 场景一\n- **THEN** 一\n\n' +
      '## MODIFIED Requirements\n\n### Requirement: 改过的需求\n\n改后的正文\n\n#### Scenario: 场景二\n- **THEN** 二\n',
  );
  write(
    root,
    'openspec/specs/cap-a/spec.md',
    '## Requirements\n\n### Requirement: 改过的需求\n\n改前的正文\n\n### Requirement: 不相干\n\n不该出现\n',
  );
  write(root, 'openspec/specs/cap-b/spec.md', '## Requirements\n\n### Requirement: 现有需求\n\n现有正文\n\n#### Scenario: 场景三\n- **THEN** 三\n');
  return root;
}

test('打印组的原文、引到的需求（含全部场景）、引到的决策和没对上的名字', () => {
  const out = buildBrief(repo(), 'demo', '1');
  expect(out).toContain('# openspec/changes/demo/tasks.md 第 1 组\n\n## 1. 甲组');
  expect(out).toContain('- [ ] 1.1 按决策 2');
  expect(out).not.toContain('## 2. 乙组');
  // 需求：变更规格优先，变更规格里没有的到现有规格找
  expect(out).toContain('# 引到的需求（3 条）');
  expect(out).toContain('## cap-a「新需求」（变更规格 ADDED）\n\n### Requirement: 新需求\n\n新需求正文\n\n#### Scenario: 场景一\n- **THEN** 一');
  expect(out).toContain('## cap-a「改过的需求」（变更规格 MODIFIED）');
  expect(out).toContain('改后的正文\n\n#### Scenario: 场景二');
  expect(out).not.toContain('改前的正文');
  expect(out).not.toContain('不相干');
  expect(out).toContain('## cap-b「现有需求」（现有规格）\n\n### Requirement: 现有需求\n\n现有正文\n\n#### Scenario: 场景三');
  // 决策
  expect(out).toContain('# 引到的决策（1 条）\n\n### 2. 第二个决策\n\n决策二的正文');
  expect(out).not.toContain('不该出现');
  // 没对上的名字在最后一段
  const tail = out.slice(out.indexOf('# 没有对上的名字'));
  expect(tail).toBe(
    '# 没有对上的名字\n\n- 「什么时候跑什么」\n- 决策 9（design.md 里没有 ### 9.）\n- other-change 决策 1（别的变更）\n',
  );
});

test('没有引用的组只有原文，没有"没有对上的名字"一段', () => {
  const out = buildBrief(repo(), 'demo', '2');
  expect(out).toContain('# 引到的需求（0 条）');
  expect(out).toContain('# 引到的决策（0 条）');
  expect(out).not.toContain('没有对上的名字');
});

test('变更或组不存在时报 SpecToolError', () => {
  const root = repo();
  expect(() => buildBrief(root, 'nope', '1')).toThrow(SpecToolError);
  expect(() => buildBrief(root, 'demo', '3')).toThrow(SpecToolError);
});
