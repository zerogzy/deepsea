// pnpm spec:brief <变更名> <组号>：打印做这一组要看的东西（fix/dev-scripts）。
//   1. tasks.md 里这一组的原文；
//   2. 组里用「」引到的需求：正文和全部场景，先找变更的 specs/，再找 openspec/specs/；
//   3. 组里写到的"决策 N"：design.md 里 `### N. …` 那一节；
//   4. 「」里不是需求名的、找不到的决策，列在最后一段"没有对上的名字"，不算错。
import path from 'node:path';
import {
  extractDecisionRefs,
  extractNameRefs,
  findGroup,
  lookupRequirement,
  parseDecisions,
  readChange,
  readSpecsDir,
  type Requirement,
} from './openspec-doc.ts';

const SECTION_LABEL: Record<Requirement['section'], string> = {
  ADDED: '变更规格 ADDED',
  MODIFIED: '变更规格 MODIFIED',
  REMOVED: '变更规格 REMOVED',
  RENAMED: '变更规格 RENAMED',
  CURRENT: '现有规格',
};

export function buildBrief(repoRoot: string, changeName: string, groupNumber: string): string {
  const change = readChange(repoRoot, changeName);
  const group = findGroup(change, groupNumber);
  const current = readSpecsDir(path.join(repoRoot, 'openspec', 'specs'));
  const decisions = change.design === null ? new Map<string, string>() : parseDecisions(change.design);

  const reqBlocks: string[] = [];
  const shown = new Set<Requirement>();
  const unmatched: string[] = [];
  for (const ref of extractNameRefs(group.text)) {
    const hits = lookupRequirement(ref, change.requirements, current);
    if (hits.length === 0) {
      unmatched.push(`「${ref.name}」`);
      continue;
    }
    for (const r of hits) {
      if (shown.has(r)) continue;
      shown.add(r);
      reqBlocks.push(`## ${r.capability}「${r.name}」（${SECTION_LABEL[r.section]}）\n\n${r.text}`);
    }
  }

  const decisionBlocks: string[] = [];
  for (const ref of extractDecisionRefs(group.text, change.name)) {
    if (ref.otherChange !== null) {
      unmatched.push(`${ref.otherChange} 决策 ${ref.number}（别的变更）`);
      continue;
    }
    const sec = decisions.get(ref.number);
    if (sec === undefined) unmatched.push(`决策 ${ref.number}（design.md 里没有 ### ${ref.number}.）`);
    else decisionBlocks.push(sec);
  }

  const rel = path.relative(repoRoot, change.dir).split(path.sep).join('/');
  const parts = [`# ${rel}/tasks.md 第 ${group.number} 组\n\n${group.text}`];
  parts.push(`# 引到的需求（${reqBlocks.length} 条）`, ...reqBlocks);
  parts.push(`# 引到的决策（${decisionBlocks.length} 条）`, ...decisionBlocks);
  if (unmatched.length > 0) parts.push(`# 没有对上的名字\n\n${unmatched.map((u) => `- ${u}`).join('\n')}`);
  return `${parts.join('\n\n')}\n`;
}
