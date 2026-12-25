// 场景测试：manager-backup「每天备份一次管理端的数据」（除「用备份能恢复」，见 restore.int.test.ts）、
// 「备份里的秘密不进日志」的"清单里没有内容"。
// 依据：openspec/changes/p3b-vm-access/specs/manager-backup/spec.md；design.md 决策 12；
// manager/src/backup/run.ts、schedule.ts 文件头的接口约定。
//
// 直接测模块（createBackupScheduler、runBackup 经 scheduler 跑）：临时数据目录（initDataDir）、真 store、假时钟、
// 记日志的 logger、记录调用的假 audit。到点时刻用 nextRunAt(clock.now(), hour) 算（本地时区未知）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { backupName, BACKUP_NAME_RE, MANIFEST_FILE } from '../../../src/backup/run.ts';
import type { BackupResult, BackupStep } from '../../../src/backup/run.ts';
import { nextRunAt } from '../../../src/backup/schedule.ts';
import { DB_FILE } from '../../../src/data-dir.ts';
import { openStore } from '../../../src/store/index.ts';
import {
  CERT_FILES,
  createGate,
  DAY_MS,
  entries,
  FAKE_FRP_TOKEN,
  formalEntries,
  holdAt,
  keyBodyLines,
  leakedSecrets,
  makeModuleEnv,
  MODULE_TEST_MS,
  mustRunNow,
  readManifest,
  sha256,
  tempEntries,
  utcDay,
  waitFor,
  waitLast,
  writeAuditFile,
  writeFrpToken,
} from './helpers.ts';
import type { ModuleEnv } from './helpers.ts';

let env: ModuleEnv | undefined;
afterEach(async () => {
  await env?.dispose();
  env = undefined;
});

it(
  'manager-backup / 每天备份一次管理端的数据 / 到点备份',
  async () => {
    env = await makeModuleEnv('bk-due');
    const e = env;
    const at = nextRunAt(e.clock.now(), 3);
    // 审计文件：备份那一刻的 UTC 今天（复制）和 10 天前（硬链接或复制）
    const auditToday = writeAuditFile(e.dataDir, utcDay(at));
    const auditOld = writeAuditFile(e.dataDir, utcDay(at - 10 * DAY_MS));
    const s = e.scheduler();
    s.start();
    expect(s.status().nextAt).toBe(at);
    expect(formalEntries(e.backupDir)).toEqual([]);

    await e.clock.advanceAsync(at - e.clock.now());
    const last = await waitLast(s, at);
    expect(last.ok, JSON.stringify(last)).toBe(true);

    const name = backupName(at);
    expect(last.name).toBe(name);
    expect(formalEntries(e.backupDir)).toEqual([name]);
    expect(tempEntries(e.backupDir)).toEqual([]);
    const dir = path.join(e.backupDir, name);

    // 数据库、六个证书和私钥、审计文件、清单
    for (const f of [DB_FILE, ...CERT_FILES, MANIFEST_FILE]) expect(existsSync(path.join(dir, f)), f).toBe(true);
    // 数据库副本不留 -wal、-shm（run.ts：改成 DELETE 日志模式）
    expect(existsSync(path.join(dir, `${DB_FILE}-wal`))).toBe(false);
    expect(existsSync(path.join(dir, `${DB_FILE}-shm`))).toBe(false);
    expect(readFileSync(path.join(dir, 'audit', `${utcDay(at)}.jsonl`), 'utf8')).toBe(auditToday);
    expect(readFileSync(path.join(dir, 'audit', `${utcDay(at - 10 * DAY_MS)}.jsonl`), 'utf8')).toBe(auditOld);
    for (const f of CERT_FILES) expect(readFileSync(path.join(dir, f)).equals(readFileSync(path.join(e.dataDir, f))), f).toBe(true);

    // 清单：每个文件的大小和 SHA-256 和实际内容相符；列全了备份里的文件
    const { manifest } = readManifest(dir);
    expect(manifest.name).toBe(name);
    expect(Date.parse(manifest.at)).toBe(at);
    expect(manifest.dbUserVersion).toBe(e.store.version);
    const names = manifest.files.map((f) => f.name);
    expect(names).toEqual([...names].sort());
    for (const f of [DB_FILE, ...CERT_FILES, `audit/${utcDay(at)}.jsonl`, `audit/${utcDay(at - 10 * DAY_MS)}.jsonl`]) expect(names, f).toContain(f);
    for (const f of manifest.files) {
      const content = readFileSync(path.join(dir, ...f.name.split('/')));
      expect(f.size, f.name).toBe(content.length);
      expect(f.sha256, f.name).toBe(sha256(content));
    }
    // 下一次排到明天同一钟点
    expect(s.status().nextAt).toBe(nextRunAt(at, 3));
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 每天备份一次管理端的数据 / 数据库副本是一致的',
  async () => {
    env = await makeModuleEnv('bk-consistent');
    const e = env;
    const now = e.clock.now();
    const before = e.store.subAccounts.insert({ username: 'deepsea-test-before', passwordHash: 'x', disabled: false, createdAt: now });
    // 备份进行的同时一直有写入：子账号登录（记住登录的凭据）、新的子账号；database 那一步开始时也写一次
    let writing = true;
    let n = 0;
    const writer = (async () => {
      while (writing) {
        e.store.refreshTokens.insert({ tokenHash: `deepsea-test-rt-${n}`, subAccountId: before.id, issuedAt: now, expiresAt: now + DAY_MS, revokedAt: null });
        if (n % 5 === 0) e.store.subAccounts.insert({ username: `deepsea-test-during-${n}`, passwordHash: 'x', disabled: false, createdAt: now });
        n++;
        await new Promise((r) => setImmediate(r));
      }
    })();
    const seen: BackupStep[] = [];
    const s = e.scheduler({
      onStep: (step) => {
        seen.push(step);
        if (step === 'database') e.store.subAccounts.insert({ username: 'deepsea-test-at-db-step', passwordHash: 'x', disabled: false, createdAt: now });
      },
    });
    const r = await mustRunNow(s).finally(() => {
      writing = false;
      return writer;
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(seen).toContain('database');
    expect(n, '备份期间应该有写入').toBeGreaterThan(0);

    const dbInBackup = path.join(r.path, DB_FILE);
    // 直接打开备份里的文件做完整性检查（只读，不改备份）
    const raw = new DatabaseSync(dbInBackup, { readOnly: true });
    try {
      expect(raw.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    } finally {
      raw.close();
    }
    // 用 openStore 打开一份拷贝：备份开始之前建好的子账号在
    const copyDir = path.join(e.root, 'copy');
    mkdirSync(copyDir);
    const copy = path.join(copyDir, DB_FILE);
    copyFileSync(dbInBackup, copy);
    const restored = openStore(copy);
    try {
      expect(restored.subAccounts.byUsername('deepsea-test-before')?.id).toBe(before.id);
    } finally {
      restored.close();
    }
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 每天备份一次管理端的数据 / 有 frp token 时',
  async () => {
    env = await makeModuleEnv('bk-frp');
    const e = env;
    writeFrpToken(e.dataDir);
    const r = await mustRunNow(e.scheduler());
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    const inBackup = path.join(r.path, 'frp', 'token');
    expect(existsSync(inBackup)).toBe(true);
    expect(readFileSync(inBackup).equals(readFileSync(path.join(e.dataDir, 'frp', 'token')))).toBe(true);
    expect(readFileSync(inBackup, 'utf8')).toBe(FAKE_FRP_TOKEN);
    const entry = r.manifest.files.find((f) => f.name === 'frp/token');
    expect(entry).toEqual({ name: 'frp/token', size: Buffer.byteLength(FAKE_FRP_TOKEN), sha256: sha256(Buffer.from(FAKE_FRP_TOKEN)) });
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 每天备份一次管理端的数据 / 审计文件建不了硬链接',
  async () => {
    env = await makeModuleEnv('bk-nolink');
    const e = env;
    const now = e.clock.now();
    // 10 天前的文件不会再变，是要建硬链接的那种；今天的是复制
    const oldDay = utcDay(now - 10 * DAY_MS);
    const oldText = writeAuditFile(e.dataDir, oldDay);
    const todayText = writeAuditFile(e.dataDir, utcDay(now));
    const linkCalls: Array<[string, string]> = [];
    const link = (existing: string, created: string): void => {
      linkCalls.push([existing, created]);
      const err = new Error('EXDEV: cross-device link not permitted (deepsea-test)') as NodeJS.ErrnoException;
      err.code = 'EXDEV';
      throw err;
    };
    const r = await mustRunNow(e.scheduler({ link }));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    expect(linkCalls.length, '较早的审计文件应该先试硬链接').toBeGreaterThan(0);
    expect(readFileSync(path.join(r.path, 'audit', `${oldDay}.jsonl`), 'utf8')).toBe(oldText);
    expect(readFileSync(path.join(r.path, 'audit', `${utcDay(now)}.jsonl`), 'utf8')).toBe(todayText);
    expect(r.manifest.files.map((f) => f.name)).toContain(`audit/${oldDay}.jsonl`);
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 每天备份一次管理端的数据 / 审计文件建不了硬链接（对照：同一个卷上较早的审计文件是硬链接）',
  async () => {
    env = await makeModuleEnv('bk-link');
    const e = env;
    const oldDay = utcDay(e.clock.now() - 10 * DAY_MS);
    const oldText = writeAuditFile(e.dataDir, oldDay);
    const r = await mustRunNow(e.scheduler());
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    const src = statSync(path.join(e.dataDir, 'audit', `${oldDay}.jsonl`), { bigint: true });
    const dst = statSync(path.join(r.path, 'audit', `${oldDay}.jsonl`), { bigint: true });
    expect(dst.ino).toBe(src.ino);
    expect(src.nlink).toBeGreaterThan(1n);
    expect(readFileSync(path.join(r.path, 'audit', `${oldDay}.jsonl`), 'utf8')).toBe(oldText);
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 每天备份一次管理端的数据 / 中途停掉不留半份',
  async () => {
    env = await makeModuleEnv('bk-half');
    const e = env;
    writeAuditFile(e.dataDir, utcDay(e.clock.now()));
    // 写到一半（数据库、证书、审计都写完，清单之前）挂住
    const gate = createGate();
    const seen: BackupStep[] = [];
    const s = e.scheduler({ onStep: holdAt('manifest', gate, seen) });
    const run = mustRunNow(s);
    let r: BackupResult | undefined;
    try {
      await gate.reached;
      expect(seen).toContain('database');
      expect(s.status().running).toBe(true);
      // 这时只有临时名字的目录，没有正式名字的
      expect(formalEntries(e.backupDir)).toEqual([]);
      expect(tempEntries(e.backupDir).length).toBe(1);
      expect(entries(e.backupDir).filter((n) => BACKUP_NAME_RE.test(n))).toEqual([]);
    } finally {
      // 放行方式：让这一步抛错（模拟没写完就停了），无论上面断言成败都要让它结束
      gate.fail();
      r = await run;
    }
    expect(r?.ok).toBe(false);
    expect(formalEntries(e.backupDir)).toEqual([]);

    // 上次进程被杀留下的临时目录（里面有半份内容）：下次启动（新的 scheduler start）后被清掉
    const leftover = path.join(e.backupDir, `.tmp-${backupName(e.clock.now() - DAY_MS)}-0123abcd`);
    mkdirSync(path.join(leftover, 'audit'), { recursive: true });
    writeFileSync(path.join(leftover, DB_FILE), 'half');
    const next = e.scheduler();
    next.start();
    await waitFor(() => (tempEntries(e.backupDir).length === 0 ? true : undefined), '启动后临时目录被清掉', () => `；现有：${entries(e.backupDir).join(', ')}`);
    expect(formalEntries(e.backupDir)).toEqual([]);
  },
  MODULE_TEST_MS,
);

it(
  'manager-backup / 备份里的秘密不进日志 / 清单里没有内容',
  async () => {
    env = await makeModuleEnv('bk-manifest');
    const e = env;
    writeFrpToken(e.dataDir);
    writeAuditFile(e.dataDir, utcDay(e.clock.now()));
    const r = await mustRunNow(e.scheduler());
    expect(r.ok, JSON.stringify(r)).toBe(true);
    if (!r.ok) return;
    const { text, manifest } = readManifest(r.path);
    // 每一项只有名字、大小和 SHA-256
    expect(manifest.files.length).toBeGreaterThan(0);
    for (const f of manifest.files) expect(Object.keys(f).sort(), f.name).toEqual(['name', 'sha256', 'size']);
    // 顶层只有时间、名字、数据库版本、版本号和文件列表
    for (const k of Object.keys(manifest)) expect(['version', 'at', 'name', 'dbUserVersion', 'files'], k).toContain(k);
    // 原文里没有私钥正文的任何一行、没有 frp token
    const secrets = [...keyBodyLines(e.dataDir), FAKE_FRP_TOKEN];
    expect(secrets.length).toBeGreaterThan(3);
    expect(leakedSecrets(text, secrets)).toEqual([]);
    // 也没有审计文件、证书的正文
    expect(text).not.toContain('deepsea-test-');
    expect(text).not.toContain('BEGIN');
  },
  MODULE_TEST_MS,
);
