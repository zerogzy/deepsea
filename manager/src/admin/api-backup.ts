// 后台的备份接口（p3b-vm-access design.md 决策 12；规格 manager-backup「在后台看备份和手动备份」）。都要管理员会话，
// 只在后台入口上。
//
// GET  /admin/api/backup      → 200 BackupResponse
// POST /admin/api/backup/run  → 202 {}，在后台跑一次（跑完由 schedule.ts 记管理审计 backup.run，操作者是这个管理员）；
//                               正在备份时回 409 busy，并记一条 outcome 为 busy 的 backup.run。
import type { AuditSink } from '../audit/index.ts';
import type { BackupScheduler } from '../backup/schedule.ts';
import type { Logger } from '../log.ts';
import { apiError } from './http.ts';
import type { Route } from './http.ts';

export interface BackupResponse {
  /** 最近一次；时间是 ISO 字符串。没有时 null。 */
  last: {
    at: string;
    ok: boolean;
    name: string | null;
    sizeBytes: number | null;
    /** 失败的类别（no_space、permission、acl、io），成功时 null。 */
    error: string | null;
  } | null;
  /** 下一次到点的时间，ISO 字符串。 */
  nextAt: string | null;
  running: boolean;
  /** 备份目录（绝对路径）。 */
  dir: string;
}

export interface BackupRoutesDeps {
  backup: BackupScheduler;
  logger: Logger;
  audit?: AuditSink;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export function backupRoutes(deps: BackupRoutesDeps): Route[] {
  const { backup, logger } = deps;
  return [
    {
      method: 'GET',
      pattern: '/admin/api/backup',
      handler: () => {
        const s = backup.status();
        const body: BackupResponse = {
          last:
            s.last === null
              ? null
              : { at: new Date(s.last.at).toISOString(), ok: s.last.ok, name: s.last.name, sizeBytes: s.last.sizeBytes, error: s.last.error },
          nextAt: iso(s.nextAt),
          running: s.running,
          dir: s.dir,
        };
        return { status: 200, body };
      },
    },
    {
      method: 'POST',
      pattern: '/admin/api/backup/run',
      handler: (req) => {
        const actor = { id: req.admin!.adminId, username: req.admin!.username };
        // 在后台跑；跑完由 schedule.ts 记审计。runBackup 不抛错，这个 Promise 不会 reject
        if (backup.runNow(actor) === 'busy') {
          deps.audit?.admin({ actor, action: 'backup.run', target: null, outcome: 'busy' });
          return apiError(409, 'busy');
        }
        logger.info('backup_requested', { by: actor.id });
        return { status: 202, body: {} };
      },
    },
  ];
}
