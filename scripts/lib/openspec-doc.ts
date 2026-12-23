// 读 OpenSpec 变更目录里的 tasks.md、design.md 和规格（fix/dev-scripts），供 spec:brief、spec:coverage 用。
//
// 只认本仓库在用的写法：
// - 规格：`## ADDED|MODIFIED|REMOVED|RENAMED Requirements`（变更规格）或 `## Requirements`（openspec/specs/ 下的现有规格），
//   其下 `### Requirement: <需求名>`，再下 `#### Scenario: <场景名>`；
// - tasks.md：每组一个 `## <组号>. <标题>`，到下一个 `## ` 为止；
// - design.md：每个决策一个 `### <编号>. <标题>`，到下一个 `### ` 或 `## ` 为止。
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export class SpecToolError extends Error {
  override name = 'SpecToolError';
}

/** 规格里一节的种类：变更规格的四种，或现有规格的 `## Requirements`。 */
export type SectionKind = 'ADDED' | 'MODIFIED' | 'REMOVED' | 'RENAMED' | 'CURRENT';

export interface Requirement {
  capability: string;
  name: string;
  section: SectionKind;
  scenarios: string[];
  /** 从 `### Requirement:` 这一行到下一个同级或更高级标题之前的原文，含全部场景。 */
  text: string;
}

function lines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').split('\n');
}

const SECTION_RE = /^##\s+(?:(ADDED|MODIFIED|REMOVED|RENAMED)\s+)?Requirements\s*$/;

/** 解析一份 spec.md。不认识的 `## ` 标题（如 `## Purpose`）之后的需求不算。 */
export function parseSpec(capability: string, text: string): Requirement[] {
  const out: Requirement[] = [];
  let section: SectionKind | null = null;
  let cur: (Requirement & { buf: string[] }) | null = null;
  const flush = (): void => {
    if (cur === null) return;
    const { buf, ...req } = cur;
    req.text = buf.join('\n').trimEnd();
    out.push(req);
    cur = null;
  };
  for (const line of lines(text)) {
    if (/^##\s/.test(line)) {
      flush();
      const m = SECTION_RE.exec(line);
      section = m === null ? null : ((m[1] as SectionKind | undefined) ?? 'CURRENT');
      continue;
    }
    const req = /^###\s+Requirement:\s*(.+?)\s*$/.exec(line);
    if (req !== null) {
      flush();
      if (section !== null) cur = { capability, name: req[1]!, section, scenarios: [], text: '', buf: [line] };
      continue;
    }
    if (/^###\s/.test(line)) {
      flush();
      continue;
    }
    if (cur === null) continue;
    cur.buf.push(line);
    const sc = /^####\s+Scenario:\s*(.+?)\s*$/.exec(line);
    if (sc !== null) cur.scenarios.push(sc[1]!);
  }
  flush();
  return out;
}

/** 读 `<specsDir>/<能力>/spec.md` 的全部需求；目录不存在时返回空。 */
export function readSpecsDir(specsDir: string): Requirement[] {
  if (!existsSync(specsDir)) return [];
  const out: Requirement[] = [];
  for (const entry of readdirSync(specsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const file = path.join(specsDir, entry.name, 'spec.md');
    if (!existsSync(file)) continue;
    out.push(...parseSpec(entry.name, readFileSync(file, 'utf8')));
  }
  return out;
}

const CHANGE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * 找变更目录：先找 `openspec/changes/<名>`，再找已归档的 `openspec/changes/archive/<日期>-<名>`。
 * 名字只许小写字母、数字和连字符，免得拼出仓库外的路径。
 */
export function findChangeDir(repoRoot: string, name: string): string {
  if (!CHANGE_NAME_RE.test(name) || name === 'archive') throw new SpecToolError(`变更名不合法：${name}`);
  const changes = path.join(repoRoot, 'openspec', 'changes');
  const active = path.join(changes, name);
  if (existsSync(active) && lstatSync(active).isDirectory()) return active;
  const archive = path.join(changes, 'archive');
  if (existsSync(archive)) {
    const hits = readdirSync(archive, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}-/.test(e.name) && e.name.slice(11) === name)
      .map((e) => e.name)
      .sort();
    if (hits.length > 0) return path.join(archive, hits[hits.length - 1]!);
  }
  throw new SpecToolError(`找不到变更：${name}（openspec/changes/ 和 archive/ 下都没有）`);
}

export interface TaskGroup {
  number: string;
  title: string;
  /** 从 `## N.` 这一行到下一个 `## ` 之前的原文。 */
  text: string;
}

export function parseTaskGroups(text: string): TaskGroup[] {
  const out: TaskGroup[] = [];
  let cur: { number: string; title: string; buf: string[] } | null = null;
  const flush = (): void => {
    if (cur !== null) out.push({ number: cur.number, title: cur.title, text: cur.buf.join('\n').trimEnd() });
    cur = null;
  };
  for (const line of lines(text)) {
    if (/^##\s/.test(line)) {
      flush();
      const m = /^##\s+(\d+)\.\s*(.*)$/.exec(line);
      if (m !== null) cur = { number: m[1]!, title: m[2]!.trim(), buf: [line] };
      continue;
    }
    cur?.buf.push(line);
  }
  flush();
  return out;
}

/** design.md 里 `### N. …` 的各节，按编号。 */
export function parseDecisions(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let cur: { number: string; buf: string[] } | null = null;
  const flush = (): void => {
    if (cur !== null && !out.has(cur.number)) out.set(cur.number, cur.buf.join('\n').trimEnd());
    cur = null;
  };
  for (const line of lines(text)) {
    if (/^#{1,3}\s/.test(line)) {
      flush();
      // `### 6. 标题`，也认 p1b-followups 那种 `### 决策 1：标题`。
      const m = /^###\s+(?:(\d+)\.\s|决策\s*(\d+)\s*[：:.．、\s])/.exec(line);
      if (m !== null) cur = { number: (m[1] ?? m[2])!, buf: [line] };
      continue;
    }
    cur?.buf.push(line);
  }
  flush();
  return out;
}

export interface NameRef {
  /** 「」前面紧挨着的能力名（如 `agent-session「开会话」「分叉对话」` 里的 agent-session），没有时为 null。 */
  capability: string | null;
  name: string;
}

/** 组里用「」引到的名字，按出现顺序去重。连写的几个「」共用前面的能力名。 */
export function extractNameRefs(text: string): NameRef[] {
  const out: NameRef[] = [];
  const seen = new Set<string>();
  const chain = /([a-z][a-z0-9]*(?:-[a-z0-9]+)*)?((?:「[^」\n]+」)+)/g;
  for (const m of text.matchAll(chain)) {
    const capability = m[1] ?? null;
    for (const item of m[2]!.matchAll(/「([^」\n]+)」/g)) {
      const name = item[1]!.trim();
      const key = `${capability ?? ''}\u0000${name}`;
      if (name === '' || seen.has(key)) continue;
      seen.add(key);
      out.push({ capability, name });
    }
  }
  return out;
}

export interface DecisionRef {
  number: string;
  /** 写成 `<别的变更名> 决策 N` 时是那个变更名；指本变更的为 null。 */
  otherChange: string | null;
}

/**
 * 组里写到的"决策 N"，按出现顺序去重。`决策 6、7`、`决策 1、2 和 3` 连写的几个号都算，逗号隔开的不算。
 * `p1c-desktop-client 决策 14` 这种指别的变更的单独标出。
 */
export function extractDecisionRefs(text: string, changeName: string): DecisionRef[] {
  const out: DecisionRef[] = [];
  const seen = new Set<string>();
  // 逗号不算连写：「决策 2，3 个场景都要测」里的 3 不是决策号。「决策 2 和 3 个场景」仍会多取 3：
  // design.md 里有 ### 3. 时会多带出这一段决策，没有时列进"没有对上的名字"。
  for (const m of text.matchAll(/(?:([a-z0-9]+(?:-[a-z0-9]+)+)\s*)?决策\s*(\d+(?:\s*[、和及与]\s*\d+)*)/g)) {
    const prefix = m[1];
    const otherChange = prefix !== undefined && prefix !== changeName ? prefix : null;
    for (const n of m[2]!.match(/\d+/g)!) {
      const key = `${otherChange ?? ''}\u0000${n}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ number: n, otherChange });
    }
  }
  return out;
}

/**
 * 按名字找需求：先在变更规格里找，找不到再到现有规格里找。
 * 「」前面写了能力名、且那个能力里有这条需求时只取那个能力的。
 */
export function lookupRequirement(ref: NameRef, changeReqs: Requirement[], currentReqs: Requirement[]): Requirement[] {
  for (const pool of [changeReqs, currentReqs]) {
    const hits = pool.filter((r) => r.name === ref.name);
    if (hits.length === 0) continue;
    const sameCap = ref.capability === null ? [] : hits.filter((r) => r.capability === ref.capability);
    return sameCap.length > 0 ? sameCap : hits;
  }
  return [];
}

export interface ChangeDocs {
  name: string;
  dir: string;
  tasks: string | null;
  design: string | null;
  requirements: Requirement[];
}

export function readChange(repoRoot: string, name: string): ChangeDocs {
  const dir = findChangeDir(repoRoot, name);
  const read = (f: string): string | null => {
    const p = path.join(dir, f);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  };
  return { name, dir, tasks: read('tasks.md'), design: read('design.md'), requirements: readSpecsDir(path.join(dir, 'specs')) };
}

export function findGroup(change: ChangeDocs, group: string): TaskGroup {
  if (!/^\d+$/.test(group)) throw new SpecToolError(`组号要是数字：${group}`);
  if (change.tasks === null) throw new SpecToolError(`变更 ${change.name} 没有 tasks.md`);
  const hit = parseTaskGroups(change.tasks).find((g) => Number(g.number) === Number(group));
  if (hit === undefined) throw new SpecToolError(`tasks.md 里没有第 ${group} 组`);
  return hit;
}
