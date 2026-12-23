// pnpm spec:coverage <变更名> [组号] [--strict]：变更规格里每个场景有没有对应的测试（fix/dev-scripts）。
//
// 约定（docs/review-and-testing.md「测试怎么写」）：测试名或注释里按「能力 / 需求 / 场景名」写明对应哪个场景。
// 实际写法有几种，都要能对上：
//   describe('能力 / 需求 / 场景', …)
//   describe('能力 / 需求', () => { test('场景：细节', …) })
//   // 场景测试：能力 里……的场景：需求 / 场景；需求 / 场景
// 所以按文件判定：同一个测试文件里（测试名和注释都算）满足下面任一条，就算对上了：
//   a. 有一处写了 能力/需求/场景；
//   b. 有一处写了 能力/需求，在它之后、下一处 能力/<别的需求> 之前，有一处写了 场景；
//   c. 有一处写了 能力，另有一处写了 需求/场景。
// 比较前去掉空白和引号，全角括号、冒号、逗号换成半角，所以"带模型和 effort"和"带模型和effort"算同一个名字。
// 不解析代码结构，只按先后顺序分段，仍可能误判为对上（比如场景名是别的测试名的一部分）。
// 这是自查工具，送审前的对照表仍要逐条写测试文件和测试名。
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { findGroup, lookupRequirement, readChange, extractNameRefs, type Requirement } from './openspec-doc.ts';

/** 到这几个目录下找 *.test.ts（和 scripts/lib/test-layers.ts 的 TEST_ROOTS 一致）。 */
export const COVERAGE_ROOTS = ['agent', 'client', 'manager', 'packages', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.dev', '.git', 'reference', 'dist', 'out']);

export function normalizeName(s: string): string {
  return s
    .replace(/[\s"'`“”‘’「」『』]/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/：/g, ':')
    .replace(/，/g, ',')
    .replace(/／/g, '/');
}

const TITLE_RE =
  /\b(?:describe|test|it|suite)(?:\.(?:only|skip|concurrent|sequential|todo|fails))*(?:\.each\s*\((?:[^()]|\([^()]*\))*\))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
// 行注释：// 前面不是冒号（跳过 https://）、不是引号里的路径分隔。
const LINE_COMMENT_RE = /(?:^|[^:\\'"`/])\/\/(.*)$/;

/**
 * 一个测试文件里的测试名和注释，按在文件里出现的先后排好，已经过 normalizeName。
 * 连续的几行行注释合成一段；代码后面跟的行尾注释自成一段。
 */
export function extractTestTexts(source: string): string[] {
  const found: { pos: number; text: string }[] = [];
  const text = source.replace(/\r\n/g, '\n');
  for (const m of text.matchAll(TITLE_RE)) found.push({ pos: m.index, text: m[2]! });
  for (const m of text.matchAll(BLOCK_COMMENT_RE)) {
    found.push({ pos: m.index, text: m[0].slice(2, -2).replace(/^\s*\*/gm, '') });
  }
  let run: string[] = [];
  let runPos = 0;
  const flush = (): void => {
    if (run.length > 0) found.push({ pos: runPos, text: run.join('') });
    run = [];
  };
  let offset = 0;
  for (const line of text.split('\n')) {
    const m = LINE_COMMENT_RE.exec(line);
    if (m === null) {
      flush();
    } else if (/^\s*\/\//.test(line)) {
      if (run.length === 0) runPos = offset;
      run.push(m[1]!);
    } else {
      flush();
      found.push({ pos: offset, text: m[1]! });
    }
    offset += line.length + 1;
  }
  flush();
  return found
    .sort((a, b) => a.pos - b.pos)
    .map((f) => normalizeName(f.text))
    .filter((t) => t !== '');
}

export interface ScenarioRef {
  capability: string;
  requirement: string;
  scenario: string;
}

/**
 * texts 是一个测试文件的 extractTestTexts。b 条只看这条需求的那一段：从写了 能力/需求 的那处起，
 * 到下一处写了 能力/<别的需求> 的为止，免得一个文件里写了几条需求时把别的需求下的场景算进来。
 */
export function scenarioCovered(ref: ScenarioRef, texts: readonly string[]): boolean {
  const c = normalizeName(ref.capability);
  const r = normalizeName(ref.requirement);
  const s = normalizeName(ref.scenario);
  const has = (needle: string): boolean => texts.some((t) => t.includes(needle));
  if (has(`${c}/${r}/${s}`)) return true;
  let inRequirement = false;
  for (const t of texts) {
    if (t.includes(`${c}/`)) inRequirement = t.includes(`${c}/${r}`);
    if (inRequirement && t.includes(s)) return true;
  }
  return has(c) && has(`${r}/${s}`);
}

/** 找出 roots 下的全部 *.test.ts（相对 repoRoot）。不跟随符号链接，不进入 node_modules 等目录。 */
export function listTestFiles(repoRoot: string, roots: readonly string[] = COVERAGE_ROOTS): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile() && e.name.endsWith('.test.ts')) {
        out.push(path.relative(repoRoot, full).split(path.sep).join('/'));
      }
    }
  };
  for (const r of roots) {
    const abs = path.join(repoRoot, r);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (st?.isDirectory()) walk(abs);
  }
  return out.sort();
}

export interface CoverageResult {
  scenarios: ScenarioRef[];
  missing: ScenarioRef[];
}

/** 要对照的需求：ADDED、MODIFIED 的；带组号时只取这一组用「」引到的。 */
export function requirementsToCheck(reqs: Requirement[], groupText: string | null): Requirement[] {
  const live = reqs.filter((r) => r.section === 'ADDED' || r.section === 'MODIFIED');
  if (groupText === null) return live;
  const picked: Requirement[] = [];
  for (const ref of extractNameRefs(groupText)) {
    for (const r of lookupRequirement(ref, live, [])) if (!picked.includes(r)) picked.push(r);
  }
  return picked;
}

export function checkCoverage(reqs: Requirement[], files: ReadonlyMap<string, readonly string[]>): CoverageResult {
  const scenarios = reqs.flatMap((r) =>
    r.scenarios.map((s) => ({ capability: r.capability, requirement: r.name, scenario: s })),
  );
  const fileTexts = [...files.values()];
  const missing = scenarios.filter((ref) => !fileTexts.some((texts) => scenarioCovered(ref, texts)));
  return { scenarios, missing };
}

export function formatCoverage(result: CoverageResult): string[] {
  const out = result.missing.map((m) => `没对上：${m.capability} / ${m.requirement} / ${m.scenario}`);
  const total = result.scenarios.length;
  out.push(`合计：${total} 个场景，对上 ${total - result.missing.length} 个，没对上 ${result.missing.length} 个`);
  return out;
}

export function runCoverage(repoRoot: string, changeName: string, group: string | null): CoverageResult {
  const change = readChange(repoRoot, changeName);
  const groupText = group === null ? null : findGroup(change, group).text;
  const reqs = requirementsToCheck(change.requirements, groupText);
  const files = new Map<string, string[]>();
  for (const f of listTestFiles(repoRoot)) files.set(f, extractTestTexts(readFileSync(path.join(repoRoot, f), 'utf8')));
  return checkCoverage(reqs, files);
}
