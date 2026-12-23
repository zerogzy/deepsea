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
// "写了某个名字"指名字前后是分隔符（/ : , ; 、 括号等）或文字头尾，见 containsToken。
// 比较前去掉空白和引号，全角括号、冒号、逗号、分号换成半角，所以"带模型和 effort"和"带模型和effort"算同一个名字。
// 带 .skip、.todo 的测试名不算。不解析代码结构，只按先后顺序分段，仍可能误判为对上。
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
    .replace(/；/g, ';')
    .replace(/／/g, '/');
}

// describe/test/it 的名字。前面是 . 或标识符字符的不算（`RE.test('…')`）；带 .skip、.todo 的不算测试，名字丢掉。
const TITLE_RE =
  /(?<![.\w$])(?:describe|test|it|suite)((?:\.(?:only|skip|concurrent|sequential|todo|fails))*)(?:\.each\s*\((?:[^()]|\([^()]*\))*\))?\s*\(\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;
const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
// 行注释：// 前面不是冒号（跳过 https://）、不是引号或斜杠。字符串里 'a//b' 这种仍会被当成注释开头，
// 多出来的一段文字只会让误判为对上的情况略多一点。
const LINE_COMMENT_RE = /(?:^|[^:\\'"`/])\/\/(.*)$/;

/**
 * 一个测试文件里的测试名和注释，按在文件里出现的先后排好，已经过 normalizeName。
 * 连续的几行行注释合成一段；代码后面跟的行尾注释自成一段。
 */
export function extractTestTexts(source: string): string[] {
  const found: { pos: number; text: string }[] = [];
  const text = source.replace(/\r\n/g, '\n');
  for (const m of text.matchAll(TITLE_RE)) {
    if (/\.(?:skip|todo)\b/.test(m[1]!)) continue;
    found.push({ pos: m.index, text: m[3]! });
  }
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

// 名字前后必须是这些分隔符或文字的头尾，才算写了这个名字：场景"允许"不因为写了"本次对话总是允许"就算对上，
// "列出会话"不因为写了"列出会话的设置"就算对上。
const BEFORE = new Set(['/', ':', ',', ';', '、', '(', ')', '。', '[', ']']);
const AFTER = new Set(['/', ':', ',', ';', '、', '(', ')', '。', '.', '[', ']', '-']);

/**
 * text 里有没有以 needle 为一整段的地方：后面是分隔符或结尾；checkBefore 时前面也要是分隔符或开头。
 * 以能力名打头的（能力/需求/场景）不查前面：能力名是 kebab-case，前面常紧挨着"场景测试"之类的字。
 */
export function containsToken(text: string, needle: string, checkBefore = true): boolean {
  if (needle === '') return false;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    const before = i === 0 ? '' : text[i - 1]!;
    const end = i + needle.length;
    const after = end === text.length ? '' : text[end]!;
    if ((!checkBefore || before === '' || BEFORE.has(before)) && (after === '' || AFTER.has(after))) return true;
  }
  return false;
}

/**
 * texts 是一个测试文件的 extractTestTexts。b 条只看这条需求的那一段：从写了 能力/需求 的那处起，
 * 到下一处写了 能力/<别的需求> 的为止，免得一个文件里写了几条需求时把别的需求下的场景算进来；
 * 开头那处本身去掉 能力/需求 再找场景名，免得场景名是需求名的一部分时（"切换模型 / 切换模型"）自动算对上。
 */
export function scenarioCovered(ref: ScenarioRef, texts: readonly string[]): boolean {
  const c = normalizeName(ref.capability);
  const r = normalizeName(ref.requirement);
  const s = normalizeName(ref.scenario);
  const cr = `${c}/${r}`;
  if (texts.some((t) => containsToken(t, `${cr}/${s}`, false))) return true;
  let inRequirement = false;
  for (const t of texts) {
    let rest = t;
    if (t.includes(`${c}/`)) {
      // 不查后面：注释里常写成"能力 / 需求 里……的场景：场景"，需求名后面紧跟着字。
      inRequirement = t.includes(cr);
      rest = t.split(cr).join('/');
    }
    if (inRequirement && containsToken(rest, s)) return true;
  }
  return texts.some((t) => t.includes(c)) && texts.some((t) => containsToken(t, `${r}/${s}`));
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

/** group 为 true 表示带了组号：这时 0 个场景多半是组里没用「需求名」引用，提示一句，免得当成全对上。 */
export function formatCoverage(result: CoverageResult, group = false): string[] {
  const out = result.missing.map((m) => `没对上：${m.capability} / ${m.requirement} / ${m.scenario}`);
  if (group && result.scenarios.length === 0) {
    out.push('这一组没有用「需求名」引到变更规格里 ADDED、MODIFIED 的需求，没有可对照的场景');
  }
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
