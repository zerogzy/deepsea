// 接回和历史的场景测试（resume-*.ui.test.ts，tasks 11.1）和 history.linux.test.ts 共用：读录下的会话记录、按 claude 的布局放进沙箱。
// 不依赖 vitest、Playwright 和 Electron。
//
// - 会话记录在 packages/test-kit/fixtures/transcripts/（录制时一并保存、脱敏，只留 user、assistant、ai-title、last-prompt 四类条目）；
// - claude 的布局：<CLAUDE_CONFIG_DIR>/projects/<工作目录里非字母数字换成 -（projectDirName）>/<对话 ID>.jsonl；
// - 期望值一律从会话记录里读（用户消息、回复文字、标题），不手抄。
import { mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type Entry = Record<string, any>;

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const TRANSCRIPTS_DIR = path.resolve(HERE, '..', '..', '..', '..', 'packages', 'test-kit', 'fixtures', 'transcripts');

/** 读一份录下的会话记录（文件名同录制名），每行一个条目。 */
export function transcriptEntries(name: string): Entry[] {
  return readFileSync(path.join(TRANSCRIPTS_DIR, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Entry);
}

/** 会话记录里的 Claude 对话 ID（条目的 sessionId，全部相同）。 */
export function transcriptSessionId(entries: Entry[]): string {
  const ids = new Set(entries.map((e) => e.sessionId).filter((s): s is string => typeof s === 'string'));
  if (ids.size !== 1) throw new Error(`transcript has ${ids.size} session ids`);
  return [...ids][0]!;
}

/** claude 存会话记录的目录名：工作目录里非字母数字的字符换成 -。 */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text as string).join('\n');
  return '';
}

const isToolResultEntry = (e: Entry): boolean => Array.isArray(e.message?.content) && (e.message.content as Entry[]).some((c) => c?.type === 'tool_result');

/** 会话记录里用户发的消息（不含工具结果），按顺序。 */
export function transcriptUserTexts(entries: Entry[]): string[] {
  return entries
    .filter((e) => e.type === 'user' && e.isSidechain !== true && e.isMeta !== true && !isToolResultEntry(e))
    .map((e) => contentText(e.message?.content).trim())
    .filter((t) => t !== '');
}

/**
 * 会话记录里 claude 的回复文字：两条用户消息之间的 assistant 条目算一条回复，文字块拼起来（思考块不算）；
 * 没有文字的回复（只有工具调用）不算。
 */
export function transcriptAssistantTexts(entries: Entry[]): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  const flush = (): void => {
    if (cur !== null && cur.trim() !== '') out.push(cur);
    cur = null;
  };
  for (const e of entries) {
    if (e.isSidechain === true || e.isMeta === true) continue;
    if (e.type === 'user' && !isToolResultEntry(e)) flush();
    if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
    const text = (e.message.content as Entry[]).filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text as string).join('');
    cur = (cur ?? '') + text;
  }
  flush();
  return out;
}

/** 会话记录里最后一个自动标题（ai-title）；没有时为 undefined。 */
export function transcriptTitle(entries: Entry[]): string | undefined {
  return entries.filter((e) => e.type === 'ai-title' && typeof e.aiTitle === 'string').at(-1)?.aiTitle as string | undefined;
}

/** 去掉标题条目（custom-title、ai-title、summary）：造"会话记录里没有标题"的对话。 */
export function withoutTitles(entries: Entry[]): Entry[] {
  return entries.filter((e) => e.type !== 'ai-title' && e.type !== 'custom-title' && e.type !== 'summary');
}

/** 第一条 assistant 条目的 uuid（分叉点）。 */
export function firstAssistantUuid(entries: Entry[]): string {
  const a = entries.find((e) => e.type === 'assistant' && typeof e.uuid === 'string');
  if (a === undefined) throw new Error('transcript has no assistant entry');
  return a.uuid as string;
}

export interface PlaceOptions {
  /** CLAUDE_CONFIG_DIR。 */
  configDir: string;
  /** 工作目录：会话记录放在它对应的目录下，条目里的 cwd 换成它。 */
  cwd: string;
  /** 换成的对话 ID（文件名和条目里的 sessionId）；不给时用记录里原来的。 */
  sessionId?: string;
  /** 文件的最后修改时间（毫秒，取整到秒）。 */
  mtimeMs?: number;
}

/** 按 claude 的布局放一份会话记录，返回文件路径。写临时文件再改名，读的一方不会读到半截。 */
export function placeTranscript(entries: Entry[], o: PlaceOptions): string {
  const id = o.sessionId ?? transcriptSessionId(entries);
  const dir = path.join(o.configDir, 'projects', projectDirName(o.cwd));
  mkdirSync(dir, { recursive: true });
  const body = entries
    .map((e) => {
      const copy: Entry = { ...e };
      if (typeof copy.cwd === 'string') copy.cwd = o.cwd;
      if (typeof copy.sessionId === 'string') copy.sessionId = id;
      return `${JSON.stringify(copy)}\n`;
    })
    .join('');
  const file = path.join(dir, `${id}.jsonl`);
  const tmp = `${file}.deepsea-test-tmp`;
  writeFileSync(tmp, body);
  if (o.mtimeMs !== undefined) {
    const t = Math.floor(o.mtimeMs / 1000);
    utimesSync(tmp, t, t);
  }
  // 改名保留 mtime
  renameSync(tmp, file);
  return file;
}
