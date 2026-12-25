// 管理端的数据库（p2-manager design.md 决策 3）：node:sqlite 的 DatabaseSync，文件 deepsea.db。
//
// - 打开时开 journal_mode=WAL、foreign_keys=ON、busy_timeout=5000，按 PRAGMA user_version 在一个事务里补上
//   schema.ts 里缺的迁移；数据库的版本比代码新时抛 StoreVersionError（serve 以退出码 2 结束）。
// - 时间都存成毫秒时间戳（INTEGER），由调用方按注入的时钟给出。
// - 凭据只存整串的 SHA-256（hex），原文不进数据库；密码只存 scrypt 哈希（accounts/password.ts）。
// - 这里只有表的读写，不做业务校验（用户名格式、状态转换等由上层做）。本组（第 4 组）先给出管理员、后台会话、
//   子账号、记住登录、VM 和设置的读写；告警的读写在第 12 组加；审计、用量的读写在各自的组里加。
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.ts';

export class StoreVersionError extends Error {
  override name = 'StoreVersionError';
}

export interface AdminRow {
  id: number;
  username: string;
  passwordHash: string;
  createdAt: number;
}

export interface AdminSessionRow {
  tokenHash: string;
  adminId: number;
  createdAt: number;
  lastUsedAt: number;
}

export interface SubAccountRow {
  id: number;
  username: string;
  passwordHash: string;
  disabled: boolean;
  createdAt: number;
  /** 最近一次登录成功的时间和来源地址（p3b-vm-access 决策 8）；没登录过为 null。 */
  lastLoginAt: number | null;
  lastLoginIp: string | null;
}

export interface RefreshTokenRow {
  tokenHash: string;
  subAccountId: number;
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

/** VM 的状态（vm-lifecycle）。 */
export type VmState = 'creating' | 'awaiting_auth' | 'ready' | 'assigned' | 'destroyed';

/** 建 VM 失败的原因：接口报错，或 15 分钟内中转端没连上。 */
export type VmCreateFailed = 'provider_error' | 'timeout';

export interface VmRow {
  /** `vm-` 加 12 个小写十六进制字符。 */
  id: string;
  name: string;
  cpuCount: number;
  memoryMib: number;
  diskGib: number;
  state: VmState;
  createFailed: VmCreateFailed | null;
  destroying: boolean;
  /** 销毁时清空。 */
  agentTokenHash: string | null;
  /** 建 VM 的接口返回的数据（JSON），原样存取。 */
  providerData: unknown;
  assignedTo: number | null;
  assignedUsername: string | null;
  createdAt: number;
  assignedAt: number | null;
  destroyedAt: number | null;
  lastSeenAt: number | null;
  seedEjected: boolean;
  /** agent.health 的结果（JSON），原样存取。 */
  health: unknown;
  healthAt: number | null;
  loginInvalid: boolean;
  duplicateAccount: boolean;
  /** 最近一次看到的 claude.ai 连接器名字（JSON 数组），没有时为 null。 */
  connectors: string[] | null;
  /** 查重复账号用的账号键（agent-ops/health.ts 的 accountKey）；取不到 auth 时沿用上次的，没有时为 null。 */
  accountKey: string | null;
  /** 中转端最近一次报的版本（p3b-vm-access 决策 9），只用来显示和决定要不要升级。 */
  agentVersion: string | null;
  /** 最近一次升级（upgrade/upgrader.ts 的 UpgradeRecord，JSON），没升级过为 null。 */
  upgrade: unknown;
}

/**
 * 告警的种类：登录失效、接了 claude.ai 连接器、重复账号（决策 13），订阅凭据外泄（决策 11，第 13 组）；
 * P3b 的镜像构建失败、网络安装失败（p3b-vm-access 决策 3）。
 */
export type AlertKind =
  /** 备份失败（p3b-vm-access 决策 12）：detail 是 {error（类别）, step}。 */
  | 'backup_failed'
  /** 对同一目标版本连续 3 次升级失败（p3b-vm-access 决策 9）：detail 是 {target, reason}。每个目标版本一次。 */
  | 'upgrade_failed'
  | 'login_invalid'
  | 'connectors'
  | 'duplicate_account'
  | 'credential_leak'
  | 'image_build_failed'
  | 'network_failed'
  | 'vm_stopped_repeatedly'
  | 'vm_missing'
  | 'vm_orphan'
  | 'agent_entry_no_vm_network'
  | 'frpc_invalid';

export interface AlertRow {
  id: number;
  at: number;
  kind: AlertKind;
  vmId: string | null;
  subAccountId: number | null;
  /** 外泄告警的来源（chat、exec、file、download）；其他种类为 null。 */
  source: string | null;
  /** 附带的信息（JSON），按种类不同：连接器名字、重复的另一台 VM 等。不放凭据。 */
  detail: unknown;
  resolvedAt: number | null;
}

export type NewAlert = Omit<AlertRow, 'id' | 'resolvedAt'>;

/** 审计的检索信息（决策 10）：正文在 audit/<day>.jsonl 的 fileOffset 处，长 length 字节（含换行）。 */
export interface AuditIndexRow {
  id: number;
  at: number;
  /** UTC 日期 YYYY-MM-DD。 */
  day: string;
  category: string;
  kind: string;
  subAccountId: number | null;
  subAccountName: string | null;
  vmId: string | null;
  vmName: string | null;
  sid: string | null;
  seq: number | null;
  fileOffset: number;
  length: number;
}

export interface AuditIndexFilter {
  subAccountId?: number;
  vmId?: string;
  category?: string;
  /** at 不早于 from（毫秒）。 */
  from?: number;
  /** at 早于 to（毫秒）。 */
  to?: number;
  /** id 小于 before（分页）。 */
  before?: number;
  limit: number;
}

/** 四类 token 和美元（用量的一格；costUsd 为 null 表示没有价格）。 */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
}

/** 管理端自己统计的一格（决策 14）：没分配时 subAccountId 为 0。 */
export interface UsageManagerRow extends UsageTotals {
  day: string;
  subAccountId: number;
  vmId: string;
  model: string;
}

/** 中转端上报的一格。 */
export interface UsageReportedRow extends UsageTotals {
  vmId: string;
  day: string;
  model: string;
  reportedAt: number;
}

/** 用量的筛选：日期含两端（YYYY-MM-DD）。 */
export interface UsageFilter {
  fromDay?: string;
  toDay?: string;
  vmId?: string;
  model?: string;
}

/** 新建 VM 时给出的字段；其余取默认值（布尔为 false，createFailed、时间和 JSON 为 null）。 */
export type NewVm = Pick<VmRow, 'id' | 'name' | 'cpuCount' | 'memoryMib' | 'diskGib' | 'state' | 'agentTokenHash' | 'createdAt'>;

/** 可以改的 VM 字段。 */
export type VmPatch = Partial<Omit<VmRow, 'id' | 'createdAt'>>;

export interface Store {
  /** 底层连接，只给本目录里的读写模块和测试用。 */
  readonly db: DatabaseSync;
  /** 打开时的 user_version（迁移之后）。 */
  readonly version: number;
  /** 在一个事务里执行 fn；fn 抛错时回滚并原样抛出。 */
  transaction<T>(fn: () => T): T;
  close(): void;

  admins: {
    /** 用户名的比较键（转小写）由这里算。用户名已存在（不分大小写）时抛 UniqueError。 */
    insert(row: Omit<AdminRow, 'id'>): AdminRow;
    get(id: number): AdminRow | undefined;
    byUsername(username: string): AdminRow | undefined;
    list(): AdminRow[];
    count(): number;
    setPassword(id: number, passwordHash: string): void;
    delete(id: number): void;
  };
  adminSessions: {
    insert(row: AdminSessionRow): void;
    get(tokenHash: string): AdminSessionRow | undefined;
    touch(tokenHash: string, lastUsedAt: number): void;
    delete(tokenHash: string): void;
    /** 删掉这个管理员的会话，exceptTokenHash 那一条保留。 */
    deleteForAdmin(adminId: number, exceptTokenHash?: string): void;
  };
  subAccounts: {
    /** 用户名已存在（不分大小写）时抛 UniqueError。ID 用 AUTOINCREMENT，删掉的不再用。 */
    insert(row: Omit<SubAccountRow, 'id' | 'lastLoginAt' | 'lastLoginIp'>): SubAccountRow;
    get(id: number): SubAccountRow | undefined;
    byUsername(username: string): SubAccountRow | undefined;
    list(): SubAccountRow[];
    setDisabled(id: number, disabled: boolean): void;
    setPassword(id: number, passwordHash: string): void;
    /** 登录成功时记下时间和来源地址。 */
    setLastLogin(id: number, at: number, ip: string | null): void;
    delete(id: number): void;
  };
  refreshTokens: {
    insert(row: RefreshTokenRow): void;
    get(tokenHash: string): RefreshTokenRow | undefined;
    revoke(tokenHash: string, at: number): void;
    /** 作废这个子账号的全部记住登录，exceptTokenHash 那一条保留。 */
    revokeAllFor(subAccountId: number, at: number, exceptTokenHash?: string): void;
    /** 删掉 expiresAt 早于 now 的行。 */
    deleteExpired(now: number): number;
  };
  vms: {
    /** 名字和未销毁的 VM 重复时抛 UniqueError。 */
    insert(row: NewVm): VmRow;
    get(id: string): VmRow | undefined;
    list(): VmRow[];
    /** 一个子账号同时只能有一台未销毁的 VM：违反时抛 UniqueError。 */
    update(id: string, patch: VmPatch): void;
    byAgentTokenHash(hash: string): VmRow | undefined;
  };
  alerts: {
    insert(row: NewAlert): AlertRow;
    get(id: number): AlertRow | undefined;
    /** 新的在前，最多 limit 条；unresolvedOnly 时只列未处理的。 */
    list(options: { limit: number; unresolvedOnly?: boolean }): AlertRow[];
    /** 标为已处理；已处理过的不改时间。返回是否有这一条。 */
    resolve(id: number, at: number): boolean;
    /** 这台 VM 的未处理告警全部标为已处理（销毁成功时，决策 8 第 7 步）；kind 给出时只处理这一种。返回处理了几条。 */
    resolveForVm(vmId: string, at: number, kind?: AlertKind): number;
    /** 换掉 detail（外泄告警合并时加次数）。 */
    setDetail(id: number, detail: unknown): void;
  };
  auditIndex: {
    /** id 由写入方给出（和审计文件里那一行的 id 相同）。 */
    insert(row: AuditIndexRow): void;
    /** 用过的最大 ID（删掉的也算），没有时为 0。 */
    lastId(): number;
    /** 这一天索引到的文件末尾（最大的 offset + length），没有时为 0。 */
    endOf(day: string): number;
    /** 按条件查，id 倒序，最多 limit 条。 */
    query(filter: AuditIndexFilter): AuditIndexRow[];
    /** 一个会话的全部记录（消息、缺口、指令），按 at、id 排列。 */
    session(vmId: string, sid: string): AuditIndexRow[];
    get(id: number): AuditIndexRow | undefined;
    /** 有索引的日期，从早到晚。 */
    days(): string[];
    /** 删掉 day 早于 beforeDay 的行，返回删了几行。 */
    deleteBefore(beforeDay: string): number;
  };
  auditCursors: {
    get(vmId: string, sid: string): number | undefined;
    set(vmId: string, sid: string, lastSeq: number): void;
    delete(vmId: string, sid: string): void;
    listForVm(vmId: string): Array<{ sid: string; lastSeq: number }>;
  };
  usageManager: {
    /** 加到（day、subAccountId、vmId、model）这一格上；美元为 null 的不加（这一格原来也是 null 时保持 null）。 */
    add(row: UsageManagerRow): void;
    /**
     * 一条 result 的各格在一个事务里加上，并把（vmId、sid）已统计到的序号记成 seq（usage_counted）。
     * seq 不大于已记下的什么都不做，返回 false（决策 14：同一序号只算一次）。
     */
    addOnce(vmId: string, sid: string, seq: number, rows: UsageManagerRow[]): boolean;
    /** subAccountId 给出时只取这个子账号的。 */
    list(filter: UsageFilter & { subAccountId?: number }): UsageManagerRow[];
  };
  usageReported: {
    /** 对给出的每个（vmId、day、model）整格替换；没给出的格子不动。 */
    replace(vmId: string, rows: Array<Omit<UsageReportedRow, 'vmId' | 'reportedAt'>>, reportedAt: number): void;
    list(filter: UsageFilter): UsageReportedRow[];
  };
  settings: {
    /** 全部设置，值是 JSON 解析后的。 */
    all(): Record<string, unknown>;
    /** 在一个事务里写入多项。 */
    setMany(values: Record<string, unknown>): void;
  };
}

/** 违反唯一约束（用户名重复、未销毁的 VM 重名、一个子账号两台未销毁的 VM）。 */
export class UniqueError extends Error {
  override name = 'UniqueError';
}

type Row = Record<string, SQLInputValue>;

/** SQLite 的唯一约束和主键冲突（SQLITE_CONSTRAINT_UNIQUE、SQLITE_CONSTRAINT_PRIMARYKEY）。 */
function isUniqueViolation(err: unknown): boolean {
  const code = (err as { errcode?: unknown }).errcode;
  return code === 2067 || code === 1555;
}

/** 把唯一约束冲突换成 UniqueError（信息里不带值），其余原样抛出。 */
function unique<T>(what: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (isUniqueViolation(err)) throw new UniqueError(`${what} already exists`);
    throw err;
  }
}

const bool = (v: SQLInputValue | undefined): boolean => v === 1 || v === 1n;
const num = (v: SQLInputValue | undefined): number => Number(v);
const numOrNull = (v: SQLInputValue | undefined): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: SQLInputValue | undefined): string | null => (v === null || v === undefined ? null : String(v));
const jsonOrNull = (v: SQLInputValue | undefined): unknown => (v === null || v === undefined ? null : JSON.parse(String(v)));
const toJson = (v: unknown): string | null => (v === null || v === undefined ? null : JSON.stringify(v));

function adminFrom(r: Row): AdminRow {
  return { id: num(r.id), username: String(r.username), passwordHash: String(r.password_hash), createdAt: num(r.created_at) };
}

function subAccountFrom(r: Row): SubAccountRow {
  return {
    id: num(r.id),
    username: String(r.username),
    passwordHash: String(r.password_hash),
    disabled: bool(r.disabled),
    createdAt: num(r.created_at),
    lastLoginAt: r.last_login_at === null || r.last_login_at === undefined ? null : num(r.last_login_at),
    lastLoginIp: r.last_login_ip === null || r.last_login_ip === undefined ? null : String(r.last_login_ip),
  };
}

function usageTotalsFrom(r: Row): UsageTotals {
  return { input: num(r.input), output: num(r.output), cacheRead: num(r.cache_read), cacheWrite: num(r.cache_write), costUsd: numOrNull(r.cost_usd) };
}

function usageWhere(f: UsageFilter): { where: string[]; args: SQLInputValue[] } {
  const where: string[] = [];
  const args: SQLInputValue[] = [];
  if (f.fromDay !== undefined) {
    where.push('day >= ?');
    args.push(f.fromDay);
  }
  if (f.toDay !== undefined) {
    where.push('day <= ?');
    args.push(f.toDay);
  }
  if (f.vmId !== undefined) {
    where.push('vm_id = ?');
    args.push(f.vmId);
  }
  if (f.model !== undefined) {
    where.push('model = ?');
    args.push(f.model);
  }
  return { where, args };
}

function auditIndexFrom(r: Row): AuditIndexRow {
  return {
    id: num(r.id),
    at: num(r.at),
    day: String(r.day),
    category: String(r.category),
    kind: String(r.kind),
    subAccountId: numOrNull(r.sub_account_id),
    subAccountName: strOrNull(r.sub_account_name),
    vmId: strOrNull(r.vm_id),
    vmName: strOrNull(r.vm_name),
    sid: strOrNull(r.sid),
    seq: numOrNull(r.seq),
    fileOffset: num(r.file_offset),
    length: num(r.length),
  };
}

function alertFrom(r: Row): AlertRow {
  return {
    id: num(r.id),
    at: num(r.at),
    kind: String(r.kind) as AlertKind,
    vmId: strOrNull(r.vm_id),
    subAccountId: numOrNull(r.sub_account_id),
    source: strOrNull(r.source),
    detail: jsonOrNull(r.detail),
    resolvedAt: numOrNull(r.resolved_at),
  };
}

function vmFrom(r: Row): VmRow {
  return {
    id: String(r.id),
    name: String(r.name),
    cpuCount: num(r.cpu_count),
    memoryMib: num(r.memory_mib),
    diskGib: num(r.disk_gib),
    state: String(r.state) as VmState,
    createFailed: strOrNull(r.create_failed) as VmCreateFailed | null,
    destroying: bool(r.destroying),
    agentTokenHash: strOrNull(r.agent_token_hash),
    providerData: jsonOrNull(r.provider_data),
    assignedTo: numOrNull(r.assigned_to),
    assignedUsername: strOrNull(r.assigned_username),
    createdAt: num(r.created_at),
    assignedAt: numOrNull(r.assigned_at),
    destroyedAt: numOrNull(r.destroyed_at),
    lastSeenAt: numOrNull(r.last_seen_at),
    seedEjected: bool(r.seed_ejected),
    health: jsonOrNull(r.health),
    healthAt: numOrNull(r.health_at),
    loginInvalid: bool(r.login_invalid),
    duplicateAccount: bool(r.duplicate_account),
    connectors: jsonOrNull(r.connectors) as string[] | null,
    accountKey: strOrNull(r.account_key),
    agentVersion: strOrNull(r.agent_version),
    upgrade: jsonOrNull(r.upgrade),
  };
}

/** VmPatch 的字段到列名和存储值的对应。 */
const VM_COLUMNS: { [K in keyof VmPatch]-?: [string, (v: NonNullable<VmPatch>[K]) => SQLInputValue] } = {
  name: ['name', (v) => v as string],
  cpuCount: ['cpu_count', (v) => v as number],
  memoryMib: ['memory_mib', (v) => v as number],
  diskGib: ['disk_gib', (v) => v as number],
  state: ['state', (v) => v as string],
  createFailed: ['create_failed', (v) => (v ?? null) as string | null],
  destroying: ['destroying', (v) => (v ? 1 : 0)],
  agentTokenHash: ['agent_token_hash', (v) => (v ?? null) as string | null],
  providerData: ['provider_data', (v) => toJson(v)],
  assignedTo: ['assigned_to', (v) => (v ?? null) as number | null],
  assignedUsername: ['assigned_username', (v) => (v ?? null) as string | null],
  assignedAt: ['assigned_at', (v) => (v ?? null) as number | null],
  destroyedAt: ['destroyed_at', (v) => (v ?? null) as number | null],
  lastSeenAt: ['last_seen_at', (v) => (v ?? null) as number | null],
  seedEjected: ['seed_ejected', (v) => (v ? 1 : 0)],
  health: ['health', (v) => toJson(v)],
  healthAt: ['health_at', (v) => (v ?? null) as number | null],
  loginInvalid: ['login_invalid', (v) => (v ? 1 : 0)],
  duplicateAccount: ['duplicate_account', (v) => (v ? 1 : 0)],
  connectors: ['connectors', (v) => toJson(v)],
  accountKey: ['account_key', (v) => (v ?? null) as string | null],
  agentVersion: ['agent_version', (v) => (v ?? null) as string | null],
  upgrade: ['upgrade', (v) => toJson(v)],
};

/** 在一个事务里补上缺的迁移。数据库比代码新时抛 StoreVersionError。返回迁移后的版本。 */
function migrate(db: DatabaseSync): number {
  const current = num((db.prepare('PRAGMA user_version').get() as Row).user_version);
  if (current > SCHEMA_VERSION) throw new StoreVersionError(`database version ${current} is newer than supported ${SCHEMA_VERSION}`);
  if (current === SCHEMA_VERSION) return current;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let v = current; v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v]!);
    // PRAGMA 不能用参数绑定；SCHEMA_VERSION 是代码里的整数常量
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return SCHEMA_VERSION;
}

/** 打开（不存在时新建）数据库并迁移到最新。 */
export function openStore(file: string): Store {
  const db = new DatabaseSync(file);
  let version: number;
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    version = migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }

  const one = (sql: string, ...args: SQLInputValue[]): Row | undefined => db.prepare(sql).get(...args) as Row | undefined;
  const all = (sql: string, ...args: SQLInputValue[]): Row[] => db.prepare(sql).all(...args) as Row[];
  const run = (sql: string, ...args: SQLInputValue[]): { changes: number; lastInsertRowid: number } => {
    const r = db.prepare(sql).run(...args);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  };

  let depth = 0;
  const transaction = <T>(fn: () => T): T => {
    // 嵌套时用 SAVEPOINT，外层回滚时内层的也一起回滚
    const name = `sp${depth}`;
    db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    depth++;
    try {
      const result = fn();
      depth--;
      db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${name}`);
      return result;
    } catch (err) {
      depth--;
      db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw err;
    }
  };

  const store: Store = {
    db,
    version,
    transaction,
    close: () => db.close(),

    admins: {
      insert(row) {
        const r = unique('admin', () =>
          run(
            'INSERT INTO admins (username, username_key, password_hash, created_at) VALUES (?, ?, ?, ?)',
            row.username,
            row.username.toLowerCase(),
            row.passwordHash,
            row.createdAt,
          ),
        );
        return { ...row, id: r.lastInsertRowid };
      },
      get: (id) => {
        const r = one('SELECT * FROM admins WHERE id = ?', id);
        return r && adminFrom(r);
      },
      byUsername: (username) => {
        const r = one('SELECT * FROM admins WHERE username_key = ?', username.toLowerCase());
        return r && adminFrom(r);
      },
      list: () => all('SELECT * FROM admins ORDER BY id').map(adminFrom),
      count: () => num(one('SELECT COUNT(*) AS n FROM admins')!.n),
      setPassword: (id, passwordHash) => void run('UPDATE admins SET password_hash = ? WHERE id = ?', passwordHash, id),
      delete: (id) => void run('DELETE FROM admins WHERE id = ?', id),
    },

    adminSessions: {
      insert: (row) =>
        void run(
          'INSERT INTO admin_sessions (token_hash, admin_id, created_at, last_used_at) VALUES (?, ?, ?, ?)',
          row.tokenHash,
          row.adminId,
          row.createdAt,
          row.lastUsedAt,
        ),
      get: (tokenHash) => {
        const r = one('SELECT * FROM admin_sessions WHERE token_hash = ?', tokenHash);
        return r && { tokenHash: String(r.token_hash), adminId: num(r.admin_id), createdAt: num(r.created_at), lastUsedAt: num(r.last_used_at) };
      },
      touch: (tokenHash, lastUsedAt) => void run('UPDATE admin_sessions SET last_used_at = ? WHERE token_hash = ?', lastUsedAt, tokenHash),
      delete: (tokenHash) => void run('DELETE FROM admin_sessions WHERE token_hash = ?', tokenHash),
      deleteForAdmin: (adminId, exceptTokenHash) =>
        void run('DELETE FROM admin_sessions WHERE admin_id = ? AND token_hash IS NOT ?', adminId, exceptTokenHash ?? null),
    },

    subAccounts: {
      insert(row) {
        const r = unique('sub account', () =>
          run(
            'INSERT INTO sub_accounts (username, username_key, password_hash, disabled, created_at) VALUES (?, ?, ?, ?, ?)',
            row.username,
            row.username.toLowerCase(),
            row.passwordHash,
            row.disabled ? 1 : 0,
            row.createdAt,
          ),
        );
        return { ...row, id: r.lastInsertRowid, lastLoginAt: null, lastLoginIp: null };
      },
      get: (id) => {
        const r = one('SELECT * FROM sub_accounts WHERE id = ?', id);
        return r && subAccountFrom(r);
      },
      byUsername: (username) => {
        const r = one('SELECT * FROM sub_accounts WHERE username_key = ?', username.toLowerCase());
        return r && subAccountFrom(r);
      },
      list: () => all('SELECT * FROM sub_accounts ORDER BY id').map(subAccountFrom),
      setDisabled: (id, disabled) => void run('UPDATE sub_accounts SET disabled = ? WHERE id = ?', disabled ? 1 : 0, id),
      setPassword: (id, passwordHash) => void run('UPDATE sub_accounts SET password_hash = ? WHERE id = ?', passwordHash, id),
      setLastLogin: (id, at, ip) => void run('UPDATE sub_accounts SET last_login_at = ?, last_login_ip = ? WHERE id = ?', at, ip, id),
      delete: (id) => void run('DELETE FROM sub_accounts WHERE id = ?', id),
    },

    refreshTokens: {
      insert: (row) =>
        void run(
          'INSERT INTO refresh_tokens (token_hash, sub_account_id, issued_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?)',
          row.tokenHash,
          row.subAccountId,
          row.issuedAt,
          row.expiresAt,
          row.revokedAt,
        ),
      get: (tokenHash) => {
        const r = one('SELECT * FROM refresh_tokens WHERE token_hash = ?', tokenHash);
        return (
          r && {
            tokenHash: String(r.token_hash),
            subAccountId: num(r.sub_account_id),
            issuedAt: num(r.issued_at),
            expiresAt: num(r.expires_at),
            revokedAt: numOrNull(r.revoked_at),
          }
        );
      },
      revoke: (tokenHash, at) => void run('UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL', at, tokenHash),
      revokeAllFor: (subAccountId, at, exceptTokenHash) =>
        void run(
          'UPDATE refresh_tokens SET revoked_at = ? WHERE sub_account_id = ? AND revoked_at IS NULL AND token_hash IS NOT ?',
          at,
          subAccountId,
          exceptTokenHash ?? null,
        ),
      deleteExpired: (now) => run('DELETE FROM refresh_tokens WHERE expires_at < ?', now).changes,
    },

    vms: {
      insert(row) {
        unique('vm', () =>
          run(
            'INSERT INTO vms (id, name, cpu_count, memory_mib, disk_gib, state, agent_token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            row.id,
            row.name,
            row.cpuCount,
            row.memoryMib,
            row.diskGib,
            row.state,
            row.agentTokenHash,
            row.createdAt,
          ),
        );
        return vmFrom(one('SELECT * FROM vms WHERE id = ?', row.id)!);
      },
      get: (id) => {
        const r = one('SELECT * FROM vms WHERE id = ?', id);
        return r && vmFrom(r);
      },
      list: () => all('SELECT * FROM vms ORDER BY created_at, id').map(vmFrom),
      update(id, patch) {
        const sets: string[] = [];
        const values: SQLInputValue[] = [];
        for (const [k, v] of Object.entries(patch) as Array<[keyof VmPatch, unknown]>) {
          if (v === undefined) continue;
          const col = VM_COLUMNS[k];
          if (col === undefined) throw new Error('unknown vm field');
          sets.push(`${col[0]} = ?`);
          values.push((col[1] as (x: unknown) => SQLInputValue)(v));
        }
        if (sets.length === 0) return;
        unique('vm', () => run(`UPDATE vms SET ${sets.join(', ')} WHERE id = ?`, ...values, id));
      },
      byAgentTokenHash: (hash) => {
        const r = one('SELECT * FROM vms WHERE agent_token_hash = ?', hash);
        return r && vmFrom(r);
      },
    },

    alerts: {
      insert(row) {
        const r = run(
          'INSERT INTO alerts (at, kind, vm_id, sub_account_id, source, detail) VALUES (?, ?, ?, ?, ?, ?)',
          row.at,
          row.kind,
          row.vmId,
          row.subAccountId,
          row.source,
          toJson(row.detail),
        );
        return alertFrom(one('SELECT * FROM alerts WHERE id = ?', r.lastInsertRowid)!);
      },
      get: (id) => {
        const r = one('SELECT * FROM alerts WHERE id = ?', id);
        return r && alertFrom(r);
      },
      list: ({ limit, unresolvedOnly }) =>
        all(`SELECT * FROM alerts ${unresolvedOnly === true ? 'WHERE resolved_at IS NULL ' : ''}ORDER BY at DESC, id DESC LIMIT ?`, limit).map(alertFrom),
      resolve(id, at) {
        if (one('SELECT id FROM alerts WHERE id = ?', id) === undefined) return false;
        run('UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL', at, id);
        return true;
      },
      resolveForVm: (vmId, at, kind) =>
        Number(
          kind === undefined
            ? run('UPDATE alerts SET resolved_at = ? WHERE vm_id = ? AND resolved_at IS NULL', at, vmId).changes
            : run('UPDATE alerts SET resolved_at = ? WHERE vm_id = ? AND kind = ? AND resolved_at IS NULL', at, vmId, kind).changes,
        ),
      setDetail: (id, detail) => void run('UPDATE alerts SET detail = ? WHERE id = ?', toJson(detail), id),
    },

    auditIndex: {
      insert: (r) =>
        void run(
          'INSERT INTO audit_index (id, at, day, category, kind, sub_account_id, sub_account_name, vm_id, vm_name, sid, seq, file_offset, length) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          r.id,
          r.at,
          r.day,
          r.category,
          r.kind,
          r.subAccountId,
          r.subAccountName,
          r.vmId,
          r.vmName,
          r.sid,
          r.seq,
          r.fileOffset,
          r.length,
        ),
      lastId() {
        const seq = one("SELECT seq FROM sqlite_sequence WHERE name = 'audit_index'");
        const max = one('SELECT MAX(id) AS m FROM audit_index');
        return Math.max(seq === undefined ? 0 : num(seq.seq), max === undefined || max.m === null ? 0 : num(max.m));
      },
      endOf(day) {
        const r = one('SELECT MAX(file_offset + length) AS e FROM audit_index WHERE day = ?', day);
        return r === undefined || r.e === null ? 0 : num(r.e);
      },
      query(f) {
        const where: string[] = [];
        const args: SQLInputValue[] = [];
        if (f.subAccountId !== undefined) (where.push('sub_account_id = ?'), args.push(f.subAccountId));
        if (f.vmId !== undefined) (where.push('vm_id = ?'), args.push(f.vmId));
        if (f.category !== undefined) (where.push('category = ?'), args.push(f.category));
        if (f.from !== undefined) (where.push('at >= ?'), args.push(f.from));
        if (f.to !== undefined) (where.push('at < ?'), args.push(f.to));
        if (f.before !== undefined) (where.push('id < ?'), args.push(f.before));
        const sql = `SELECT * FROM audit_index ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')} `}ORDER BY id DESC LIMIT ?`;
        return all(sql, ...args, f.limit).map(auditIndexFrom);
      },
      session: (vmId, sid) => all('SELECT * FROM audit_index WHERE vm_id = ? AND sid = ? ORDER BY at, id', vmId, sid).map(auditIndexFrom),
      get: (id) => {
        const r = one('SELECT * FROM audit_index WHERE id = ?', id);
        return r && auditIndexFrom(r);
      },
      days: () => all('SELECT DISTINCT day FROM audit_index ORDER BY day').map((r) => String(r.day)),
      deleteBefore: (beforeDay) => run('DELETE FROM audit_index WHERE day < ?', beforeDay).changes,
    },

    auditCursors: {
      get: (vmId, sid) => {
        const r = one('SELECT last_seq FROM audit_cursors WHERE vm_id = ? AND sid = ?', vmId, sid);
        return r === undefined ? undefined : num(r.last_seq);
      },
      set: (vmId, sid, lastSeq) =>
        void run(
          'INSERT INTO audit_cursors (vm_id, sid, last_seq) VALUES (?, ?, ?) ON CONFLICT(vm_id, sid) DO UPDATE SET last_seq = excluded.last_seq',
          vmId,
          sid,
          lastSeq,
        ),
      delete: (vmId, sid) => void run('DELETE FROM audit_cursors WHERE vm_id = ? AND sid = ?', vmId, sid),
      listForVm: (vmId) => all('SELECT sid, last_seq FROM audit_cursors WHERE vm_id = ? ORDER BY sid', vmId).map((r) => ({ sid: String(r.sid), lastSeq: num(r.last_seq) })),
    },

    usageManager: {
      add: (r) =>
        void run(
          `INSERT INTO usage_manager (day, sub_account_id, vm_id, model, input, output, cache_read, cache_write, cost_usd)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(day, sub_account_id, vm_id, model) DO UPDATE SET
             input = input + excluded.input,
             output = output + excluded.output,
             cache_read = cache_read + excluded.cache_read,
             cache_write = cache_write + excluded.cache_write,
             cost_usd = CASE WHEN excluded.cost_usd IS NULL THEN cost_usd
                             WHEN cost_usd IS NULL THEN excluded.cost_usd
                             ELSE cost_usd + excluded.cost_usd END`,
          r.day,
          r.subAccountId,
          r.vmId,
          r.model,
          r.input,
          r.output,
          r.cacheRead,
          r.cacheWrite,
          r.costUsd,
        ),
      addOnce: (vmId, sid, seq, rows) =>
        transaction(() => {
          const prev = one('SELECT last_seq FROM usage_counted WHERE vm_id = ? AND sid = ?', vmId, sid);
          if (prev !== undefined && seq <= num(prev.last_seq)) return false;
          for (const r of rows) store.usageManager.add(r);
          run(
            'INSERT INTO usage_counted (vm_id, sid, last_seq) VALUES (?, ?, ?) ON CONFLICT(vm_id, sid) DO UPDATE SET last_seq = excluded.last_seq',
            vmId,
            sid,
            seq,
          );
          return true;
        }),
      list: (f) => {
        const { where, args } = usageWhere(f);
        if (f.subAccountId !== undefined) {
          where.push('sub_account_id = ?');
          args.push(f.subAccountId);
        }
        const sql = `SELECT * FROM usage_manager${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY day, sub_account_id, vm_id, model`;
        return all(sql, ...args).map((r) => ({ day: String(r.day), subAccountId: num(r.sub_account_id), vmId: String(r.vm_id), model: String(r.model), ...usageTotalsFrom(r) }));
      },
    },

    usageReported: {
      replace(vmId, rows, reportedAt) {
        transaction(() => {
          for (const r of rows) {
            run(
              `INSERT INTO usage_reported (vm_id, day, model, input, output, cache_read, cache_write, cost_usd, reported_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(vm_id, day, model) DO UPDATE SET input = excluded.input, output = excluded.output,
                 cache_read = excluded.cache_read, cache_write = excluded.cache_write, cost_usd = excluded.cost_usd,
                 reported_at = excluded.reported_at`,
              vmId,
              r.day,
              r.model,
              r.input,
              r.output,
              r.cacheRead,
              r.cacheWrite,
              r.costUsd,
              reportedAt,
            );
          }
        });
      },
      list: (f) => {
        const { where, args } = usageWhere(f);
        const sql = `SELECT * FROM usage_reported${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY day, vm_id, model`;
        return all(sql, ...args).map((r) => ({ vmId: String(r.vm_id), day: String(r.day), model: String(r.model), reportedAt: num(r.reported_at), ...usageTotalsFrom(r) }));
      },
    },

    settings: {
      all() {
        const out: Record<string, unknown> = {};
        for (const r of all('SELECT key, value FROM settings')) out[String(r.key)] = JSON.parse(String(r.value));
        return out;
      },
      setMany(values) {
        transaction(() => {
          for (const [k, v] of Object.entries(values)) {
            run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v));
          }
        });
      },
    },
  };
  return store;
}
