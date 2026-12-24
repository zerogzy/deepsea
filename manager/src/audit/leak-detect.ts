// 订阅凭据外泄检测（p2-manager design.md 决策 11；规格 audit-log「订阅凭据外泄告警」）。
//
// - 查两样：Claude 凭据的格式（redact.ts 的 CLAUDE_TOKEN_PATTERN）和字面的 `.credentials.json`。
// - StreamScanner：跨分片查。把上一块的最后 STREAM_TAIL_BYTES 个字节接在这一块前面再查，按 latin1 解码（二进制也能查，
//   一个字节对应一个字符，两条规则都是 ASCII）。一个流告警一次后不再查。
// - LeakAlerter：查到就在 alerts 写一条 credential_leak（时间、子账号、VM、来源、审计记录 ID）；同一台 VM、同一来源，
//   LEAK_MERGE_MS 内的多次命中合成一条，detail 里的 count 加一、auditIds 追加（最多 LEAK_MAX_IDS 个）。
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';

export type LeakSource = 'chat' | 'exec' | 'file' | 'download';

/** 一个凭据最长不会超过这么多字节；拼接的尾巴取这个长度。 */
export const STREAM_TAIL_BYTES = 255;
export const LEAK_MERGE_MS = 60_000;
const LEAK_MAX_IDS = 20;

const CLAUDE_TOKEN = /sk-ant-[a-z]{3,8}[0-9]{2}-[A-Za-z0-9_-]{20,}/;
const CREDENTIALS_FILE = '.credentials.json';

/** 一段文本里有没有 Claude 凭据的格式或 `.credentials.json`。 */
export function hasLeak(text: string): boolean {
  return text.includes(CREDENTIALS_FILE) || CLAUDE_TOKEN.test(text);
}

/** 递归查一个 JSON 值里的字符串（键也查：工具调用的路径可能出现在键里）。 */
export function hasLeakDeep(value: unknown): boolean {
  if (typeof value === 'string') return hasLeak(value);
  if (Array.isArray(value)) return value.some(hasLeakDeep);
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (hasLeak(k) || hasLeakDeep(v)) return true;
  }
  return false;
}

/** 跨分片查一个流（见文件头）。 */
export class StreamScanner {
  #tail = '';
  #found = false;

  /** 喂一块数据；这一块（连同上一块的尾巴）查到时返回 true，同一个流只返回一次 true。 */
  push(chunk: Uint8Array): boolean {
    if (this.#found) return false;
    const text = this.#tail + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1');
    if (hasLeak(text)) {
      this.#found = true;
      this.#tail = '';
      return true;
    }
    this.#tail = text.length > STREAM_TAIL_BYTES ? text.slice(text.length - STREAM_TAIL_BYTES) : text;
    return false;
  }

  get found(): boolean {
    return this.#found;
  }
}

export interface LeakAlerterDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
}

export interface LeakHit {
  vmId: string | null;
  subAccountId: number | null;
  source: LeakSource;
  /** 对应的审计记录（写入后才知道 ID 时可以为 null）。 */
  auditId: number | null;
}

export class LeakAlerter {
  readonly #d: LeakAlerterDeps;
  /** 每个 `<vmId>\n<source>` 最近一条告警：ID 和第一次命中的时刻。 */
  readonly #recent = new Map<string, { alertId: number; at: number }>();

  constructor(deps: LeakAlerterDeps) {
    this.#d = deps;
  }

  report(hit: LeakHit): void {
    const { store, clock, logger } = this.#d;
    const now = clock.now();
    const key = `${hit.vmId ?? ''}\n${hit.source}`;
    const prev = this.#recent.get(key);
    if (prev !== undefined && now - prev.at < LEAK_MERGE_MS) {
      const row = store.alerts.get(prev.alertId);
      if (row !== undefined && row.resolvedAt === null) {
        const d = (row.detail ?? {}) as { count?: number; auditIds?: number[] };
        const ids = [...(d.auditIds ?? [])];
        if (hit.auditId !== null && ids.length < LEAK_MAX_IDS) ids.push(hit.auditId);
        store.alerts.setDetail(prev.alertId, { count: (d.count ?? 1) + 1, auditIds: ids });
        logger.warn('credential_leak_merged', { vmId: hit.vmId, source: hit.source });
        return;
      }
    }
    const row = store.alerts.insert({
      at: now,
      kind: 'credential_leak',
      vmId: hit.vmId,
      subAccountId: hit.subAccountId,
      source: hit.source,
      detail: { count: 1, auditIds: hit.auditId === null ? [] : [hit.auditId] },
    });
    this.#recent.set(key, { alertId: row.id, at: now });
    logger.warn('credential_leak', { vmId: hit.vmId, source: hit.source, subAccountId: hit.subAccountId });
  }
}
