// 单元测试：管理端的数据库和迁移（p2-manager 任务 4.4，design.md 决策 3）。
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { openStore, StoreVersionError, UniqueError } from '../src/store/index.ts';
import type { NewVm, Store } from '../src/store/index.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../src/store/schema.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

function open(file = path.join(makeTempDir('store'), 'deepsea.db')): Store {
  const s = openStore(file);
  opened.push(s);
  return s;
}

const vm = (id: string, name: string): NewVm => ({
  id,
  name,
  cpuCount: 2,
  memoryMib: 4096,
  diskGib: 32,
  state: 'ready',
  agentTokenHash: `hash-${id}`,
  createdAt: 1,
});

describe('迁移', () => {
  test('空库迁移到最新：user_version 是 SCHEMA_VERSION，表都在，开了 WAL 和外键', () => {
    const s = open();
    expect(s.version).toBe(SCHEMA_VERSION);
    expect((s.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    const tables = (s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of ['admins', 'admin_sessions', 'sub_accounts', 'refresh_tokens', 'vms', 'settings', 'alerts', 'audit_index', 'audit_cursors', 'usage_manager', 'usage_reported', 'usage_counted']) {
      expect(tables).toContain(t);
    }
    expect((s.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal');
    expect((s.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
  });

  test('再打开一次不重复迁移，数据还在', () => {
    const file = path.join(makeTempDir('store'), 'deepsea.db');
    const a = openStore(file);
    a.settings.setMany({ 'audit.retentionDays': 30 });
    a.close();
    const b = open(file);
    expect(b.version).toBe(SCHEMA_VERSION);
    expect(b.settings.all()).toEqual({ 'audit.retentionDays': 30 });
  });

  // 第 1 轮审查 B6 加了第 2 个迁移：已有的数据目录（版本 1）打开时补上 usage_counted，原有数据不动
  test('版本 1 的库打开时补上 usage_counted，原有数据还在', () => {
    const file = path.join(makeTempDir('store'), 'deepsea.db');
    const raw = new DatabaseSync(file);
    raw.exec(MIGRATIONS[0]!);
    raw.exec('PRAGMA user_version = 1');
    raw.exec(`INSERT INTO settings (key, value) VALUES ('audit.retentionDays', '30')`);
    raw.close();
    const s = open(file);
    expect(s.version).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(4);
    expect(s.settings.all()).toEqual({ 'audit.retentionDays': 30 });
    expect(s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_counted'").all()).toHaveLength(1);
  });

  // 第 1 轮审查 B11 加了第 3 个迁移：版本 2 的库打开时 vms 补上 account_key，原有的 VM 为 null
  test('版本 2 的库打开时 vms 补上 account_key，原有的 VM 为 null', () => {
    const file = path.join(makeTempDir('store'), 'deepsea.db');
    const raw = new DatabaseSync(file);
    raw.exec(MIGRATIONS[0]!);
    raw.exec(MIGRATIONS[1]!);
    raw.exec('PRAGMA user_version = 2');
    raw.exec(
      `INSERT INTO vms (id, name, cpu_count, memory_mib, disk_gib, state, created_at) VALUES ('vm-000000000001', 'deepsea-test-a', 1, 1024, 16, 'ready', 1)`,
    );
    raw.close();
    const s = open(file);
    expect(s.version).toBe(SCHEMA_VERSION);
    expect(s.vms.get('vm-000000000001')).toMatchObject({ name: 'deepsea-test-a', accountKey: null });
    s.vms.update('vm-000000000001', { accountKey: 'org\na@b' });
    expect(s.vms.get('vm-000000000001')!.accountKey).toBe('org\na@b');
  });

  // p3b-vm-access 加了第 4 个迁移：版本 3 的库打开时子账号补上最近登录、VM 补上中转端包版本和最近一次升级，原有的为 null
  test('版本 3 的库打开时补上最近登录和中转端版本的列，原有的子账号为 null，之后能写', () => {
    const file = path.join(makeTempDir('store'), 'deepsea.db');
    const raw = new DatabaseSync(file);
    for (const m of MIGRATIONS.slice(0, 3)) raw.exec(m);
    raw.exec('PRAGMA user_version = 3');
    raw.exec(`INSERT INTO sub_accounts (username, username_key, password_hash, disabled, created_at) VALUES ('alice', 'alice', 'h', 0, 1)`);
    raw.close();
    const s = open(file);
    expect(s.version).toBe(SCHEMA_VERSION);
    const alice = s.subAccounts.byUsername('alice')!;
    expect(alice).toMatchObject({ username: 'alice', lastLoginAt: null, lastLoginIp: null });
    s.subAccounts.setLastLogin(alice.id, 1234, '127.0.0.1');
    expect(s.subAccounts.get(alice.id)).toMatchObject({ lastLoginAt: 1234, lastLoginIp: '127.0.0.1' });
    const cols = (s.db.prepare('PRAGMA table_info(vms)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['agent_version', 'upgrade']));
  });

  // 统一审查 F2：design.md Migration Plan「已有的数据目录升级后 agentEntry.allowFrom 没有值时按 any 处理」。
  // 已初始化过的库（有管理员）迁移时写入 any；已有值的不动；还没初始化的空库不写（init 随后写 vm-network）
  test('版本 3 的已初始化库迁移后 agentEntry.allowFrom 为 any，已有的值不动，没有管理员的库不写', () => {
    const setup = (extra: string): string => {
      const file = path.join(makeTempDir('store'), 'deepsea.db');
      const raw = new DatabaseSync(file);
      for (const m of MIGRATIONS.slice(0, 3)) raw.exec(m);
      raw.exec('PRAGMA user_version = 3');
      raw.exec(`INSERT INTO settings (key, value) VALUES ('audit.retentionDays', '30')`);
      raw.exec(extra);
      raw.close();
      return file;
    };
    const admin = `INSERT INTO admins (username, username_key, password_hash, created_at) VALUES ('admin', 'admin', 'h', 1);`;
    const old = open(setup(admin));
    expect(old.settings.all()).toEqual({ 'audit.retentionDays': 30, 'agentEntry.allowFrom': 'any' });

    const kept = open(setup(`${admin} INSERT INTO settings (key, value) VALUES ('agentEntry.allowFrom', '"vm-network"');`));
    expect(kept.settings.all()['agentEntry.allowFrom']).toBe('vm-network');

    const noAdmin = open(setup(''));
    expect(noAdmin.settings.all()).toEqual({ 'audit.retentionDays': 30 });
  });

  test('user_version 比代码新时拒绝打开，库不变', () => {
    const file = path.join(makeTempDir('store'), 'deepsea.db');
    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    raw.close();
    expect(() => openStore(file)).toThrow(StoreVersionError);
    const check = new DatabaseSync(file);
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION + 1);
    expect(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
    check.close();
  });
});

describe('未销毁的 VM 的两个部分唯一索引', () => {
  test('同名的未销毁 VM 插不进去；改成同名也不行', () => {
    const s = open();
    s.vms.insert(vm('vm-000000000001', 'vm-a'));
    expect(() => s.vms.insert(vm('vm-000000000002', 'vm-a'))).toThrow(UniqueError);
    s.vms.insert(vm('vm-000000000003', 'vm-b'));
    expect(() => s.vms.update('vm-000000000003', { name: 'vm-a' })).toThrow(UniqueError);
  });

  test('已销毁的同名 VM 不算', () => {
    const s = open();
    s.vms.insert(vm('vm-000000000001', 'vm-a'));
    s.vms.update('vm-000000000001', { state: 'destroyed', destroyedAt: 2, agentTokenHash: null });
    expect(s.vms.insert(vm('vm-000000000002', 'vm-a')).name).toBe('vm-a');
  });

  test('同一子账号的两台未销毁 VM 插不进去；已销毁的不算', () => {
    const s = open();
    const alice = s.subAccounts.insert({ username: 'alice', passwordHash: 'x', disabled: false, createdAt: 1 });
    s.vms.insert(vm('vm-000000000001', 'vm-a'));
    s.vms.insert(vm('vm-000000000002', 'vm-b'));
    s.vms.update('vm-000000000001', { state: 'assigned', assignedTo: alice.id, assignedUsername: 'alice', assignedAt: 2 });
    expect(() => s.vms.update('vm-000000000002', { state: 'assigned', assignedTo: alice.id })).toThrow(UniqueError);
    expect(s.vms.get('vm-000000000002')!.state).toBe('ready');
    s.vms.update('vm-000000000001', { state: 'destroyed', destroyedAt: 3 });
    s.vms.update('vm-000000000002', { state: 'assigned', assignedTo: alice.id, assignedUsername: 'alice', assignedAt: 4 });
    expect(s.vms.get('vm-000000000002')!.assignedTo).toBe(alice.id);
  });
});

describe('各表的读写', () => {
  test('用户名不分大小写唯一；删掉的子账号 ID 不再用', () => {
    const s = open();
    s.admins.insert({ username: 'Admin', passwordHash: 'h', createdAt: 1 });
    expect(() => s.admins.insert({ username: 'admin', passwordHash: 'h', createdAt: 1 })).toThrow(UniqueError);
    expect(s.admins.byUsername('ADMIN')!.username).toBe('Admin');
    const a = s.subAccounts.insert({ username: 'alice', passwordHash: 'h', disabled: false, createdAt: 1 });
    s.subAccounts.delete(a.id);
    const b = s.subAccounts.insert({ username: 'alice', passwordHash: 'h', disabled: false, createdAt: 2 });
    expect(b.id).toBeGreaterThan(a.id);
  });

  test('删管理员时它的会话一起删；删子账号时记住登录一起删、VM 的分配置空', () => {
    const s = open();
    const admin = s.admins.insert({ username: 'admin', passwordHash: 'h', createdAt: 1 });
    s.adminSessions.insert({ tokenHash: 't1', adminId: admin.id, createdAt: 1, lastUsedAt: 1 });
    s.admins.delete(admin.id);
    expect(s.adminSessions.get('t1')).toBeUndefined();
    const alice = s.subAccounts.insert({ username: 'alice', passwordHash: 'h', disabled: false, createdAt: 1 });
    s.refreshTokens.insert({ tokenHash: 'r1', subAccountId: alice.id, issuedAt: 1, expiresAt: 10, revokedAt: null });
    s.vms.insert(vm('vm-000000000001', 'vm-a'));
    s.vms.update('vm-000000000001', { state: 'assigned', assignedTo: alice.id, assignedUsername: 'alice' });
    s.subAccounts.delete(alice.id);
    expect(s.refreshTokens.get('r1')).toBeUndefined();
    expect(s.vms.get('vm-000000000001')).toMatchObject({ assignedTo: null, assignedUsername: 'alice' });
  });

  test('会话和记住登录：保留指定的一条，其余作废', () => {
    const s = open();
    const admin = s.admins.insert({ username: 'admin', passwordHash: 'h', createdAt: 1 });
    for (const t of ['a', 'b', 'c']) s.adminSessions.insert({ tokenHash: t, adminId: admin.id, createdAt: 1, lastUsedAt: 1 });
    s.adminSessions.deleteForAdmin(admin.id, 'b');
    expect(['a', 'b', 'c'].map((t) => s.adminSessions.get(t) !== undefined)).toEqual([false, true, false]);
    const alice = s.subAccounts.insert({ username: 'alice', passwordHash: 'h', disabled: false, createdAt: 1 });
    for (const t of ['r1', 'r2']) s.refreshTokens.insert({ tokenHash: t, subAccountId: alice.id, issuedAt: 1, expiresAt: 10, revokedAt: null });
    s.refreshTokens.revokeAllFor(alice.id, 5, 'r2');
    expect(s.refreshTokens.get('r1')!.revokedAt).toBe(5);
    expect(s.refreshTokens.get('r2')!.revokedAt).toBeNull();
    s.refreshTokens.revokeAllFor(alice.id, 6);
    expect(s.refreshTokens.get('r2')!.revokedAt).toBe(6);
    expect(s.refreshTokens.deleteExpired(11)).toBe(2);
  });

  test('VM 的 JSON 和布尔字段原样存取；按接入凭据的哈希查', () => {
    const s = open();
    s.vms.insert(vm('vm-000000000001', 'vm-a'));
    s.vms.update('vm-000000000001', {
      providerData: { fakeVmId: 'f1' },
      health: { claudeVersion: null },
      connectors: ['Gmail'],
      seedEjected: true,
      createFailed: 'timeout',
    });
    expect(s.vms.get('vm-000000000001')).toMatchObject({
      providerData: { fakeVmId: 'f1' },
      health: { claudeVersion: null },
      connectors: ['Gmail'],
      seedEjected: true,
      createFailed: 'timeout',
      destroying: false,
    });
    expect(s.vms.byAgentTokenHash('hash-vm-000000000001')!.id).toBe('vm-000000000001');
    s.vms.update('vm-000000000001', { createFailed: null, agentTokenHash: null });
    expect(s.vms.get('vm-000000000001')).toMatchObject({ createFailed: null, agentTokenHash: null });
    expect(s.vms.byAgentTokenHash('hash-vm-000000000001')).toBeUndefined();
  });

  test('事务：抛错时回滚，嵌套的一起回滚', () => {
    const s = open();
    expect(() =>
      s.transaction(() => {
        s.settings.setMany({ a: 1 });
        s.transaction(() => s.settings.setMany({ b: 2 }));
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(s.settings.all()).toEqual({});
    s.transaction(() => s.settings.setMany({ c: [1, 'x'] }));
    expect(s.settings.all()).toEqual({ c: [1, 'x'] });
  });
});
