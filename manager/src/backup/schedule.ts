// 备份的定时、保留和状态（p3b-vm-access design.md 决策 12；规格 manager-backup「每天备份一次管理端的数据」
// 「备份的保留」「备份失败时告警」「在后台看备份和手动备份」）。
//
// - start()：清掉备份目录里的 `.tmp-*`（上次写到一半就退出留下的），从最新一份正式备份的清单里取"最近一次"，
//   按 config().hour 排下一次（本地时间那个钟点的整点，严格晚于现在）。
// - 到点：跑 runBackup（actor null）；正在备份（手动的）时这次跳过。跑完排下一次（钟点每次现取）。
// - runNow(actor)：正在备份时同步返回 'busy'；否则开始一次，返回它的 Promise。
// - 每次跑完：
//   成功：pruneBackups 删掉早于保留天数的（config().keepDays 现取）；日志 backup_done {name, sizeBytes, files}；
//   失败：告警 backup_failed（detail {error, step}）；日志 backup_failed {error, step}；
//   都记一条管理审计 backup.run（actor 为 null 表示到点自动跑的），outcome 是 ok 或错误类别，
//   detail {name, sizeBytes} 或 {step}。日志、审计、告警里只有文件名、大小、类别，没有文件内容。
// - reschedule()：backup.hour 改了以后调，按新钟点重排。
// - close()：不再排，等正在跑的一次结束。
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import type { AuditSink } from '../audit/index.ts';
import type { Clock, TimerHandle } from '../clock.ts';
import type { RunCommand } from '../data-dir.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import { BACKUP_NAME_RE, BACKUP_TEMP_RE, MANIFEST_FILE, parseBackupName, runBackup } from './run.ts';
import type { BackupErrorCategory, BackupManifest, BackupResult, BackupStep } from './run.ts';

/** 默认的备份目录：<数据目录>\backups（设置 backup.dir 为空字符串时）。 */
export const DEFAULT_BACKUP_DIR_NAME = 'backups';
export const DEFAULT_BACKUP_HOUR = 3;
export const DEFAULT_BACKUP_KEEP_DAYS = 14;
export const BACKUP_KEEP_DAYS_MIN = 1;
export const BACKUP_KEEP_DAYS_MAX = 365;

/** 每次用时现取的设置。dir 是绝对路径（resolveBackupDir 之后的）。 */
export interface BackupConfig {
  hour: number;
  keepDays: number;
  dir: string;
}

/** 设置 backup.dir：空字符串是 <数据目录>\backups，否则是那个绝对路径。 */
export function resolveBackupDir(dataDir: string, setting: string): string {
  return setting === '' ? path.join(path.resolve(dataDir), DEFAULT_BACKUP_DIR_NAME) : path.resolve(setting);
}

/** 下一次备份的时间：本地时间 hour 点整，严格晚于 now。 */
export function nextRunAt(now: number, hour: number): number {
  const d = new Date(now);
  // 按日历加天（夏令时那天不是 24 小时）
  for (let i = 0; ; i++) {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, hour, 0, 0, 0).getTime();
    if (t > now) return t;
  }
}

/**
 * dir/name 是本程序写的正式备份：有 manifest.json，读得出来，里面的 name 等于目录名（统一审查 S4）。
 * 备份目录可以是已有的目录，别的程序按日期命名的目录不算。
 */
function isOwnBackup(dir: string, name: string): boolean {
  try {
    const m = JSON.parse(readFileSync(path.join(dir, name, MANIFEST_FILE), 'utf8')) as unknown;
    return typeof m === 'object' && m !== null && (m as { name?: unknown }).name === name;
  } catch {
    return false;
  }
}

/** dir 下的正式备份（名字是正式名字，且 isOwnBackup）：名字、时间（分钟）和同一分钟里的序号；读不了目录时为空。 */
function listBackups(dir: string): Array<{ name: string; t: number; n: number }> {
  let list: Dirent[];
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ name: string; t: number; n: number }> = [];
  for (const e of list) {
    if (!e.isDirectory()) continue;
    const t = parseBackupName(e.name);
    if (t === undefined || !isOwnBackup(dir, e.name)) continue;
    out.push({ name: e.name, t, n: Number(BACKUP_NAME_RE.exec(e.name)?.[6] ?? 1) });
  }
  return out;
}

/**
 * 删掉早于保留天数的正式备份：名字的本地日期早于"今天（now 的本地日期）减 keepDays 天"的删掉，
 * 例如 keepDays 14 时 14 天前的留下、15 天前的删掉。keep 指定的那份（最新的成功备份）不删；
 * 不是本程序写的正式备份（见 listBackups）的目录和文件（含 .tmp-）不动。返回删掉的名字。
 */
export function pruneBackups(dir: string, keepDays: number, keep: string, now: number): string[] {
  const d = new Date(now);
  const cutoff = new Date(d.getFullYear(), d.getMonth(), d.getDate() - keepDays).getTime();
  const removed: string[] = [];
  for (const b of listBackups(dir)) {
    if (b.name === keep || b.t >= cutoff) continue;
    rmSync(path.join(dir, b.name), { recursive: true, force: true });
    removed.push(b.name);
  }
  return removed;
}

/**
 * 删掉 dir 下 runBackup 留下的临时目录（名字合 BACKUP_TEMP_RE、里面的名字部分是合法的正式名字；统一审查 S4），
 * 别的 `.tmp-` 开头的目录不动；dir 不在时什么都不做。返回删掉的名字。
 */
export function cleanTempDirs(dir: string): string[] {
  let list: Dirent[];
  try {
    list = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const e of list) {
    if (!e.isDirectory()) continue;
    const m = BACKUP_TEMP_RE.exec(e.name);
    if (m === null || parseBackupName(m[1]!) === undefined) continue;
    rmSync(path.join(dir, e.name), { recursive: true, force: true });
    removed.push(e.name);
  }
  return removed;
}

export interface BackupSchedulerDeps {
  dataDir: string;
  store: Store;
  clock: Clock;
  logger: Logger;
  audit?: AuditSink;
  config: () => BackupConfig;
  /** 以下原样交给 runBackup（见 RunBackupOptions）。 */
  link?: (existingPath: string, newPath: string) => void;
  skipAcl?: boolean;
  platform?: NodeJS.Platform;
  runCommand?: RunCommand;
  aclPrincipal?: string;
  onStep?: (step: BackupStep) => void | Promise<void>;
}

export interface BackupLastResult {
  /** 开始的时间（毫秒）。 */
  at: number;
  ok: boolean;
  /** 成功时的名字，失败时 null。 */
  name: string | null;
  /** 成功时的字节数，失败时 null。 */
  sizeBytes: number | null;
  /** 失败的类别，成功时 null。 */
  error: BackupErrorCategory | null;
}

export interface BackupStatus {
  /** 最近一次（本进程里跑的，或启动时从最新一份备份的清单读的）；没有时 null。 */
  last: BackupLastResult | null;
  /** 下一次到点的时间（毫秒）；没 start 或已 close 时 null。 */
  nextAt: number | null;
  running: boolean;
  dir: string;
}

export interface BackupScheduler {
  start(): void;
  runNow(actor: { id: number; username: string } | null): Promise<BackupResult> | 'busy';
  status(): BackupStatus;
  reschedule(): void;
  close(): Promise<void>;
}

/** 最新一份正式备份的清单，作为启动时的"最近一次"；没有或读不了时 null。 */
function lastFromDisk(dir: string): BackupLastResult | null {
  const newest = listBackups(dir).sort((a, b) => b.t - a.t || b.n - a.n)[0];
  if (newest === undefined) return null;
  try {
    const text = readFileSync(path.join(dir, newest.name, MANIFEST_FILE), 'utf8');
    const m = JSON.parse(text) as BackupManifest;
    const at = Date.parse(m.at);
    if (!Number.isFinite(at) || !Array.isArray(m.files)) return null;
    const sizeBytes = m.files.reduce((s, f) => s + (typeof f.size === 'number' ? f.size : 0), 0) + Buffer.byteLength(text);
    return { at, ok: true, name: newest.name, sizeBytes, error: null };
  } catch {
    return null;
  }
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

export function createBackupScheduler(deps: BackupSchedulerDeps): BackupScheduler {
  const { store, clock, logger } = deps;
  let timer: TimerHandle | undefined;
  let nextAt: number | null = null;
  let running: Promise<BackupResult> | undefined;
  let last: BackupLastResult | null = null;
  let started = false;
  let closed = false;

  const schedule = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    nextAt = null;
    if (closed || !started) return;
    const now = clock.now();
    const at = nextRunAt(now, deps.config().hour);
    nextAt = at;
    timer = clock.setTimeout(fire, at - now);
  };

  function fire(): void {
    timer = undefined;
    // 先排好下一次（明天），再跑这一次
    schedule();
    if (running !== undefined) {
      logger.info('backup_skipped_busy');
      return;
    }
    void begin(null);
  }

  const finish = (r: BackupResult, actor: { id: number; username: string } | null, cfg: BackupConfig): void => {
    if (r.ok) {
      last = { at: r.at, ok: true, name: r.name, sizeBytes: r.sizeBytes, error: null };
      let removed: string[] = [];
      try {
        removed = pruneBackups(cfg.dir, deps.config().keepDays, r.name, r.at);
      } catch (err) {
        logger.warn('backup_prune_failed', { errorName: errorName(err) });
      }
      logger.info('backup_done', { name: r.name, sizeBytes: r.sizeBytes, files: r.manifest.files.map((f) => f.name), removed });
      deps.audit?.admin({ actor, action: 'backup.run', target: null, detail: { name: r.name, sizeBytes: r.sizeBytes, removed }, outcome: 'ok' });
      return;
    }
    last = { at: r.at, ok: false, name: null, sizeBytes: null, error: r.error };
    logger.warn('backup_failed', { error: r.error, step: r.step });
    try {
      store.alerts.insert({ at: clock.now(), kind: 'backup_failed', vmId: null, subAccountId: null, source: null, detail: { error: r.error, step: r.step } });
    } catch (err) {
      logger.error('backup_alert_failed', { errorName: errorName(err) });
    }
    deps.audit?.admin({ actor, action: 'backup.run', target: null, detail: { step: r.step }, outcome: r.error });
  };

  const begin = (actor: { id: number; username: string } | null): Promise<BackupResult> => {
    const cfg = deps.config();
    const at = clock.now();
    const p = (async (): Promise<BackupResult> => {
      const r = await runBackup({
        dataDir: deps.dataDir,
        backupDir: cfg.dir,
        db: store.db,
        now: at,
        ...(deps.link === undefined ? {} : { link: deps.link }),
        ...(deps.skipAcl === undefined ? {} : { skipAcl: deps.skipAcl }),
        ...(deps.platform === undefined ? {} : { platform: deps.platform }),
        ...(deps.runCommand === undefined ? {} : { runCommand: deps.runCommand }),
        ...(deps.aclPrincipal === undefined ? {} : { aclPrincipal: deps.aclPrincipal }),
        ...(deps.onStep === undefined ? {} : { onStep: deps.onStep }),
      });
      try {
        finish(r, actor, cfg);
      } catch (err) {
        logger.error('internal_error', { what: 'backup.finish', errorName: errorName(err) });
      }
      return r;
    })();
    // 在第一个 await 之前就记下：同步地再调 runNow 时已经是 busy
    running = p;
    void p.finally(() => {
      if (running === p) running = undefined;
    });
    return p;
  };

  return {
    start() {
      if (started || closed) return;
      started = true;
      const dir = deps.config().dir;
      try {
        const removed = cleanTempDirs(dir);
        if (removed.length > 0) logger.info('backup_temp_cleaned', { removed });
      } catch (err) {
        logger.warn('backup_temp_clean_failed', { errorName: errorName(err) });
      }
      last = lastFromDisk(dir);
      schedule();
    },
    runNow(actor) {
      if (running !== undefined || closed) return 'busy';
      return begin(actor);
    },
    status() {
      return { last: last === null ? null : { ...last }, nextAt, running: running !== undefined, dir: deps.config().dir };
    },
    reschedule() {
      schedule();
    },
    async close() {
      closed = true;
      schedule();
      const r = running;
      if (r !== undefined) await r;
    },
  };
}
