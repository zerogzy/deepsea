// 读审计（p2-manager design.md 决策 10「查询」；规格 audit-log「查看审计」）。
//
// - 先按 audit_index 查出要的行，再按行里的 day、fileOffset、length 从 audit/<day>.jsonl 读正文。文件名只由 dayFile 按
//   固定格式生成（day 校验为 YYYY-MM-DD），不拼外来的路径。
// - 读不出（文件被清理、长度不对）或解析不了的，显示为 {corrupt: true, id, at}，页面写"损坏的一行"。
import { open } from 'node:fs/promises';
import type { AuditIndexFilter, AuditIndexRow, Store } from '../store/index.ts';
import type { AuditRecord } from './types.ts';
import { dayFile, parseRecord } from './writer.ts';

export const AUDIT_QUERY_MAX_LIMIT = 200;

export interface CorruptRecord {
  corrupt: true;
  id: number;
  at: string;
}

export type AuditView = AuditRecord | CorruptRecord;

/** 按索引行读出正文；同一个文件只打开一次。 */
export async function readRecords(dir: string, rows: readonly AuditIndexRow[]): Promise<AuditView[]> {
  const byDay = new Map<string, AuditIndexRow[]>();
  for (const r of rows) {
    const list = byDay.get(r.day);
    if (list === undefined) byDay.set(r.day, [r]);
    else list.push(r);
  }
  const out = new Map<number, AuditView>();
  for (const [day, list] of byDay) {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(dayFile(dir, day), 'r');
    } catch {
      fh = null;
    }
    try {
      for (const r of list) {
        let rec: AuditRecord | null = null;
        if (fh !== null) {
          const buf = Buffer.alloc(r.length);
          try {
            const { bytesRead } = await fh.read(buf, 0, r.length, r.fileOffset);
            if (bytesRead === r.length) rec = parseRecord(buf.toString('utf8'));
          } catch {
            rec = null;
          }
        }
        out.set(r.id, rec !== null && rec.id === r.id ? rec : { corrupt: true, id: r.id, at: new Date(r.at).toISOString() });
      }
    } finally {
      await fh?.close();
    }
  }
  return rows.map((r) => out.get(r.id)!);
}

export interface AuditQuery {
  /** 按条件查，id 倒序；limit 已在调用方校验（1 到 AUDIT_QUERY_MAX_LIMIT）。 */
  list(filter: AuditIndexFilter): Promise<AuditView[]>;
  /** 一个会话的消息、缺口和指令，按时间（消息按 seq）排列。 */
  session(vmId: string, sid: string): Promise<AuditView[]>;
}

export function createAuditQuery(o: { dir: string; store: Store }): AuditQuery {
  return {
    list: (filter) => readRecords(o.dir, o.store.auditIndex.query(filter)),
    session: (vmId, sid) => readRecords(o.dir, o.store.auditIndex.session(vmId, sid)),
  };
}
