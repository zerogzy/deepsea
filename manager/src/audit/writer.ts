// 审计的写入（p2-manager design.md 决策 10「写入」；规格 audit-log「审计的存储和保留」）。
//
// - append 同步分配 ID（接着数据库里用过的最大 ID）、组好记录（VM 名、这一刻的子账号、打码），排进一条队列串行写：
//   按记录的 at 选 audit/<UTC 日期>.jsonl，用 'a' 打开的 FileHandle 追加 `JSON.stringify(记录) + '\n'`，追加完成后
//   写一行 audit_index（字节偏移和长度）。只追加，不改已有内容。
// - 启动时 recover：最新那个文件的长度超过索引记到的末尾时，把后面完整的行补进索引；文件末尾没有换行（上次写到一半）时，
//   先追加一个 '\n'。半截行解析不了，不进索引，读的时候不会碰到它。
// - pendingBytes 是排队还没写完的字节数；变化时调 onPending（审计订阅据此发 client_flow 暂停、恢复）。
// - 写失败记 audit_write_failed（只有错误类型名），这一条丢掉，不影响后面的：关掉句柄，下次写之前重新打开、取文件的
//   实际长度，末尾不是换行（写了一半）就先补一个换行（第 1 轮审查 B5）。半截行同样不进索引。
import { mkdirSync, readdirSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import { redactDeep } from './redact.ts';
import type { AuditEntry, AuditRecord, AuditSub, AuditVm } from './types.ts';

export const AUDIT_DIR = 'audit';
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** 毫秒时间戳的 UTC 日期 YYYY-MM-DD。 */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 日期是否是 YYYY-MM-DD 的格式（拼文件名前校验）。 */
export function isDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`));
}

export function dayFile(auditDir: string, day: string): string {
  if (!isDay(day)) throw new Error('bad audit day');
  return path.join(auditDir, `${day}.jsonl`);
}

/** 目录里的审计文件的日期，从早到晚。 */
export function listDays(auditDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(auditDir);
  } catch {
    return [];
  }
  return names
    .map((n) => DAY_FILE.exec(n)?.[1])
    .filter((d): d is string => d !== undefined && isDay(d))
    .sort();
}

export interface AuditWriterDeps {
  /** 审计文件的目录（数据目录下的 audit/）。 */
  dir: string;
  store: Store;
  clock: Clock;
  logger: Logger;
  onPending?: (bytes: number) => void;
  /** 打开审计文件的函数，默认 fs/promises 的 open；单元测试注入会写一半就失败的。 */
  openFile?: (file: string, flags: string) => Promise<FileHandle>;
}

interface Job {
  record: AuditRecord;
  line: string;
  bytes: number;
}

export class AuditWriter {
  readonly #d: AuditWriterDeps;
  #nextId: number;
  #pending = 0;
  #queue: Promise<void> = Promise.resolve();
  #handle: { day: string; fh: FileHandle; size: number } | undefined;
  #closed = false;

  constructor(deps: AuditWriterDeps) {
    this.#d = deps;
    mkdirSync(deps.dir, { recursive: true });
    this.#nextId = deps.store.auditIndex.lastId() + 1;
  }

  /** 启动时恢复（见文件头）。在第一次 append 之前调。 */
  async recover(): Promise<void> {
    const { dir, store, logger } = this.#d;
    const days = listDays(dir);
    const day = days[days.length - 1];
    if (day === undefined) return;
    const file = dayFile(dir, day);
    const end = store.auditIndex.endOf(day);
    const size = (await stat(file)).size;
    if (size <= end) return;
    const fh = await open(file, 'a+');
    try {
      const buf = Buffer.alloc(size - end);
      await fh.read(buf, 0, buf.length, end);
      if (buf[buf.length - 1] !== 0x0a) await fh.appendFile('\n');
      let offset = end;
      let recovered = 0;
      let maxId = 0;
      for (let start = 0; start < buf.length; ) {
        const nl = buf.indexOf(0x0a, start);
        const stop = nl < 0 ? buf.length : nl + 1;
        const line = buf.subarray(start, stop);
        const rec = parseRecord(line.toString('utf8'));
        if (rec !== null && nl >= 0) {
          store.auditIndex.insert(indexRow(rec, day, offset, line.length));
          maxId = Math.max(maxId, rec.id);
          recovered++;
        }
        offset += line.length + (nl < 0 ? 1 : 0);
        start = stop;
      }
      this.#nextId = Math.max(this.#nextId, maxId + 1);
      logger.info('audit_recovered', { day, records: recovered });
    } finally {
      await fh.close();
    }
  }

  /** 排进一条记录，返回它的 ID。 */
  append(entry: AuditEntry): number {
    const id = this.#nextId++;
    if (this.#closed) return id;
    const record = this.#build(id, entry);
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    this.#setPending(this.#pending + bytes);
    const job: Job = { record, line, bytes };
    this.#queue = this.#queue.then(() => this.#write(job));
    return id;
  }

  /** 排队还没写完的字节数。 */
  get pendingBytes(): number {
    return this.#pending;
  }

  /** 等到目前排进去的都写完。 */
  flush(): Promise<void> {
    return this.#queue;
  }

  /** 目前排进去的都写完（不管成败）之后调 fn；审计订阅用它在记录落盘后再存游标。关闭后不再调。 */
  afterQueued(fn: () => void): void {
    if (this.#closed) return;
    this.#queue = this.#queue.then(() => {
      try {
        fn();
      } catch (err) {
        this.#d.logger.error('internal_error', { what: 'audit.afterQueued', errorName: err instanceof Error ? err.name : typeof err });
      }
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue;
    if (this.#handle !== undefined) await this.#handle.fh.close().catch(() => {});
    this.#handle = undefined;
  }

  #setPending(n: number): void {
    this.#pending = n;
    this.#d.onPending?.(n);
  }

  #build(id: number, e: AuditEntry): AuditRecord {
    const { store } = this.#d;
    let vm: AuditVm | null = null;
    let sub: AuditSub | null = null;
    if (e.vmId !== null) {
      const row = store.vms.get(e.vmId);
      vm = { id: e.vmId, name: row?.name ?? e.vmId };
      if (row !== undefined && row.assignedTo !== null && row.state !== 'destroyed') {
        sub = { id: row.assignedTo, name: row.assignedUsername ?? store.subAccounts.get(row.assignedTo)?.username ?? String(row.assignedTo) };
      }
    }
    if (e.sub !== undefined) sub = e.sub;
    return redactDeep({ v: 1, id, at: new Date(e.at).toISOString(), ...e.body, vm, sub } as AuditRecord);
  }

  async #write(job: Job): Promise<void> {
    const { dir, store, logger } = this.#d;
    try {
      const day = job.record.at.slice(0, 10);
      if (this.#handle?.day !== day) {
        if (this.#handle !== undefined) await this.#handle.fh.close().catch(() => {});
        this.#handle = undefined;
        // 'a+'：追加写，也能读最后一个字节
        const fh = await (this.#d.openFile ?? open)(dayFile(dir, day), 'a+');
        try {
          let size = (await fh.stat()).size;
          // 上次写到一半失败（或进程在写的途中停了）时文件末尾不是换行：先补一个，新记录从新的一行开始
          if (size > 0) {
            const last = Buffer.alloc(1);
            await fh.read(last, 0, 1, size - 1);
            if (last[0] !== 0x0a) {
              await fh.appendFile('\n');
              size += 1;
            }
          }
          this.#handle = { day, fh, size };
        } catch (err) {
          await fh.close().catch(() => {});
          throw err;
        }
      }
      const h = this.#handle;
      const offset = h.size;
      await h.fh.appendFile(job.line);
      h.size += job.bytes;
      store.auditIndex.insert(indexRow(job.record, day, offset, job.bytes));
    } catch (err) {
      logger.error('audit_write_failed', { errorName: err instanceof Error ? err.name : typeof err });
      // 可能写了一半：关掉句柄，下次写之前重新打开、按文件的实际长度算偏移（第 1 轮审查 B5）
      if (this.#handle !== undefined) {
        const fh = this.#handle.fh;
        this.#handle = undefined;
        await fh.close().catch(() => {});
      }
    } finally {
      this.#setPending(this.#pending - job.bytes);
    }
  }

  /** 关闭后再 append 的不写（只分配 ID）。 */
  get closed(): boolean {
    return this.#closed;
  }
}

/** 解析一行审计记录；不是带数字 id、字符串 at、cat、kind 的对象时返回 null。 */
export function parseRecord(line: string): AuditRecord | null {
  try {
    const r = JSON.parse(line) as Partial<AuditRecord>;
    if (typeof r !== 'object' || r === null || typeof r.id !== 'number' || typeof r.at !== 'string' || typeof r.cat !== 'string' || typeof r.kind !== 'string') return null;
    return r as AuditRecord;
  } catch {
    return null;
  }
}

function indexRow(r: AuditRecord, day: string, fileOffset: number, length: number) {
  const sid = 'sid' in r && typeof r.sid === 'string' ? r.sid : null;
  const seq = 'seq' in r && typeof r.seq === 'number' ? r.seq : null;
  return {
    id: r.id,
    at: Date.parse(r.at),
    day,
    category: r.cat,
    kind: r.kind,
    subAccountId: r.sub?.id ?? null,
    subAccountName: r.sub?.name ?? null,
    vmId: r.vm?.id ?? null,
    vmName: r.vm?.name ?? null,
    sid,
    seq,
    fileOffset,
    length,
  };
}
