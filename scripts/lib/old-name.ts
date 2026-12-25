// 旧名字的扫描、替换和核对（rename-to-deepsea design.md 决策 1、2、4）。
//
// - scan：列出受版本管理的文件里例外之外的旧名字（不分大小写），每处给文件、行号和写法；
// - apply：按三条规则（全大写、首字母大写、全小写，区分大小写，按子串）替换，跳过例外；
// - verify：只读，核对一段 diff 里"旧内容按规则替换后是否等于新内容"，列出对不上的行和被改名的文件。
//
// 要求：
// - 替换用 indexOf 加 slice 拼接，不用 String.replace（替换串里的 $& 等会被解释）；
// - 只处理 git ls-files 列出的文件；含 NUL 字节或不是合法 UTF-8 的文件当二进制，不改内容；
// - 按字节读写，换行符和文件末尾有没有换行都原样保留。
//
// 本文件自己不写旧名字的字面量（守卫会扫到它），用 OLD 拼出来。
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 旧名字的全小写写法。拼出来而不是直接写，免得本文件被守卫报出。 */
export const OLD = ['m', 'o', 'o', 'r'].join('');
const OLD_LEN = OLD.length;

/** 三条替换规则（决策 1）：区分大小写，按子串替换。 */
export const RENAME_RULES: ReadonlyArray<{ from: string; to: string }> = [
  { from: OLD.toUpperCase(), to: 'DEEPSEA' },
  { from: OLD[0]!.toUpperCase() + OLD.slice(1), to: 'DeepSea' },
  { from: OLD, to: 'deepsea' },
];

export class OldNameError extends Error {
  override name = 'OldNameError';
}

// ---------------------------------------------------------------------------
// 例外

export type ExceptionRule =
  /** 整个目录放行（prefix 以 / 结尾）。 */
  | { kind: 'dir'; prefix: string; reason: string }
  /** 真实 claude 的录制目录：整个目录放行，里面的数据文件同时是"录制里出现过的写法"的来源。 */
  | { kind: 'recordings'; prefix: string; reason: string }
  /** 整个文件放行。 */
  | { kind: 'file'; path: string; reason: string }
  /** 这个写法在任何文件里都放行（从旧名字出现的位置起正好是它，前后不接字母、数字、_、-）。 */
  | { kind: 'anywhere'; text: string; reason: string }
  /** 这些文件里只放行这几个写法（按写法整个比较，见 narrowToken）。 */
  | { kind: 'tokens'; paths: string[]; tokens: string[]; reason: string }
  /** 这个文件里只放行落在这句话里的旧名字。 */
  | { kind: 'phrase'; path: string; phrase: string; reason: string }
  /**
   * 回放录制的测试：每个文件列出放行的短语（录制里的原文，如假邮箱、假组织名、命令输出）。
   * 旧名字要正好落在其中一个短语里，短语前后不接字母、数字、_、-，并且扫描时这个短语确实出现在录制数据里。
   */
  | { kind: 'recorded'; files: Readonly<Record<string, readonly string[]>>; reason: string };

export interface ExceptionContext {
  rules: readonly ExceptionRule[];
  /** 录制数据文件的全文（只在有 recorded 规则时需要）。 */
  recordingTexts: readonly string[];
}

/** 录制目录里不算录制数据的文件名：说明文档是手写的，不当作"录制里出现过"的来源。 */
const NOT_RECORDING_DATA = /(^|\/)README\.md$/;

function underPrefix(file: string, prefix: string): boolean {
  return file.startsWith(prefix);
}

/** 整个文件都放行时返回那条规则（这种文件 scan 不看、apply 不改）。 */
export function wholeFileRule(file: string, rules: readonly ExceptionRule[]): ExceptionRule | null {
  for (const r of rules) {
    if ((r.kind === 'dir' || r.kind === 'recordings') && underPrefix(file, r.prefix)) return r;
    if (r.kind === 'file' && r.path === file) return r;
  }
  return null;
}

/** 这个文件是录制数据（recordings 规则下、不是说明文档）。 */
export function isRecordingData(file: string, rules: readonly ExceptionRule[]): boolean {
  return rules.some((r) => r.kind === 'recordings' && underPrefix(file, r.prefix)) && !NOT_RECORDING_DATA.test(file);
}

// ---------------------------------------------------------------------------
// 找出旧名字、取写法

const NARROW = /[A-Za-z0-9_-]/;

function expand(text: string, start: number, end: number, cls: RegExp): [number, number] {
  let s = start;
  let e = end;
  while (s > 0 && cls.test(text[s - 1]!)) s--;
  while (e < text.length && cls.test(text[e]!)) e++;
  return [s, e];
}

/** 旧名字所在的"写法"：向两边扩到字母、数字、_、- 为止。例如 `~/OLD-e2e` 里取 `OLD-e2e`。 */
export function narrowToken(text: string, index: number): string {
  const [s, e] = expand(text, index, index + OLD_LEN, NARROW);
  return text.slice(s, e);
}

/**
 * text 里从 start 起是不是一个完整的 phrase：正好是它，并且不是更长的词的一部分——
 * phrase 首字符是字母、数字、_、- 时前面不再接这类字符，末字符是时后面不再接（`plugin:x:` 以冒号结尾，后面接什么都行）。
 */
function phraseAt(text: string, start: number, phrase: string): boolean {
  if (start < 0 || !text.startsWith(phrase, start)) return false;
  const before = start === 0 ? '' : text[start - 1]!;
  const after = text[start + phrase.length] ?? '';
  const openStart = !NARROW.test(phrase[0]!) || before === '' || !NARROW.test(before);
  const openEnd = !NARROW.test(phrase[phrase.length - 1]!) || after === '' || !NARROW.test(after);
  return openStart && openEnd;
}

/** 录制文本里有没有作为完整短语出现的 phrase（只是更长的词的一部分不算）。 */
function containsPhrase(haystack: string, phrase: string): boolean {
  let i = haystack.indexOf(phrase);
  while (i !== -1) {
    if (phraseAt(haystack, i, phrase)) return true;
    i = haystack.indexOf(phrase, i + 1);
  }
  return false;
}

/** text 里 index 处的旧名字是否落在一个完整的 phrase 里（phrase 里有几处旧名字就逐个对齐试）。 */
function inWholePhrase(text: string, index: number, phrase: string): boolean {
  const lowerPhrase = phrase.toLowerCase();
  let r = lowerPhrase.indexOf(OLD);
  while (r !== -1) {
    if (phraseAt(text, index - r, phrase)) return true;
    r = lowerPhrase.indexOf(OLD, r + OLD_LEN);
  }
  return false;
}

/** 文本里旧名字（不分大小写）每一处的起点。 */
export function findMatches(text: string): number[] {
  const lower = text.toLowerCase();
  const out: number[] = [];
  let i = lower.indexOf(OLD);
  while (i !== -1) {
    out.push(i);
    i = lower.indexOf(OLD, i + OLD_LEN);
  }
  return out;
}

function phraseCovers(text: string, index: number, phrase: string): boolean {
  const lowerPhrase = phrase.toLowerCase();
  const rel = lowerPhrase.indexOf(OLD);
  if (rel === -1) return false;
  // 这一处旧名字可能是句子里任何一处旧名字，逐个对齐试。
  let r = rel;
  while (r !== -1) {
    const start = index - r;
    if (start >= 0 && text.startsWith(phrase, start)) return true;
    r = lowerPhrase.indexOf(OLD, r + OLD_LEN);
  }
  return false;
}

/** text 里 index 处的旧名字是否被例外放行（不含整个文件放行的情形，那种由调用方先判断）。 */
export function isAllowed(file: string, text: string, index: number, ctx: ExceptionContext): boolean {
  for (const r of ctx.rules) {
    switch (r.kind) {
      case 'anywhere': {
        if (text.startsWith(r.text, index)) {
          const prev = index === 0 ? undefined : text[index - 1];
          const next = text[index + r.text.length];
          if ((prev === undefined || !NARROW.test(prev)) && (next === undefined || !NARROW.test(next))) return true;
        }
        break;
      }
      case 'tokens':
        if (r.paths.includes(file) && r.tokens.includes(narrowToken(text, index))) return true;
        break;
      case 'phrase':
        if (r.path === file && phraseCovers(text, index, r.phrase)) return true;
        break;
      case 'recorded': {
        const phrases = Object.hasOwn(r.files, file) ? r.files[file]! : [];
        for (const p of phrases) {
          if (inWholePhrase(text, index, p) && ctx.recordingTexts.some((t) => containsPhrase(t, p))) return true;
        }
        break;
      }
      default:
        break;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 替换

function ruleFor(s: string): string | null {
  for (const r of RENAME_RULES) if (s === r.from) return r.to;
  return null;
}

/** 按三条规则替换整段文本，不看例外（文件名、单元测试用）。大小写混杂的写法不换。 */
export function renameText(text: string): string {
  return renameWhere(text, () => false);
}

function renameWhere(text: string, allowed: (index: number) => boolean): string {
  const matches = findMatches(text);
  if (matches.length === 0) return text;
  let out = '';
  let last = 0;
  for (const i of matches) {
    const original = text.slice(i, i + OLD_LEN);
    const to = allowed(i) ? null : ruleFor(original);
    if (to === null) continue;
    out += text.slice(last, i) + to;
    last = i + OLD_LEN;
  }
  return out + text.slice(last);
}

/** 按例外替换一个文件的文本：整个文件放行的原样返回。 */
export function applyToText(file: string, text: string, ctx: ExceptionContext): string {
  if (wholeFileRule(file, ctx.rules) !== null) return text;
  return renameWhere(text, (i) => isAllowed(file, text, i, ctx));
}

/** 字节内容是不是文本：不含 NUL，并且是合法 UTF-8（解码再编码字节不变）。 */
export function decodeText(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? text : null;
}

/** 按例外替换一个文件的字节内容；二进制原样返回 null，没有变化也返回 null。 */
export function applyToBuffer(file: string, buf: Buffer, ctx: ExceptionContext): Buffer | null {
  const text = decodeText(buf);
  if (text === null) return null;
  const next = applyToText(file, text, ctx);
  return next === text ? null : Buffer.from(next, 'utf8');
}

// ---------------------------------------------------------------------------
// 扫描

export interface Finding {
  file: string;
  /** 行号，从 1 起；0 表示是文件名里的旧名字。 */
  line: number;
  /** 这一处的写法（narrowToken）。 */
  token: string;
}

/** 扫一个文件的文本（整个文件放行的返回空）。 */
export function scanText(file: string, text: string, ctx: ExceptionContext): Finding[] {
  if (wholeFileRule(file, ctx.rules) !== null) return [];
  const out: Finding[] = [];
  const matches = findMatches(text);
  if (matches.length === 0) return out;
  let line = 1;
  let pos = 0;
  for (const i of matches) {
    while (true) {
      const nl = text.indexOf('\n', pos);
      if (nl === -1 || nl >= i) break;
      line++;
      pos = nl + 1;
    }
    if (!isAllowed(file, text, i, ctx)) out.push({ file, line, token: narrowToken(text, i) });
  }
  return out;
}

/** 扫文件名（整个文件放行的、名字里的写法被 anywhere 放行的不报）。 */
export function scanPath(file: string, ctx: ExceptionContext): Finding[] {
  if (wholeFileRule(file, ctx.rules) !== null) return [];
  const out: Finding[] = [];
  for (const i of findMatches(file)) {
    const allowed = ctx.rules.some((r) => {
      if (r.kind !== 'anywhere' || !file.startsWith(r.text, i)) return false;
      const prev = i === 0 ? undefined : file[i - 1];
      const next = file[i + r.text.length];
      return (prev === undefined || !NARROW.test(prev)) && (next === undefined || !NARROW.test(next));
    });
    if (!allowed) out.push({ file, line: 0, token: narrowToken(file, i) });
  }
  return out;
}

/** 受版本管理的文件（仓库相对路径，/ 分隔），按 git 的顺序。 */
export function listTrackedFiles(root: string): string[] {
  const out = git(root, ['ls-files', '-z']);
  return out
    .toString('utf8')
    .split('\0')
    .filter((f) => f !== '');
}

function readRegular(root: string, file: string): Buffer | null {
  const full = path.join(root, file);
  let st;
  try {
    st = lstatSync(full);
  } catch {
    return null; // 工作区里删掉了
  }
  if (!st.isFile()) return null; // 符号链接、目录（子模块）不看
  return readFileSync(full);
}

/** 按例外表和仓库里的录制数据建上下文。 */
export function loadContext(root: string, files: readonly string[], rules: readonly ExceptionRule[]): ExceptionContext {
  const needRecordings = rules.some((r) => r.kind === 'recorded' && Object.keys(r.files).length > 0);
  const recordingTexts: string[] = [];
  if (needRecordings) {
    for (const f of files) {
      if (!isRecordingData(f, rules)) continue;
      const buf = readRegular(root, f);
      const text = buf === null ? null : decodeText(buf);
      if (text !== null) recordingTexts.push(text);
    }
  }
  return { rules, recordingTexts };
}

export interface ScanResult {
  findings: Finding[];
  /** 扫过的文本文件数。 */
  scannedFiles: number;
  /** 当二进制跳过了内容的文件。 */
  binaryFiles: string[];
}

/** 扫给定的文件（仓库相对路径）。场景测试在临时目录里直接调它。 */
export function scanFiles(root: string, files: readonly string[], rules: readonly ExceptionRule[]): ScanResult {
  const ctx = loadContext(root, files, rules);
  const findings: Finding[] = [];
  const binaryFiles: string[] = [];
  let scannedFiles = 0;
  for (const f of files) {
    findings.push(...scanPath(f, ctx));
    if (wholeFileRule(f, rules) !== null) continue;
    const buf = readRegular(root, f);
    if (buf === null) continue;
    const text = decodeText(buf);
    if (text === null) {
      binaryFiles.push(f);
      continue;
    }
    scannedFiles++;
    findings.push(...scanText(f, text, ctx));
  }
  return { findings, scannedFiles, binaryFiles };
}

/** 扫仓库里受版本管理的全部文件。 */
export function scanRepo(root: string, rules: readonly ExceptionRule[]): ScanResult {
  return scanFiles(root, listTrackedFiles(root), rules);
}

/** 按写法汇总：[写法, 处数]，处数多的在前。 */
export function summarize(findings: readonly Finding[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const f of findings) counts.set(f.token, (counts.get(f.token) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** 有发现的行数（同一行几处算一行，文件名不算）。 */
export function countLines(findings: readonly Finding[]): number {
  return new Set(findings.filter((f) => f.line > 0).map((f) => `${f.file}:${f.line}`)).size;
}

// ---------------------------------------------------------------------------
// apply

export interface ApplyResult {
  /** [文件, 替换的处数]。 */
  changed: Array<[string, number]>;
  total: number;
}

/** 选出要处理的文件：paths 为空时是全部；否则是正好等于某个路径或在某个目录下的。 */
export function selectFiles(files: readonly string[], paths: readonly string[]): string[] {
  if (paths.length === 0) return [...files];
  const norm = paths.map((p) => p.replaceAll('\\', '/').replace(/\/+$/, ''));
  return files.filter((f) => norm.some((p) => p === '.' || p === '' || f === p || f.startsWith(`${p}/`)));
}

/** 对仓库里选中的受管文件做替换并写回。paths 是仓库相对路径。 */
export function applyRepo(root: string, paths: readonly string[], rules: readonly ExceptionRule[]): ApplyResult {
  const files = listTrackedFiles(root);
  const ctx = loadContext(root, files, rules);
  const changed: Array<[string, number]> = [];
  let total = 0;
  for (const f of selectFiles(files, paths)) {
    const buf = readRegular(root, f);
    if (buf === null) continue;
    const before = decodeText(buf);
    const next = applyToBuffer(f, buf, ctx);
    if (next === null || before === null) continue;
    const n = findMatches(before).length - findMatches(next.toString('utf8')).length;
    writeFileSync(path.join(root, f), next);
    changed.push([f, n]);
    total += n;
  }
  return { changed, total };
}

// ---------------------------------------------------------------------------
// verify

export interface LineMismatch {
  /** 新文件里的行号（从 1 起）；少了的行给它本该在的位置。 */
  line: number;
  /** 按规则替换旧内容后应有的行（undefined 表示新文件多出来的行）。 */
  expected?: string;
  /** 新文件里实际的行（undefined 表示新文件少了这一行）。 */
  actual?: string;
}

/** 两组行的差异：去掉公共的头尾，中间按最长公共子序列对齐；太大时整段报出。 */
export function diffLines(expected: readonly string[], actual: readonly string[]): LineMismatch[] {
  let head = 0;
  while (head < expected.length && head < actual.length && expected[head] === actual[head]) head++;
  let tail = 0;
  while (
    tail < expected.length - head &&
    tail < actual.length - head &&
    expected[expected.length - 1 - tail] === actual[actual.length - 1 - tail]
  )
    tail++;
  const a = expected.slice(head, expected.length - tail);
  const b = actual.slice(head, actual.length - tail);
  const out: LineMismatch[] = [];
  if (a.length === 0 && b.length === 0) return out;
  if (a.length * b.length > 4_000_000) {
    for (let k = 0; k < Math.max(a.length, b.length); k++) {
      out.push({ line: head + k + 1, expected: a[k], actual: b[k] });
    }
    return out;
  }
  // lcs[i][j]：a[i..] 和 b[j..] 的最长公共子序列长度。
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (i < a.length && (j === b.length || lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) {
      out.push({ line: head + j + 1, expected: a[i] });
      i++;
    } else {
      out.push({ line: head + j + 1, actual: b[j] });
      j++;
    }
  }
  return out;
}

export type FileChange =
  | { status: 'M'; path: string }
  | { status: 'A'; path: string }
  | { status: 'D'; path: string }
  | { status: 'R'; oldPath: string; path: string };

export type VerifyItem =
  | { kind: 'renamed'; oldPath: string; path: string; mechanical: boolean }
  | { kind: 'added'; path: string }
  | { kind: 'deleted'; path: string }
  | { kind: 'binary'; path: string }
  | { kind: 'lines'; path: string; mismatches: LineMismatch[] };

/** 核对一个文件：旧内容按规则（带例外）替换后是否等于新内容。 */
export function verifyContent(file: string, oldBuf: Buffer, newBuf: Buffer, ctx: ExceptionContext): VerifyItem | null {
  const oldText = decodeText(oldBuf);
  const decoded = decodeText(newBuf);
  if (oldText === null || decoded === null) return oldBuf.equals(newBuf) ? null : { kind: 'binary', path: file };
  // .gitattributes 里 eol=crlf 的文件（*.ps1 等）仓库里存 LF、工作区检出成 CRLF：提交里没有 \r 时，工作区的 CRLF 按 LF 比
  const newText = !oldText.includes('\r') && decoded.includes('\r\n') ? decoded.replaceAll('\r\n', '\n') : decoded;
  const expected = applyToText(file, oldText, ctx);
  if (expected === newText) return null;
  return { kind: 'lines', path: file, mismatches: diffLines(expected.split('\n'), newText.split('\n')) };
}

/** 解析 `git diff --name-status -z -M` 的输出。 */
export function parseNameStatus(out: string): FileChange[] {
  const parts = out.split('\0');
  const changes: FileChange[] = [];
  let k = 0;
  while (k < parts.length) {
    const st = parts[k++]!;
    if (st === '') continue;
    const code = st[0];
    if (code === 'R' || code === 'C') {
      const oldPath = parts[k++];
      const newPath = parts[k++];
      if (oldPath === undefined || newPath === undefined || oldPath === '' || newPath === '') throw new OldNameError(`git diff 的输出不完整：${st}`);
      changes.push(code === 'R' ? { status: 'R', oldPath, path: newPath } : { status: 'A', path: newPath });
    } else if (code === 'M' || code === 'A' || code === 'D' || code === 'T') {
      const p = parts[k++];
      if (p === undefined || p === '') throw new OldNameError(`git diff 的输出不完整：${st}`);
      changes.push(code === 'T' ? { status: 'M', path: p } : { status: code, path: p });
    } else {
      throw new OldNameError(`不认识的 git diff 状态：${st}`);
    }
  }
  return changes;
}

export interface VerifyDeps {
  /** 某个版本里文件的字节内容；end 为 null 时读工作区。 */
  read: (rev: string | null, file: string) => Buffer;
}

/** 逐个核对变化（纯函数，git 部分由 deps 提供）。 */
export function verifyChanges(
  changes: readonly FileChange[],
  base: string,
  end: string | null,
  ctx: ExceptionContext,
  deps: VerifyDeps,
): VerifyItem[] {
  const items: VerifyItem[] = [];
  for (const c of changes) {
    if (c.status === 'A') items.push({ kind: 'added', path: c.path });
    else if (c.status === 'D') items.push({ kind: 'deleted', path: c.path });
    else {
      const oldPath = c.status === 'R' ? c.oldPath : c.path;
      if (c.status === 'R') items.push({ kind: 'renamed', oldPath, path: c.path, mechanical: renameText(oldPath) === c.path });
      const item = verifyContent(c.path, deps.read(base, oldPath), deps.read(end, c.path), ctx);
      if (item !== null) items.push(item);
    }
  }
  return items;
}

/** 有手工改动（不是纯机械替换）时为 true：机械的改名只报出来，不算手工改动。 */
export function hasManualChanges(items: readonly VerifyItem[]): boolean {
  return items.some((it) => it.kind !== 'renamed' || !it.mechanical);
}

/** 解析 `<起点>[..<终点>]`。写法不对时抛 OldNameError。 */
export function parseRange(range: string): { base: string; end: string | null } {
  if (range.includes('...')) throw new OldNameError(`范围不支持 ...：${range}`);
  const parts = range.split('..');
  if (parts.length > 2 || parts.some((p) => p === '' || p.startsWith('-'))) throw new OldNameError(`范围写错了：${range}`);
  return { base: parts[0]!, end: parts[1] ?? null };
}

function git(root: string, args: string[]): Buffer {
  return execFileSync('git', args, { cwd: root, maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
}

function resolveCommit(root: string, rev: string): void {
  try {
    git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  } catch {
    throw new OldNameError(`不是一个提交：${rev}`);
  }
}

/** 核对仓库里一段范围的 diff；不给终点时拿工作区（含未跟踪的文件）和起点比。 */
export function verifyRepo(root: string, range: string, rules: readonly ExceptionRule[]): VerifyItem[] {
  const { base, end } = parseRange(range);
  resolveCommit(root, base);
  if (end !== null) resolveCommit(root, end);
  const diffArgs = ['diff', '--name-status', '-z', '-M', base];
  if (end !== null) diffArgs.push(end);
  const changes = parseNameStatus(git(root, diffArgs).toString('utf8'));
  if (end === null) {
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).toString('utf8').split('\0');
    for (const u of untracked) if (u !== '') changes.push({ status: 'A', path: u });
  }
  // 例外里的录制数据取工作区的（录制文件不改，各版本相同）。
  const ctx = loadContext(root, listTrackedFiles(root), rules);
  return verifyChanges(changes, base, end, ctx, {
    read: (rev, file) => {
      if (rev === null) {
        const buf = readRegular(root, file);
        return buf ?? Buffer.alloc(0);
      }
      return git(root, ['show', `${rev}:${file}`]);
    },
  });
}

/** 路径是否存在（命令行检查 apply 的参数）。 */
export function pathExists(root: string, p: string): boolean {
  return existsSync(path.resolve(root, p));
}

/** verify 的结果写成几行文字。 */
export function formatVerify(items: readonly VerifyItem[]): string[] {
  const out: string[] = [];
  for (const it of items) {
    switch (it.kind) {
      case 'renamed':
        out.push(`改名${it.mechanical ? '' : '（不是按规则改的）'}：${it.oldPath} -> ${it.path}`);
        break;
      case 'added':
        out.push(`新增文件：${it.path}`);
        break;
      case 'deleted':
        out.push(`删除文件：${it.path}`);
        break;
      case 'binary':
        out.push(`二进制文件有变化：${it.path}`);
        break;
      case 'lines':
        out.push(`手工改动：${it.path}`);
        for (const m of it.mismatches) {
          if (m.expected !== undefined) out.push(`  ${m.line} - ${m.expected}`);
          if (m.actual !== undefined) out.push(`  ${m.line} + ${m.actual}`);
        }
        break;
    }
  }
  return out;
}
