// 旧名字的扫描（rename-to-deepsea design.md 决策 2、4）：列出受版本管理的文件里例外之外的旧名字（不分大小写），
// 每处给文件、行号和写法。改名时用过的替换（apply）和核对（verify）在改名完成后删掉了（tasks.md 8.4）。
//
// 只处理 git ls-files 列出的文件；含 NUL 字节或不是合法 UTF-8 的文件当二进制，只看文件名。
//
// 本文件自己不写旧名字的字面量（守卫会扫到它），用 OLD 拼出来。
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** 旧名字的全小写写法。拼出来而不是直接写，免得本文件被守卫报出。 */
export const OLD = ['m', 'o', 'o', 'r'].join('');
const OLD_LEN = OLD.length;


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
// 判文本

/** 字节内容是不是文本：不含 NUL，并且是合法 UTF-8（解码再编码字节不变）。 */
export function decodeText(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  const text = buf.toString('utf8');
  return Buffer.from(text, 'utf8').equals(buf) ? text : null;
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

function git(root: string, args: string[]): Buffer {
  return execFileSync('git', args, { cwd: root, maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
}
