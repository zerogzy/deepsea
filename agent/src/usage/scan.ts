// 中转端上报的用量（p2-manager design.md 决策 14；规格 usage-report「中转端上报的用量」）：扫 VM 里 claude 的会话记录。
//
// - 扫 <配置目录>/projects 下全部 *.jsonl（含 exec 里跑的 claude -p 留下的）：自己写递归，跳过符号链接，不进 node_modules；
//   按 USAGE_READ_CONCURRENCY 的固定并发读。
// - 每个文件按（大小、修改时间）在内存里缓存解析结果，没变的不重新解析；不在了的文件从缓存里去掉。
// - 解析和去重照 orca（transcript-record-parser.ts、claude-usage-dedupe-key.ts）：只认 type 为 assistant、带 usage 的行；
//   同一条回应（message.id + requestId，或 uuid）在一个文件或几个文件里出现多次（接续、fork 复制）只算一次，各项取最大。
// - 按（UTC 日期、模型）汇总四类 token；美元照 orca 的 claude-model-pricing.ts 逐条估算再加起来，价格表里没有的模型
//   costUsd 为 null；没有模型名的记在 unknown 上。只返回最近 USAGE_REPORT_DAYS 天（含今天）。
// - VM 里的文件谁都能写，结果要能装进一帧、过得了协议校验：模型名超过 USAGE_MAX_MODEL_NAME 或含控制字符的记在 unknown 上；
//   一天里超过 USAGE_MAX_MODELS_PER_DAY 个模型时，多出来的并进 unknown；token 合计封顶在 Number.MAX_SAFE_INTEGER。
// - 读不了的文件、目录，解析不了的行跳过，不报错（结果是"可能不准"的那一栏）。
import { createReadStream } from 'node:fs';
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { MAX_USAGE_MODEL_LENGTH } from '@moor/protocol';
import type { AgentUsageDay } from '@moor/protocol';
import { estimateTurnCostUsd } from './claude-model-pricing.ts';
import { dedupeUsageTurns, parseUsageLine } from './transcript-record-parser.ts';
import type { UsageTurn } from './transcript-record-parser.ts';

export const USAGE_READ_CONCURRENCY = 8;
export const USAGE_REPORT_DAYS = 400;
export const UNKNOWN_MODEL = 'unknown';
export const USAGE_MAX_MODEL_NAME = MAX_USAGE_MODEL_LENGTH;
export const USAGE_MAX_MODELS_PER_DAY = 50;

const DAY_MS = 86_400_000;

export interface UsageScannerOptions {
  /** claude 的配置目录（CLAUDE_CONFIG_DIR），扫它下面的 projects。 */
  configDir: string;
  /** 默认 Date.now。 */
  now?: () => number;
}

interface CachedFile {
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

async function parseFile(file: string): Promise<UsageTurn[]> {
  const turns: UsageTurn[] = [];
  const stream = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const turn = parseUsageLine(line);
      if (turn !== null) turns.push(turn);
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return turns;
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
        const st = await lstat(file);
        if (!st.isFile()) return;
        const cached = this.#cache.get(file);
        if (cached !== undefined && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
          perFile.set(file, cached.turns);
          return;
        }
        parsed++;
        const turns = await parseFile(file);
        this.#cache.set(file, { size: st.size, mtimeMs: st.mtimeMs, turns });
        perFile.set(file, turns);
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
    const firstDay = new Date(this.#now() - (USAGE_REPORT_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
    const days = new Map<string, Map<string, Bucket>>();
    for (const turn of turns) {
      const day = new Date(Date.parse(turn.timestamp)).toISOString().slice(0, 10);
      if (day < firstDay) continue;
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
