// 场景测试：manager-backup「每天备份一次管理端的数据」的"用备份能恢复"。
// 依据：openspec/changes/p3b-vm-access/specs/manager-backup/spec.md；design.md 决策 12（恢复：把一份备份的内容放进
// 空的数据目录，serve）。
//
// 第一个管理端用 startTestManager（建子账号、建 VM 并分配、经后台立即备份一次）；把备份目录的内容复制进一个空目录，
// 用它作数据目录直接调 startManager 起第二个（startTestManager 不能指定已有的数据目录；三个入口的端口是设置里的 0，
// 测试管理端 init 时已写成 0）。验证：原管理员能登录第二个的后台；子账号和 VM 记录都在；用第一个的 CA 证书能 TLS
// 连上第二个的使用端入口，原子账号登录成功。
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { BackupResponse } from '../../../src/admin/api-backup.ts';
import { startManager } from '../../../src/app.ts';
import type { ManagerApp } from '../../../src/app.ts';
import { createLogger } from '../../../src/log.ts';
import { createFakeProvider, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { login as accountLogin } from '../../../../packages/client-core/src/account-api.ts';
import { adminHttpTo, MANAGER_TEST_MS, startBackupManager, SUB_PASSWORD, waitForAsync } from './helpers.ts';

/** 两个管理端、一次真实备份、两次 scrypt 登录：比单个管理端的用例更长。 */
const RESTORE_TEST_MS = MANAGER_TEST_MS + 15_000;

let tm: TestManager | undefined;
let second: ManagerApp | undefined;
let restoreRoot: string | undefined;
afterEach(async () => {
  try {
    await second?.close();
  } finally {
    second = undefined;
    if (restoreRoot !== undefined) rmSync(restoreRoot, { recursive: true, force: true });
    restoreRoot = undefined;
    await tm?.stop();
    tm = undefined;
  }
});

it(
  'manager-backup / 每天备份一次管理端的数据 / 用备份能恢复',
  async () => {
    tm = await startBackupManager();
    const subId = await tm.createSubAccount('deepsea-test-restore-sub', SUB_PASSWORD);
    const { vmId } = await tm.createVm('deepsea-test-restore-vm');
    tm.markReady(vmId);
    const assigned = await tm.assign(vmId, subId);
    expect(assigned.status, `assign error=${String(assigned.body?.error)}`).toBe(200);
    const caBefore = tm.ca;
    const adminBefore = tm.store.admins.byUsername(tm.admin.username);
    expect(adminBefore).toBeDefined();

    // 经后台立即备份一次
    const s = await tm.adminSession();
    const run = await s.post('/admin/api/backup/run');
    expect(run.status, `error=${String(run.body?.error)}`).toBe(202);
    let seen: BackupResponse | undefined;
    const done = await waitForAsync(
      async () => {
        seen = (await s.get('/admin/api/backup')).body as BackupResponse;
        return seen?.last !== null && seen?.last !== undefined && !seen.running ? seen : undefined;
      },
      '后台显示备份结束',
      () => `；最后一次 GET：${JSON.stringify(seen)}`,
    );
    expect(done.last?.ok, JSON.stringify(done.last)).toBe(true);
    const backupPath = path.join(tm.dir, 'backups', done.last?.name ?? '');

    // 把备份的内容放进一个空目录
    restoreRoot = makeTempDir('bk-restore');
    const dataDir = path.join(restoreRoot, 'data');
    mkdirSync(dataDir);
    expect(readdirSync(dataDir)).toEqual([]);
    cpSync(backupPath, dataDir, { recursive: true });

    // 用它作数据目录起第二个管理端
    const logLines: string[] = [];
    second = await startManager({ dataDir, logger: createLogger((l) => logLines.push(l)), provider: createFakeProvider() });
    const app = second;
    expect(app.ca).toBe(caBefore);

    // 原来的管理员能登录后台
    const adminLogin = await adminHttpTo(app.admin.port, 'POST', '/admin/api/login', { username: tm.admin.username, password: tm.admin.password });
    expect(adminLogin.status, `admin login error=${String(adminLogin.body?.error)}`).toBe(200);
    const setCookie = [adminLogin.headers['set-cookie'] ?? []].flat().find((c) => c.startsWith('deepsea_admin='));
    expect(setCookie).toBeDefined();
    const cookie = setCookie!.split(';')[0]!;

    // 原来的子账号和 VM 记录都在（数据库里，也经后台看得到）
    expect(app.store.subAccounts.get(subId)?.username).toBe('deepsea-test-restore-sub');
    const vm = app.store.vms.get(vmId);
    expect(vm?.name).toBe('deepsea-test-restore-vm');
    expect(vm?.assignedTo).toBe(subId);
    expect(app.store.admins.byUsername(tm.admin.username)?.id).toBe(adminBefore?.id);
    const subs = await adminHttpTo(app.admin.port, 'GET', '/admin/api/sub-accounts', undefined, cookie);
    expect(subs.status).toBe(200);
    expect(JSON.stringify(subs.body)).toContain('deepsea-test-restore-sub');
    const vms = await adminHttpTo(app.admin.port, 'GET', '/admin/api/vms', undefined, cookie);
    expect(vms.status).toBe(200);
    expect(JSON.stringify(vms.body)).toContain(vmId);

    // 用原来的 CA 证书能 TLS 连上使用端入口，原子账号登录成功
    const r = await accountLogin({ base: `https://localhost:${app.clientEntry.port}/client/api/`, ca: caBefore }, { username: 'deepsea-test-restore-sub', password: SUB_PASSWORD });
    expect(r.ok, JSON.stringify(r.ok ? { ok: true } : r)).toBe(true);
  },
  RESTORE_TEST_MS,
);
