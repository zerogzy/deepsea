// 中转端上报的用量（p2-manager design.md 决策 14；规格 usage-report「中转端上报的用量」）：扫 VM 里 claude 的会话记录。
//
// - 扫 <配置目录>/projects 下全部 *.jsonl（含 exec 里跑的 claude -p 留下的）：自己写递归，跳过符号链接，不进 node_modules；
//   按 USAGE_READ_CONCURRENCY 的固定并发读。打开时不跟符号链接（O_NOFOLLOW）、不等命名管道的写入方（O_NONBLOCK），
//   打开后对文件描述符 fstat，不是普通文件就跳过（列目录和打开之间文件可能被换掉）；单行超过 USAGE_MAX_LINE_CHARS 的跳过。
// - 每个文件按（大小、修改时间）在内存里缓存解析结果，没变的不重新解析；不在了的文件从缓存里去掉。
// - 解析和去重照 orca（transcript-record-parser.ts、claude-usage-dedupe-key.ts）：只认 type 为 assistant、带 usage 的行；
//   同一条回应（message.id + requestId，或 uuid）在一个文件或几个文件里出现多次（接续、fork 复制）只算一次，各项取最大。
// - 按（UTC 日期、模型）汇总四类 token；美元照 orca 的 claude-model-pricing.ts 逐条估算再加起来，价格表里没有的模型
//   costUsd 为 null；没有模型名的记在 unknown 上。只返回最近 USAGE_REPORT_DAYS 天（含今天），
//   晚于明天的不报（明天的留着，容许一点时钟差）。
// - VM 里的文件谁都能写，结果要能装进一帧、过得了协议校验：模型名超过 USAGE_MAX_MODEL_NAME 或含控制字符的记在 unknown 上；
//   一天里超过 USAGE_MAX_MODELS_PER_DAY 个模型时，多出来的并进 unknown；token 合计封顶在 Number.MAX_SAFE_INTEGER。
// - 读不了的文件、目录，解析不了的行跳过，不报错（结果是"可能不准"的那一栏）。
import { constants as fsConstants } from 'node:fs';
import type { Dirent } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { MAX_USAGE_MODEL_LENGTH } from '@deepsea/protocol';
import type { AgentUsageDay } from '@deepsea/protocol';
import { estimateTurnCostUsd } from './claude-model-pricing.ts';
import { dedupeUsageTurns, parseUsageLine } from './transcript-record-parser.ts';
import type { UsageTurn } from './transcript-record-parser.ts';

export const USAGE_READ_CONCURRENCY = 8;
export const USAGE_REPORT_DAYS = 400;
export const UNKNOWN_MODEL = 'unknown';
export const USAGE_MAX_MODEL_NAME = MAX_USAGE_MODEL_LENGTH;
export const USAGE_MAX_MODELS_PER_DAY = 50;
/** 一行最多多少个字符，超过的整行跳过（只防内存无限增长；带 usage 的 assistant 行远短于它）。 */
export const USAGE_MAX_LINE_CHARS = 4 * 1024 * 1024;

const DAY_MS = 86_400_000;

export interface UsageScannerOptions {
  /** claude 的配置目录（CLAUDE_CONFIG_DIR），扫它下面的 projects。 */
  configDir: string;
  /** 默认 Date.now。 */
  now?: () => number;
}

export interface CachedFile {
  size: number;
  mtimeMs: number;
  turns: UsageTurn[];
}

interface Bucket {
  day: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

/** 按固定并发对 items 逐个调 fn。 */
async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** projects 下的全部 *.jsonl；符号链接（含 Windows 的 junction）不跟，node_modules 不进，读不了的目录跳过。 */
async function listTranscripts(root: string): Promise<string[]> {
  const files: string[] = [];
  const dirs = [root];
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      // Dirent 描述的是链接本身（isDirectory、isFile 对链接都是 false），这一行只是把意图写明；测试里拿掉它也照样不跟链接。
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') dirs.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(full);
      }
    }
  }
  return files.sort();
}

// O_NOFOLLOW：列目录和打开之间文件被换成符号链接时打开失败；O_NONBLOCK：被换成命名管道时打开不会卡住等写入方
// （普通文件上不起作用）。Windows 上没有这两个常量。
const OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/** 按行（\n，去掉行尾的 \r）解析；超过 USAGE_MAX_LINE_CHARS 个字符的行整行跳过，不留在内存里。 */
async function parseLines(stream: AsyncIterable<string>): Promise<UsageTurn[]> {
  const turns: UsageTurn[] = [];
  let partial = '';
  let skipping = false;
  const take = (raw: string): void => {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.length > USAGE_MAX_LINE_CHARS) return;
    const turn = parseUsageLine(line);
    if (turn !== null) turns.push(turn);
  };
  for await (const chunk of stream) {
    let start = 0;
    for (let nl = chunk.indexOf('\n'); nl >= 0; nl = chunk.indexOf('\n', start)) {
      if (!skipping) take(partial + chunk.slice(start, nl));
      partial = '';
      skipping = false;
      start = nl + 1;
    }
    if (!skipping) {
      partial += chunk.slice(start);
      // 还没遇到换行就已经超长（行尾可能还有一个 \r，多容一个字符）：丢掉已收的部分，跳到下一个换行
      if (partial.length > USAGE_MAX_LINE_CHARS + 1) {
        partial = '';
        skipping = true;
      }
    }
  }
  if (!skipping && partial.length > 0) take(partial);
  return turns;
}

/**
 * 打开一个会话记录：不跟符号链接，打开后对文件描述符 fstat，不是普通文件返回 null。大小和修改时间和 cached 一样时
 * 直接用缓存的解析结果，否则重新解析（parsed 为 true）。
 */
export async function readTranscript(file: string, cached?: CachedFile): Promise<{ entry: CachedFile; parsed: boolean } | null> {
  const fh = await open(file, OPEN_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) return { entry: cached, parsed: false };
    const stream = fh.createReadStream({ encoding: 'utf8', autoClose: false });
    try {
      const turns = await parseLines(stream as AsyncIterable<string>);
      return { entry: { size: st.size, mtimeMs: st.mtimeMs, turns }, parsed: true };
    } finally {
      stream.destroy();
    }
  } finally {
    await fh.close();
  }
}

function modelKey(model: string | null): string {
  // eslint-disable-next-line no-control-regex
  if (model === null || model === '' || model.length > USAGE_MAX_MODEL_NAME || /[\u0000-\u001f\u007f]/.test(model)) return UNKNOWN_MODEL;
  return model;
}

function addCapped(a: number, b: number): number {
  return Math.min(a + b, Number.MAX_SAFE_INTEGER);
}

function addCost(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

function merge(into: Bucket, from: Omit<Bucket, 'day' | 'model'>): void {
  into.inputTokens = addCapped(into.inputTokens, from.inputTokens);
  into.outputTokens = addCapped(into.outputTokens, from.outputTokens);
  into.cacheReadTokens = addCapped(into.cacheReadTokens, from.cacheReadTokens);
  into.cacheWriteTokens = addCapped(into.cacheWriteTokens, from.cacheWriteTokens);
  into.costUsd = addCost(into.costUsd, from.costUsd);
}

function emptyBucket(day: string, model: string, costUsd: number | null): Bucket {
  return { day, model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd };
}

export class UsageScanner {
  readonly #root: string;
  readonly #now: () => number;
  readonly #cache = new Map<string, CachedFile>();
  #lastParsed = 0;

  constructor(options: UsageScannerOptions) {
    this.#root = path.join(options.configDir, 'projects');
    this.#now = options.now ?? Date.now;
  }

  /** 扫一遍，按（UTC 日期、模型）汇总。 */
  async scan(): Promise<AgentUsageDay[]> {
    const files = await listTranscripts(this.#root);
    const perFile = new Map<string, UsageTurn[]>();
    let parsed = 0;
    await forEachLimited(files, USAGE_READ_CONCURRENCY, async (file) => {
      try {
        const r = await readTranscript(file, this.#cache.get(file));
        if (r === null) {
          this.#cache.delete(file);
          return;
        }
        if (r.parsed) parsed++;
        this.#cache.set(file, r.entry);
        perFile.set(file, r.entry.turns);
      } catch {
        this.#cache.delete(file);
      }
    });
    for (const file of [...this.#cache.keys()]) {
      if (!perFile.has(file)) this.#cache.delete(file);
    }
    this.#lastParsed = parsed;

    // 按路径顺序去重，结果不随读完的先后变。
    const turns: UsageTurn[] = [];
    const byKey = new Map<string, UsageTurn>();
    for (const file of files) {
      const fileTurns = perFile.get(file);
      if (fileTurns !== undefined) dedupeUsageTurns(fileTurns, turns, byKey);
    }
    return this.#aggregate(turns);
  }

  #aggregate(turns: readonly UsageTurn[]): AgentUsageDay[] {
    // 按 UTC 日期的起点（毫秒）比较：最近 USAGE_REPORT_DAYS 天（含今天）；晚于明天的（VM 里的文件谁都能写，或时钟不对）不报，
    // 明天的留着，容许 VM 和本机的时钟差一点
    const today = Math.floor(this.#now() / DAY_MS) * DAY_MS;
    const firstDayStart = today - (USAGE_REPORT_DAYS - 1) * DAY_MS;
    const lastDayStart = today + DAY_MS;
    const days = new Map<string, Map<string, Bucket>>();
    for (const turn of turns) {
      const t = Date.parse(turn.timestamp);
      const dayStart = Math.floor(t / DAY_MS) * DAY_MS;
      if (dayStart < firstDayStart || dayStart > lastDayStart) continue;
      const day = new Date(dayStart).toISOString().slice(0, 10);
      const model = modelKey(turn.model);
      let models = days.get(day);
      if (models === undefined) {
        models = new Map();
        days.set(day, models);
      }
      const cost = estimateTurnCostUsd(model === UNKNOWN_MODEL ? null : model, turn);
      let bucket = models.get(model);
      if (bucket === undefined) {
        bucket = emptyBucket(day, model, 0);
        models.set(model, bucket);
      }
      merge(bucket, { ...turn, costUsd: cost });
    }

    const out: AgentUsageDay[] = [];
    for (const day of [...days.keys()].sort()) {
      const buckets = [...days.get(day)!.values()].sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
      const named = buckets.filter((b) => b.model !== UNKNOWN_MODEL);
      const unknown = buckets.find((b) => b.model === UNKNOWN_MODEL);
      const kept = named.slice(0, USAGE_MAX_MODELS_PER_DAY);
      const folded = named.slice(USAGE_MAX_MODELS_PER_DAY);
      let rest = unknown;
      if (folded.length > 0) {
        rest ??= emptyBucket(day, UNKNOWN_MODEL, 0);
        for (const b of folded) merge(rest, b);
      }
      for (const b of rest === undefined ? kept : [...kept, rest]) out.push({ ...b });
    }
    return out;
  }

  /** 缓存里的文件数（测试用）。 */
  get cachedFiles(): number {
    return this.#cache.size;
  }

  /** 上一次 scan 实际重新解析的文件数（测试用）。 */
  get lastParsed(): number {
    return this.#lastParsed;
  }
}
