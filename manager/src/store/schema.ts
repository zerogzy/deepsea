// 数据库的迁移（p2-manager design.md 决策 3）：按顺序排好的 SQL，第 i 项把 user_version 从 i 升到 i+1。
// 只往后加，不改已发布的项。时间都是毫秒时间戳；布尔是 0/1；JSON 存成 TEXT。

export const MIGRATIONS: readonly string[] = [
  // 1：P2 的全部表
  `
  CREATE TABLE admins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE admin_sessions (
    token_hash TEXT PRIMARY KEY,
    admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
  );
  CREATE INDEX admin_sessions_admin ON admin_sessions(admin_id);

  CREATE TABLE sub_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    sub_account_id INTEGER NOT NULL REFERENCES sub_accounts(id) ON DELETE CASCADE,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE INDEX refresh_tokens_sub ON refresh_tokens(sub_account_id);

  CREATE TABLE vms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    cpu_count INTEGER NOT NULL,
    memory_mib INTEGER NOT NULL,
    disk_gib INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('creating', 'awaiting_auth', 'ready', 'assigned', 'destroyed')),
    create_failed TEXT CHECK (create_failed IN ('provider_error', 'timeout')),
    destroying INTEGER NOT NULL DEFAULT 0,
    agent_token_hash TEXT,
    provider_data TEXT,
    assigned_to INTEGER REFERENCES sub_accounts(id) ON DELETE SET NULL,
    assigned_username TEXT,
    created_at INTEGER NOT NULL,
    assigned_at INTEGER,
    destroyed_at INTEGER,
    last_seen_at INTEGER,
    seed_ejected INTEGER NOT NULL DEFAULT 0,
    health TEXT,
    health_at INTEGER,
    login_invalid INTEGER NOT NULL DEFAULT 0,
    duplicate_account INTEGER NOT NULL DEFAULT 0,
    connectors TEXT
  );
  CREATE UNIQUE INDEX vms_name_live ON vms(name) WHERE state != 'destroyed';
  CREATE UNIQUE INDEX vms_assigned_live ON vms(assigned_to) WHERE state != 'destroyed';
  CREATE UNIQUE INDEX vms_agent_token ON vms(agent_token_hash) WHERE agent_token_hash IS NOT NULL;

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    vm_id TEXT,
    sub_account_id INTEGER,
    source TEXT,
    detail TEXT,
    resolved_at INTEGER
  );
  CREATE INDEX alerts_at ON alerts(at);

  CREATE TABLE audit_index (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    day TEXT NOT NULL,
    category TEXT NOT NULL,
    kind TEXT NOT NULL,
    sub_account_id INTEGER,
    sub_account_name TEXT,
    vm_id TEXT,
    vm_name TEXT,
    sid TEXT,
    seq INTEGER,
    file_offset INTEGER NOT NULL,
    length INTEGER NOT NULL
  );
  CREATE INDEX audit_index_day ON audit_index(day);
  CREATE INDEX audit_index_sub ON audit_index(sub_account_id, at);
  CREATE INDEX audit_index_vm ON audit_index(vm_id, at);
  CREATE INDEX audit_index_session ON audit_index(vm_id, sid, seq);

  CREATE TABLE audit_cursors (
    vm_id TEXT NOT NULL,
    sid TEXT NOT NULL,
    last_seq INTEGER NOT NULL,
    PRIMARY KEY (vm_id, sid)
  );

  CREATE TABLE usage_manager (
    day TEXT NOT NULL,
    sub_account_id INTEGER NOT NULL,
    vm_id TEXT NOT NULL,
    model TEXT NOT NULL,
    input INTEGER NOT NULL DEFAULT 0,
    output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    PRIMARY KEY (day, sub_account_id, vm_id, model)
  );

  CREATE TABLE usage_reported (
    vm_id TEXT NOT NULL,
    day TEXT NOT NULL,
    model TEXT NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cost_usd REAL,
    reported_at INTEGER NOT NULL,
    PRIMARY KEY (vm_id, day, model)
  );
  `,
  // 2：管理端统计用量已算到的序号（design.md 决策 14；第 1 轮审查 B6）
  `
  CREATE TABLE usage_counted (
    vm_id TEXT NOT NULL,
    sid TEXT NOT NULL,
    last_seq INTEGER NOT NULL,
    PRIMARY KEY (vm_id, sid)
  );
  `,
  // 3：查重复账号用的账号键，取不到 auth 时沿用（design.md 决策 13；第 1 轮审查 B11）
  `
  ALTER TABLE vms ADD COLUMN account_key TEXT;
  `,
  // 4：子账号最近一次登录的时间和来源地址（p3b-vm-access 决策 8）；中转端包版本和最近一次升级（决策 9，第 17 组用）
  `
  ALTER TABLE sub_accounts ADD COLUMN last_login_at INTEGER;
  ALTER TABLE sub_accounts ADD COLUMN last_login_ip TEXT;
  ALTER TABLE vms ADD COLUMN agent_version TEXT;
  ALTER TABLE vms ADD COLUMN upgrade TEXT;
  -- 已有的数据目录升级后中转端入口不限来源（design.md Migration Plan；统一审查 F2）。只给已初始化过的库（有管理员）写；
  -- 新建的库这时还没有管理员，init 随后写入 vm-network。
  INSERT OR IGNORE INTO settings (key, value) SELECT 'agentEntry.allowFrom', '"any"' WHERE EXISTS (SELECT 1 FROM admins);
  `,
];

/** 代码认得的最新版本。 */
export const SCHEMA_VERSION = MIGRATIONS.length;
