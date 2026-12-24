// 审计的清理（p2-manager design.md 决策 10「清理」；规格 audit-log「过期清理」）。
//
// 删掉日期早于"今天 − 保留天数"的审计文件和索引行：保留 30 天时，31 天前的删，30 天前和 29 天前的留。
// 启动时和每天 UTC 00:05 各一次（时钟可以注入）。保留天数每次从设置里读。删不掉的文件记 audit_prune_failed（只有日期
// 和错误类型名），索引照样删，下次再试删文件。
import { rmSync } from 'node:fs';
import type { Clock, TimerHandle } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import { dayFile, listDays, utcDay } from './writer.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** 每天在 UTC 00:05 清理。 */
export const PRUNE_AT_MS_OF_DAY = 5 * 60 * 1000;

/** 保留 retentionDays 天时，早于这一天的删掉。 */
export function cutoffDay(now: number, retentionDays: number): string {
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  return utcDay(today - retentionDays * DAY_MS);
}

/** 清理一次，返回删掉的文件数和索引行数。 */
export function pruneAudit(o: { dir: string; store: Store; logger: Logger; now: number; retentionDays: number }): { files: number; rows: number } {
  const cutoff = cutoffDay(o.now, o.retentionDays);
  let files = 0;
  for (const day of listDays(o.dir)) {
    if (day >= cutoff) continue;
    try {
      rmSync(dayFile(o.dir, day), { force: true });
      files++;
    } catch (err) {
      o.logger.warn('audit_prune_failed', { day, errorName: err instanceof Error ? err.name : typeof err });
    }
  }
  const rows = o.store.auditIndex.deleteBefore(cutoff);
  if (files > 0 || rows > 0) o.logger.info('audit_pruned', { cutoff, files, rows });
  return { files, rows };
}

/** 下一次 UTC 00:05 距现在的毫秒数（正好在 00:05 时算到明天）。 */
export function msUntilNextPrune(now: number): number {
  const today = Date.parse(`${utcDay(now)}T00:00:00Z`);
  let next = today + PRUNE_AT_MS_OF_DAY;
  if (next <= now) next += DAY_MS;
  return next - now;
}

export interface RetentionDeps {
  dir: string;
  store: Store;
  clock: Clock;
  logger: Logger;
  retentionDays: () => number;
}

/** 启动时清理一次，之后每天 UTC 00:05 一次。 */
export class AuditRetention {
  readonly #d: RetentionDeps;
  #timer: TimerHandle | undefined;
  #closed = false;

  constructor(deps: RetentionDeps) {
    this.#d = deps;
  }

  start(): void {
    this.#run();
  }

  #run(): void {
    if (this.#closed) return;
    const { dir, store, clock, logger } = this.#d;
    try {
      pruneAudit({ dir, store, logger, now: clock.now(), retentionDays: this.#d.retentionDays() });
    } catch (err) {
      logger.error('audit_prune_failed', { errorName: err instanceof Error ? err.name : typeof err });
    }
    this.#timer = clock.setTimeout(() => this.#run(), msUntilNextPrune(clock.now()));
  }

  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) this.#d.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
