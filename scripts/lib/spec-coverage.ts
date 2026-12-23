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
// "写了某个名字"指名字前后是原文的空白、分隔符（/ : , ; 、 括号等）或文字头尾，能力名前面不是能力名里的字符，
// 见 tokenPositions。比较前去掉引号，全角标点换成半角；名字里的空白不影响比较，
// 所以"带模型和 effort"和"带模型和effort"算同一个名字。
// 所以名字后面紧挨着汉字的写法（"能力 / 需求甲里的场景"）对不上，需求名、场景名后面要空格或标点。
// 带 .skip、.todo 的测试名不算。不解析代码结构，只按先后顺序分段，仍可能误判为对上。
// 这是自查工具，送审前的对照表仍要逐条写测试文件和测试名。
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { findGroup, lookupRequirement, readChange, extractNameRefs, type Requirement } from './openspec-doc.ts';

/** 到这几个目录下找 *.test.ts（和 scripts/lib/test-layers.ts 的 TEST_ROOTS 一致）。 */
export const COVERAGE_ROOTS = ['agent', 'client', 'manager', 'packages', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', '.dev', '.git', 'reference', 'dist', 'out']);

function normalizePunct(s: string): string {
  return s
    .replace(/["'`“”‘’「」『』]/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/：/g, ':')
    .replace(/，/g, ',')
    .replace(/；/g, ';')
    .replace(/！/g, '!')
    .replace(/？/g, '?')
    .replace(/／/g, '/');
}

/** 规格里的名字：去掉空白和引号，全角标点换半角。 */
export function normalizeName(s: string): string {
  return normalizePunct(s).replace(/\s/g, '');
}

/**
 * 一段测试名或注释：text 和 normalizeName 一样去掉了空白，gaps[i] 记下 text[i] 前面原来有没有空白。
 * 名字里的空白不影响比较（"带模型和 effort"和"带模型和effort"相同），但原文的空白仍算名字的分界
 * （"场景一 时报错"里的场景一算写了）。
 */
export interface TestText {
  text: string;
  gaps: readonly boolean[];
}

export function toTestText(s: string): TestText {
  let text = '';
  const gaps: boolean[] = [];
  let gap = false;
  for (const ch of normalizePunct(s)) {
    if (/\s/.test(ch)) {
      gap = true;
      continue;
    }
    gaps.push(gap);
    gap = false;
    text += ch;
    // 一个字符可能占两个 UTF-16 单元（如 emoji），gaps 按 text 的下标对齐。
    for (let k = 1; k < ch.length; k++) gaps.push(false);
  }
  gaps.push(gap);
  return { text, gaps };
}

// describe/test/it 的名字。前面是 . 或标识符字符的不算（`RE.test('…')`）；带 .skip、.todo 的不算测试，名字丢掉。
// test.skipIf(…)('名字')、describe.runIf(…)('名字') 认不出（仓库里还没有用到），名字整个丢掉，只会多报没对上。
const TITLE_RE =
  /(?<![.\w$])(?:describe|test|it|suite)((?:\.(?:only|skip|concurrent|sequential|todo|fails))*)(?:\.each\s*\((?:[^()]|\([^()]*\))*\))?\s*\(\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g;
const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
// 行注释：// 前面不是冒号（跳过 https://）、不是引号或斜杠。字符串里 'a//b' 这种仍会被当成注释开头，
// 多出来的一段文字只会让误判为对上的情况略多一点。
const LINE_COMMENT_RE = /(?:^|[^:\\'"`/])\/\/(.*)$/;

/**
 * 一个测试文件里的测试名和注释，按在文件里出现的先后排好，已经过 toTestText。
 * 连续的几行行注释合成一段（行与行之间算空白）；代码后面跟的行尾注释自成一段。
 */
export function extractTestTexts(source: string): TestText[] {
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
    if (run.length > 0) found.push({ pos: runPos, text: run.join(' ') });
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
    .map((f) => toTestText(f.text))
    .filter((t) => t.text !== '');
}

export interface ScenarioRef {
  capability: string;
  requirement: string;
  scenario: string;
}

// 名字前后必须是原文的空白、这些分隔符或文字的头尾，才算写了这个名字：场景"允许"不因为写了"本次对话总是允许"
// 就算对上，"列出会话"不因为写了"列出会话的设置"就算对上，需求"需求甲"不因为写了"需求甲甲"就算对上。
const BEFORE = new Set(['/', ':', ',', ';', '、', '(', ')', '。', '[', ']', '!', '?', '—', '|']);
const AFTER = new Set(['/', ':', ',', ';', '、', '(', ')', '。', '.', '[', ']', '-', '!', '?', '—', '|']);
// 以能力名打头的 needle，前面只要不是能力名里会有的字符就行：能力名前面常紧挨着"场景测试"之类的字，
// 但 my-cap 不能当作写了 cap。
const CAP_CHAR = /[a-z0-9-]/;

export type TokenStart = 'name' | 'capability';

/** t 里以 needle 为一整段的各个位置（见上面对分界的规定）。 */
export function tokenPositions(t: TestText, needle: string, start: TokenStart = 'name'): number[] {
  const out: number[] = [];
  if (needle === '') return out;
  const { text, gaps } = t;
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    const end = i + needle.length;
    const prev = text[i - 1];
    const beforeOk =
      prev === undefined || gaps[i] === true || (start === 'name' ? BEFORE.has(prev) : !CAP_CHAR.test(prev));
    const next = text[end];
    const afterOk = next === undefined || gaps[end] === true || AFTER.has(next);
    if (beforeOk && afterOk) out.push(i);
  }
  return out;
}

export function containsToken(t: TestText, needle: string, start: TokenStart = 'name'): boolean {
  return tokenPositions(t, needle, start).length > 0;
}

/** t 里写了 `能力/` 的各个位置（能力名前面不是能力名里的字符；斜杠后面是什么都行）。 */
function capabilitySlashPositions(t: TestText, c: string): number[] {
  const out: number[] = [];
  const needle = `${c}/`;
  for (let i = t.text.indexOf(needle); i !== -1; i = t.text.indexOf(needle, i + 1)) {
    const prev = t.text[i - 1];
    if (prev === undefined || t.gaps[i] === true || !CAP_CHAR.test(prev)) out.push(i);
  }
  return out;
}

/** t 里有没有单独写了能力名：前后都不是能力名里的字符（cap-x、my-cap 不算写了 cap）。 */
function capabilityAt(t: TestText, c: string): boolean {
  for (let i = t.text.indexOf(c); i !== -1; i = t.text.indexOf(c, i + 1)) {
    const prev = t.text[i - 1];
    const next = t.text[i + c.length];
    const end = i + c.length;
    const beforeOk = prev === undefined || t.gaps[i] === true || !CAP_CHAR.test(prev);
    const afterOk = next === undefined || t.gaps[end] === true || !CAP_CHAR.test(next);
    if (beforeOk && afterOk) return true;
  }
  return false;
}

/**
 * texts 是一个测试文件的 extractTestTexts。b 条只看这条需求的那一段：从写了 能力/需求 的那处起，
 * 到下一处写了 能力/<别的需求> 的为止，免得一个文件里写了几条需求时把别的需求下的场景算进来；
 * 开头那处本身不算 能力/需求 里面的字，免得场景名是需求名的一部分时（"切换模型 / 切换模型"）自动算对上。
 */
export function scenarioCovered(ref: ScenarioRef, texts: readonly TestText[]): boolean {
  const c = normalizeName(ref.capability);
  const r = normalizeName(ref.requirement);
  const s = normalizeName(ref.scenario);
  const cr = `${c}/${r}`;
  if (texts.some((t) => containsToken(t, `${cr}/${s}`, 'capability'))) return true;
  // 每个 能力/<某个名字> 开始新的一段，一处文字里写了几个也逐个切开；名字是不是这条需求，按分界判断。
  // 场景名要落在属于这条需求的段里，且不在 能力/需求 这几个字里面。一处文字结束时，段的状态延续到下一处。
  let inRequirement = false;
  for (const t of texts) {
    const marks = capabilitySlashPositions(t, c);
    const ours = new Set(tokenPositions(t, cr, 'capability'));
    const scenes = tokenPositions(t, s);
    // 当前段里场景名可以出现的起点：段首，开头写了 能力/需求 时跳过这几个字。
    let from = 0;
    for (let k = 0; k <= marks.length; k++) {
      const segEnd = k < marks.length ? marks[k]! : t.text.length;
      if (inRequirement && scenes.some((i) => i >= from && i < segEnd)) return true;
      if (k === marks.length) break;
      inRequirement = ours.has(segEnd);
      from = segEnd + cr.length;
    }
  }
  return texts.some((t) => capabilityAt(t, c)) && texts.some((t) => containsToken(t, `${r}/${s}`));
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

export function checkCoverage(reqs: Requirement[], files: ReadonlyMap<string, readonly TestText[]>): CoverageResult {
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
  const files = new Map<string, TestText[]>();
  for (const f of listTestFiles(repoRoot)) files.set(f, extractTestTexts(readFileSync(path.join(repoRoot, f), 'utf8')));
  return checkCoverage(reqs, files);
}
