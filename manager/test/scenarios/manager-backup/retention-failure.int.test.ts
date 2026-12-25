// 场景测试：manager-backup「备份的保留」的"超过保留天数的删掉""备份失败时不删旧的"、「备份失败时告警」的
// "备份目录写不进去"（模块这一层：告警、临时目录、status；后台 GET 那一半在 admin-api.int.test.ts）、
// 「备份里的秘密不进日志」的"日志和审计"。
// 依据：openspec/changes/p3b-vm-access/specs/manager-backup/spec.md；design.md 决策 12；
// manager/src/backup/schedule.ts 文件头（成功后 pruneBackups；失败时告警 backup_failed、日志、管理审计 backup.run）。
//
// 直接测 createBackupScheduler：临时数据目录、真 store（看告警）、假时钟、记日志的 logger、记录调用的假 audit。
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { backupName } from '../../../src/backup/run.ts';
import type { BackupStep } from '../../../src/backup/run.ts';
import { nextRunAt } from '../../../src/backup/schedule.ts';
import {
  backupFailedAlerts,
  entries,
  FAKE_FRP_TOKEN,
  formalEntries,
  keyBodyLines,
  leakedSecrets,
  localDaysBefore,
  makeModuleEnv,
  MODULE_TEST_MS,
  mustRunNow,
  placeOldBackup,
  tempEntries,
  utcDay,
  waitLast,
  writeAuditFile,
  writeFrpToken,
} from './helpers.ts';
import type { ModuleEnv } from './helpers.ts';

const ERROR_CATEGORIES = ['no_space', 'permission', 'acl', 'io'];

let env: ModuleEnv | undefined;
afterEach(async () => {
  await env?.dispose();
  env = undefined;
});

/** 到点跑一次（start、把假时钟推到 hour 点），等它结束。返回开始的时刻。 */
async function runAtHour(e: ModuleEnv, s: ReturnType<ModuleEnv['scheduler']>): Promise<number> {
  const at = nextRunAt(e.clock.now(), e.config.hour);
  s.start();
  await e.clock.advanceAsync(at - e.clock.now());
  await waitLast(s, at);
  return at;
}

it(
  'manager-backup / 备份的保留 / 超过保留天数的删掉',
  async () => {
    env = await makeModuleEnv('bk-prune');
    const e = env;
    e.config.keepDays = 14;
    const at = nextRunAt(e.clock.now(), 3);
    // 本地时间同一钟点的 20、15、14 天前和昨天
    const d20 = placeOldBackup(e.backupDir, localDaysBefore(at, 20));
    const d15 = placeOldBackup(e.backupDir, localDaysBefore(at, 15));
    const d14 = placeOldBackup(e.backupDir, localDaysBefore(at, 14));
    const d1 = placeOldBackup(e.backupDir, localDaysBefore(at, 1));
    // 不是正式名字的东西不动
    writeFileSync(path.join(e.backupDir, 'deepsea-test-note.txt'), 'x');

    const s = e.scheduler();
    await runAtHour(e, s);
    const last = s.status().last;
    expect(last?.ok, JSON.stringify(last)).toBe(true);
    const today = backupName(at);
    expect(last?.name).toBe(today);

    const left = formalEntries(e.backupDir);
    expect(left).not.toContain(d20);
    expect(left).not.toContain(d15);
    expect(left).toEqual([d14, d1, today].sort());
    expect(entries(e.backupDir)).toContain('deepsea-test-note.txt');
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 备份的保留 / 备份失败时不删旧的',
  async () => {
    env = await makeModuleEnv('bk-failkeep');
    const e = env;
    e.config.keepDays = 14;
    const at = nextRunAt(e.clock.now(), 3);
    const old = [20, 15, 14, 1].map((d) => placeOldBackup(e.backupDir, localDaysBefore(at, d))).sort();
    expect(formalEntries(e.backupDir)).toEqual(old);
    // 今天的备份在审计那一步失败
    const s = e.scheduler({
      onStep: (step) => {
        if (step === 'audit') throw new Error('deepsea-test: 写审计文件失败');
      },
    });
    await runAtHour(e, s);
    const last = s.status().last;
    expect(last?.ok, JSON.stringify(last)).toBe(false);
    expect(last?.at).toBe(at);
    // 原有的一份都没有少，也没有多出半份
    expect(formalEntries(e.backupDir)).toEqual(old);
    expect(tempEntries(e.backupDir)).toEqual([]);
    expect(backupFailedAlerts(e.store).length).toBe(1);
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 备份失败时告警 / 备份目录写不进去',
  async () => {
    env = await makeModuleEnv('bk-unwritable');
    const e = env;
    // 备份目录的上一级是普通文件：mkdir 必然失败（不靠改权限）
    const blocker = path.join(e.root, 'deepsea-test-blocker');
    writeFileSync(blocker, 'not a directory');
    e.config.dir = path.join(blocker, 'backups');
    writeAuditFile(e.dataDir, utcDay(e.clock.now()));

    const s = e.scheduler();
    const at = await runAtHour(e, s);
    const st = s.status();
    expect(st.last?.ok, JSON.stringify(st.last)).toBe(false);
    expect(st.last?.name).toBeNull();
    expect(st.last?.sizeBytes).toBeNull();
    expect(ERROR_CATEGORIES).toContain(st.last?.error);
    expect(st.dir).toBe(e.config.dir);

    // 告警 backup_failed，带错误类别和失败的那一步
    const alerts = backupFailedAlerts(e.store);
    expect(alerts.length).toBe(1);
    expect(alerts[0]!.resolvedAt).toBeNull();
    expect((alerts[0]!.detail as { error?: unknown }).error).toBe(st.last?.error);
    expect((alerts[0]!.detail as { step?: unknown }).step).toBe('mkdir');

    // 没有留下临时目录（备份目录建不出来；它的上一级、数据目录里也没有）
    expect(tempEntries(e.config.dir)).toEqual([]);
    expect(tempEntries(e.root)).toEqual([]);
    expect(tempEntries(e.dataDir)).toEqual([]);

    // 记一条管理审计 backup.run（到点自动跑的，actor 为 null），outcome 是错误类别
    const runs = e.audit.adminCalls.filter((c) => (c.action as string) === 'backup.run');
    expect(runs.length).toBe(1);
    expect(runs[0]!.actor).toBeNull();
    expect(runs[0]!.outcome).toBe(st.last?.error);

    // 下一次到点照常再备份
    expect(st.nextAt).toBe(nextRunAt(at, 3));
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 备份里的秘密不进日志 / 日志和审计',
  async () => {
    env = await makeModuleEnv('bk-nosecret');
    const e = env;
    writeFrpToken(e.dataDir);
    writeAuditFile(e.dataDir, utcDay(e.clock.now()));
    let failAt: BackupStep | undefined;
    const s = e.scheduler({
      onStep: (step) => {
        if (step === failAt) throw new Error('deepsea-test: 这一步失败');
      },
    });
    const logStart = e.logLines.length;

    // 成功一次
    const ok = await mustRunNow(s);
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    // 失败一次（私钥和 token 都已复制进临时目录之后）
    failAt = 'manifest';
    const bad = await mustRunNow(s);
    expect(bad.ok).toBe(false);

    const logText = e.logLines.slice(logStart).join('\n');
    const auditText = JSON.stringify(e.audit.adminCalls) + JSON.stringify(e.audit.loginCalls);
    const alertText = JSON.stringify(backupFailedAlerts(e.store));
    // 不是空过：两次都有日志、都有审计
    expect(logText).toContain('backup_done');
    expect(logText).toContain('backup_failed');
    expect(e.audit.adminCalls.filter((c) => (c.action as string) === 'backup.run').length).toBe(2);

    const secrets = [...keyBodyLines(e.dataDir), FAKE_FRP_TOKEN];
    expect(secrets.length).toBeGreaterThan(3);
    expect(readFileSync(path.join(e.dataDir, 'frp', 'token'), 'utf8')).toBe(FAKE_FRP_TOKEN);
    expect(leakedSecrets(logText, secrets), '日志').toEqual([]);
    expect(leakedSecrets(auditText, secrets), '审计').toEqual([]);
    expect(leakedSecrets(alertText, secrets), '告警').toEqual([]);
    expect(logText).not.toContain('PRIVATE KEY');
    expect(auditText).not.toContain('PRIVATE KEY');
  },
  MODULE_TEST_MS,
);
