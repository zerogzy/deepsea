// 场景测试：manager-backup「在后台看备份和手动备份」三个场景、「备份的保留」的"保留天数不合规"、
// 「备份失败时告警」的"备份目录写不进去"（经后台：告警列表、GET /admin/api/backup）。
// 依据：openspec/changes/p3b-vm-access/specs/manager-backup/spec.md；design.md 决策 12；
// manager/src/admin/api-backup.ts 文件头（GET 回 BackupResponse，POST run 回 202，正在备份时 409 busy）。
//
// 经 startTestManager 和后台 API。接线约定见 helpers.ts 文件头。
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { BackupResponse } from '../../../src/admin/api-backup.ts';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { BACKUP_NAME_RE } from '../../../src/backup/run.ts';
import { nextRunAt } from '../../../src/backup/schedule.ts';
import { createFakeClock, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { auditRecords } from '../audit-log/helpers.ts';
import { createGate, formalEntries, holdAt, MANAGER_TEST_MS, startBackupManager, tempEntries, waitForAsync } from './helpers.ts';

let tm: TestManager | undefined;
const extraDirs: string[] = [];
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
  for (const d of extraDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function getBackup(s: AdminClient): Promise<BackupResponse> {
  const res = await s.get('/admin/api/backup');
  expect(res.status, `GET /admin/api/backup（error=${String(res.body?.error)}）`).toBe(200);
  return res.body as BackupResponse;
}

/** 轮询 GET /admin/api/backup，直到最近一次有结果、不在跑了。 */
function waitDone(s: AdminClient): Promise<BackupResponse> {
  let seen: BackupResponse | undefined;
  return waitForAsync(
    async () => {
      seen = await getBackup(s);
      return seen.last !== null && !seen.running ? seen : undefined;
    },
    '后台显示备份结束',
    () => `；最后一次 GET：${JSON.stringify(seen)}`,
  );
}

function expectBadSetting(res: AdminHttpResponse, field: string): void {
  expect(res.status, field).toBe(400);
  expect(res.body?.error, field).toBe('bad_setting');
  expect(res.body?.field, field).toBe(field);
  expect(res.body?.message, field).toBe(ERROR_MESSAGES.bad_setting);
}

it(
  'manager-backup / 备份的保留 / 保留天数不合规',
  async () => {
    tm = await startBackupManager();
    const s = await tm.adminSession();
    const before = (await s.get('/admin/api/settings')).body.settings;
    expectBadSetting(await s.put('/admin/api/settings', { 'backup.keepDays': 0 }), 'backup.keepDays');
    // 上限 365 之外、不是整数的也不收
    expectBadSetting(await s.put('/admin/api/settings', { 'backup.keepDays': 366 }), 'backup.keepDays');
    expectBadSetting(await s.put('/admin/api/settings', { 'backup.keepDays': 1.5 }), 'backup.keepDays');
    expect((await s.get('/admin/api/settings')).body.settings).toEqual(before);
    // 合规的边界值收下
    const ok = await s.put('/admin/api/settings', { 'backup.keepDays': 1 });
    expect(ok.status, `error=${String(ok.body?.error)}`).toBe(200);
    expect((await s.get('/admin/api/settings')).body.settings['backup.keepDays']).toBe(1);
  },
  MANAGER_TEST_MS,
);

it(
  'manager-backup / 在后台看备份和手动备份 / 立即备份',
  async () => {
    tm = await startBackupManager();
    const s = await tm.adminSession();
    const backupDir = path.join(tm.dir, 'backups');
    const initial = await getBackup(s);
    expect(initial.last).toBeNull();
    expect(initial.running).toBe(false);
    expect(initial.dir).toBe(backupDir);
    expect(typeof initial.nextAt).toBe('string');
    expect(formalEntries(backupDir)).toEqual([]);

    const run = await s.post('/admin/api/backup/run');
    expect(run.status, `error=${String(run.body?.error)}`).toBe(202);
    const done = await waitDone(s);
    expect(done.last?.ok, JSON.stringify(done.last)).toBe(true);
    expect(done.last?.error).toBeNull();
    expect(done.last?.sizeBytes).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(done.last?.at ?? ''))).toBe(false);
    // 备份目录下多出一份
    const name = done.last?.name ?? '';
    expect(name).toMatch(BACKUP_NAME_RE);
    expect(formalEntries(backupDir)).toEqual([name]);

    // 审计：操作者 admin、动作 backup.run
    const adminId = tm.store.admins.byUsername('admin')?.id;
    const recs = await auditRecords(tm);
    const runs = recs.filter((r) => r.cat === 'admin' && r.action === 'backup.run');
    expect(runs.length, JSON.stringify(recs.map((r) => r.action ?? r.kind))).toBe(1);
    expect(runs[0]!.actor).toEqual({ id: adminId, username: 'admin' });
    expect(runs[0]!.outcome).toBe('ok');
  },
  MANAGER_TEST_MS,
);

it(
  'manager-backup / 在后台看备份和手动备份 / 正在备份',
  async () => {
    const gate = createGate();
    tm = await startBackupManager({ backup: { onStep: holdAt('database', gate) } });
    const s = await tm.adminSession();
    const first = await s.post('/admin/api/backup/run');
    expect(first.status).toBe(202);
    try {
      await gate.reached;
      expect((await getBackup(s)).running).toBe(true);
      const second = await s.post('/admin/api/backup/run');
      expect(second.status).toBe(409);
      expect(second.body?.error).toBe('busy');
    } finally {
      // 不管断言成败都放行，管理端关掉时要等这次跑完
      gate.release();
    }
    const done = await waitDone(s);
    expect(done.last?.ok, JSON.stringify(done.last)).toBe(true);
    expect(formalEntries(path.join(tm.dir, 'backups')).length).toBe(1);
  },
  MANAGER_TEST_MS,
);

it(
  'manager-backup / 在后台看备份和手动备份 / 没登录',
  async () => {
    tm = await startBackupManager();
    const get = await tm.adminRequest('GET', '/admin/api/backup');
    expect(get.status).toBe(401);
    // 立即备份也一样，而且不会真的去备份
    const post = await tm.adminRequest('POST', '/admin/api/backup/run');
    expect(post.status).toBe(401);
    expect(formalEntries(path.join(tm.dir, 'backups'))).toEqual([]);
    expect(backupRunningOrLast(tm)).toBe('idle');
  },
  MANAGER_TEST_MS,
);

/** 进程内看一眼：没在跑、也没有最近一次。 */
function backupRunningOrLast(m: TestManager): string {
  const b = (m.app as unknown as { backup?: { status(): { running: boolean; last: unknown } } }).backup;
  if (b === undefined) throw new Error('tm.app.backup 不存在：备份还没有接进 startManager');
  const st = b.status();
  return st.running ? 'running' : st.last !== null ? 'has_last' : 'idle';
}

it(
  'manager-backup / 备份失败时告警 / 备份目录写不进去（经后台：告警列表和 GET /admin/api/backup）',
  async () => {
    const clock = createFakeClock();
    tm = await startBackupManager({ clock });
    // 备份目录的上一级是普通文件：mkdir 必然失败（不靠改权限）
    const root = makeTempDir('bk-blocker');
    extraDirs.push(root);
    const blocker = path.join(root, 'deepsea-test-blocker');
    writeFileSync(blocker, 'not a directory');
    const dir = path.join(blocker, 'backups');
    const s1 = await tm.adminSession();
    const put = await s1.put('/admin/api/settings', { 'backup.dir': dir });
    expect(put.status, `error=${String(put.body?.error)} field=${String(put.body?.field)}`).toBe(200);

    // 到设置的钟点（默认 3 点，本地时间）
    const at = nextRunAt(clock.now(), 3);
    await clock.advanceAsync(at - clock.now());
    // 时钟推过了几十个小时，后台会话可能已过期：重新登录
    const s = await tm.adminSession();
    const done = await waitDone(s);
    expect(done.last?.ok, JSON.stringify(done.last)).toBe(false);
    expect(Date.parse(done.last?.at ?? '')).toBe(at);
    expect(typeof done.last?.error).toBe('string');
    expect(done.last?.error).not.toBe('');
    expect(['no_space', 'permission', 'acl', 'io']).toContain(done.last?.error);
    expect(done.dir).toBe(dir);
    // 下一次照常排上
    expect(Date.parse(done.nextAt ?? '')).toBe(nextRunAt(at, 3));

    const alerts = await s.get('/admin/api/alerts');
    expect(alerts.status).toBe(200);
    const failed = (alerts.body.alerts as Array<Record<string, any>>).filter((a) => a.kind === 'backup_failed');
    expect(failed.length, JSON.stringify(alerts.body.alerts)).toBe(1);
    // 没有留下临时目录
    expect(tempEntries(dir)).toEqual([]);
    expect(tempEntries(root)).toEqual([]);
    expect(tempEntries(tm.dir)).toEqual([]);
    expect(tempEntries(path.join(tm.dir, 'backups'))).toEqual([]);
  },
  MANAGER_TEST_MS,
);

it(
  '改了备份的钟点立即生效：不重启，GET /admin/api/backup 的下一次时间按新的钟点排',
  async () => {
    const clock = createFakeClock();
    tm = await startBackupManager({ clock });
    const s = await tm.adminSession();
    const before = await getBackup(s);
    expect(Date.parse(before.nextAt ?? ''), '前提：默认 3 点').toBe(nextRunAt(clock.now(), 3));
    // 换一个和默认不同、离现在也不同的钟点
    const hour = 17;
    const put = await s.put('/admin/api/settings', { 'backup.hour': hour });
    expect(put.status, `error=${String(put.body?.error)}`).toBe(200);
    expect(put.body.restartRequired).toBe(false);
    const after = await getBackup(s);
    expect(Date.parse(after.nextAt ?? '')).toBe(nextRunAt(clock.now(), hour));
    expect(after.nextAt).not.toBe(before.nextAt);
  },
  MANAGER_TEST_MS,
);
