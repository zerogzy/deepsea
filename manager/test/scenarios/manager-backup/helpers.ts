// manager-backup 场景测试共用的小工具（不是测试文件）。只依赖测试脚手架和备份的接口（manager/src/backup/run.ts、
// schedule.ts、admin/api-backup.ts 的导出和类型），不依赖备份的实现。
//
// 约定（p3b-vm-access tasks.md 20.3 交给主代理接线时保证）：
// - 设置 backup.hour（0–23，默认 3）、backup.keepDays（1–365，默认 14）、backup.dir（'' 是 <数据目录>\backups，
//   否则绝对路径）经 PUT /admin/api/settings 改，不合规回 400 {error: 'bad_setting', field}；
// - 告警种类 backup_failed，出现在 GET /admin/api/alerts；管理审计动作 backup.run（actor 为 null 是到点自动跑的）；
// - StartManagerOptions.backup?: {link, skipAcl, platform, runCommand, onStep}，startTestManager({backup}) 原样透传，
//   测试管理端默认 skipAcl: true；ManagerApp.backup 是 BackupScheduler；管理端启动时调 backup.start()。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BACKUP_NAME_RE, BACKUP_TEMP_PREFIX, backupName, MANIFEST_FILE } from '../../../src/backup/run.ts';
import type { BackupManifest, BackupResult, BackupStep } from '../../../src/backup/run.ts';
import { createBackupScheduler } from '../../../src/backup/schedule.ts';
import type { BackupConfig, BackupLastResult, BackupScheduler, BackupSchedulerDeps } from '../../../src/backup/schedule.ts';
import type { AdminAuditInput, AuditSink, LoginAuditInput } from '../../../src/audit/index.ts';
import {
  AGENT_ENTRY_CERT_FILE,
  AGENT_ENTRY_KEY_FILE,
  AUDIT_DIR,
  CA_CERT_FILE,
  CA_KEY_FILE,
  CLIENT_ENTRY_CERT_FILE,
  CLIENT_ENTRY_KEY_FILE,
  DB_FILE,
  initDataDir,
} from '../../../src/data-dir.ts';
import { createLogger } from '../../../src/log.ts';
import type { Logger } from '../../../src/log.ts';
import { openStore } from '../../../src/store/index.ts';
import type { AlertRow, Store } from '../../../src/store/index.ts';
import { createFakeClock, makeTempDir, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { FakeClock, TestManager, TestManagerOptions } from '../../../../packages/test-kit/src/index.ts';
import { sleep } from '../helpers.ts';

export const ADMIN_USERNAME = 'deepsea-test-admin';
export const ADMIN_PASSWORD = 'deepsea-test-admin-pass-1';
export const SUB_PASSWORD = 'deepsea-test-pass-1';
/** 测试自己写进 <数据目录>/frp/token 的假 token。 */
export const FAKE_FRP_TOKEN = 'deepsea-test-frp-token-abcdef123456';

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
/**
 * 直接测模块的用例的期限：initDataDir 生成 CA 和两张入口证书、算一次 scrypt，备份本身做真实的文件读写和 SHA-256，
 * 宿主机忙时一个用例会超过默认的 5 秒。
 */
export const MODULE_TEST_MS = 20_000;
/** 经测试管理端的用例的期限：起管理端（同上的 init）、后台登录（scrypt）、一次真实的备份。 */
export const MANAGER_TEST_MS = 30_000;
/** 等一次备份跑完（真实的文件读写；本层的期限，比用例期限短，留出收尾的时间）。 */
export const BACKUP_WAIT_MS = 10_000;
const POLL_MS = 20;

/** 六个证书和私钥文件。 */
export const CERT_FILES = [CA_CERT_FILE, CA_KEY_FILE, AGENT_ENTRY_CERT_FILE, AGENT_ENTRY_KEY_FILE, CLIENT_ENTRY_CERT_FILE, CLIENT_ENTRY_KEY_FILE];
/** 三个私钥文件。 */
export const KEY_FILES = [CA_KEY_FILE, AGENT_ENTRY_KEY_FILE, CLIENT_ENTRY_KEY_FILE];

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** ms 的 UTC 日期 YYYY-MM-DD（审计文件按 UTC 日期命名）。 */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 本地时间往前 days 天、同一钟点（跨夏令时也保持钟点）。 */
export function localDaysBefore(ms: number, days: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() - days);
  return d.getTime();
}

/** 轮询直到 pred 返回非 undefined 的值；超过 timeoutMs 报错（带 what 和 describe 的现状）。 */
export async function waitFor<T>(pred: () => T | undefined, what: string, describe: () => string = () => '', timeoutMs = BACKUP_WAIT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = pred();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`没有等到：${what}（${timeoutMs} 毫秒内）${describe()}`);
    await sleep(POLL_MS);
  }
}

/** 同 waitFor，pred 是异步的。 */
export async function waitForAsync<T>(pred: () => Promise<T | undefined>, what: string, describe: () => string = () => '', timeoutMs = BACKUP_WAIT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await pred();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`没有等到：${what}（${timeoutMs} 毫秒内）${describe()}`);
    await sleep(POLL_MS);
  }
}

/** 测试控制的闸门：hold() 在 onStep 里等，release() 放行，fail() 让这一步抛错。reached 在第一次 hold 时 resolve。 */
export interface Gate {
  hold(): Promise<void>;
  release(): void;
  fail(): void;
  readonly reached: Promise<void>;
}

export function createGate(): Gate {
  let resolveReached!: () => void;
  const reached = new Promise<void>((r) => (resolveReached = r));
  let open!: () => void;
  let shut!: (err: Error) => void;
  const passed = new Promise<void>((resolve, reject) => {
    open = resolve;
    shut = reject;
  });
  // 没人等时 fail() 不留未处理的 rejection
  passed.catch(() => undefined);
  return {
    hold() {
      resolveReached();
      return passed;
    },
    release: () => open(),
    fail: () => shut(new Error('deepsea-test: 测试让这一步失败')),
    reached,
  };
}

// ---- 直接测模块：临时数据目录、真 store、假时钟、记日志的 logger、记录调用的假 audit ----

export interface RecordingAudit extends AuditSink {
  readonly adminCalls: AdminAuditInput[];
  readonly loginCalls: LoginAuditInput[];
}

export function createRecordingAudit(): RecordingAudit {
  const adminCalls: AdminAuditInput[] = [];
  const loginCalls: LoginAuditInput[] = [];
  return {
    adminCalls,
    loginCalls,
    admin: (input) => {
      adminCalls.push(structuredClone(input));
    },
    login: (input) => {
      loginCalls.push(structuredClone(input));
    },
  };
}

export interface ModuleEnv {
  /** makeTempDir 建的根（里面有 pid 文件）；数据目录和备份目录在它下面。 */
  root: string;
  dataDir: string;
  /** 默认的备份目录：<数据目录>/backups。 */
  backupDir: string;
  store: Store;
  clock: FakeClock;
  logLines: string[];
  logger: Logger;
  audit: RecordingAudit;
  /** 备份的设置，测试可以改（config() 每次现取）。 */
  config: BackupConfig;
  /** 建过的 scheduler，dispose 时 close。 */
  schedulers: BackupScheduler[];
  /** 建 scheduler：默认 skipAcl，其余依赖用这个环境的。 */
  scheduler(extra?: Partial<Pick<BackupSchedulerDeps, 'link' | 'onStep' | 'platform' | 'runCommand'>>): BackupScheduler;
  dispose(): Promise<void>;
}

export async function makeModuleEnv(label: string): Promise<ModuleEnv> {
  const root = makeTempDir(label);
  const dataDir = path.join(root, 'data');
  const clock = createFakeClock();
  await initDataDir({
    dataDir,
    username: ADMIN_USERNAME,
    password: ADMIN_PASSWORD,
    skipAcl: true,
    settings: { 'agentEntry.port': 0, 'clientEntry.port': 0, 'admin.port': 0 },
    now: () => clock.now(),
  });
  const store = openStore(path.join(dataDir, DB_FILE));
  const logLines: string[] = [];
  const logger = createLogger((line) => logLines.push(line));
  const audit = createRecordingAudit();
  const backupDir = path.join(dataDir, 'backups');
  const config: BackupConfig = { hour: 3, keepDays: 14, dir: backupDir };
  const schedulers: BackupScheduler[] = [];
  const env: ModuleEnv = {
    root,
    dataDir,
    backupDir,
    store,
    clock,
    logLines,
    logger,
    audit,
    config,
    schedulers,
    scheduler(extra = {}) {
      const s = createBackupScheduler({ dataDir, store, clock, logger, audit, config: () => ({ ...config }), skipAcl: true, ...extra });
      schedulers.push(s);
      return s;
    },
    async dispose() {
      for (const s of schedulers) await s.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return env;
}

/** 在数据目录的 audit/ 下写一个审计文件（假的 JSON 行），返回它的内容。 */
export function writeAuditFile(dataDir: string, day: string, lines = 3): string {
  const dir = path.join(dataDir, AUDIT_DIR);
  mkdirSync(dir, { recursive: true });
  let text = '';
  for (let i = 0; i < lines; i++) text += `${JSON.stringify({ v: 1, id: i + 1, at: `${day}T01:00:00.000Z`, cat: 'admin', kind: 'admin', note: `deepsea-test-${day}-${i}` })}\n`;
  writeFileSync(path.join(dir, `${day}.jsonl`), text);
  return text;
}

/** 写 <数据目录>/frp/token。 */
export function writeFrpToken(dataDir: string, token = FAKE_FRP_TOKEN): void {
  mkdirSync(path.join(dataDir, 'frp'), { recursive: true });
  writeFileSync(path.join(dataDir, 'frp', 'token'), token);
}

/** 在备份目录里放一份"以前的"正式备份：目录名 backupName(ms)，里面一个 manifest.json。返回名字。 */
export function placeOldBackup(backupDir: string, ms: number): string {
  const name = backupName(ms);
  const dir = path.join(backupDir, name);
  mkdirSync(dir, { recursive: true });
  const manifest: BackupManifest = { version: 1, at: new Date(ms).toISOString(), name, dbUserVersion: 1, files: [] };
  writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify(manifest));
  return name;
}

/** 备份目录下的条目名（目录不在时为空）。 */
export function entries(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** 正式名字的条目。 */
export function formalEntries(dir: string): string[] {
  return entries(dir).filter((n) => BACKUP_NAME_RE.test(n));
}

/** .tmp- 开头的条目。 */
export function tempEntries(dir: string): string[] {
  return entries(dir).filter((n) => n.startsWith(BACKUP_TEMP_PREFIX));
}

export function readManifest(backupPath: string): { text: string; manifest: BackupManifest } {
  const text = readFileSync(path.join(backupPath, MANIFEST_FILE), 'utf8');
  return { text, manifest: JSON.parse(text) as BackupManifest };
}

/** runNow，返回 busy 时让测试失败。 */
export function mustRunNow(s: BackupScheduler, actor: { id: number; username: string } | null = null): Promise<BackupResult> {
  const r = s.runNow(actor);
  if (r === 'busy') throw new Error('runNow 返回了 busy，但这时不该有备份在跑');
  return r;
}

/** 等 status().last 是 at 时刻开始的那一次、而且不在跑了。 */
export function waitLast(s: BackupScheduler, at: number, timeoutMs = BACKUP_WAIT_MS): Promise<BackupLastResult> {
  return waitFor(
    () => {
      const st = s.status();
      return st.last !== null && st.last.at === at && !st.running ? st.last : undefined;
    },
    `${new Date(at).toISOString()} 开始的那次备份结束`,
    () => `；status：${JSON.stringify(s.status())}`,
    timeoutMs,
  );
}

/** 告警里的 backup_failed（AlertKind 里还没有这一种时，按字符串比较）。 */
export function backupFailedAlerts(store: Store): AlertRow[] {
  return store.alerts.list({ limit: 100 }).filter((a) => (a.kind as string) === 'backup_failed');
}

/** 私钥文件里的正文行：非空、不是 -----BEGIN/END 行。 */
export function keyBodyLines(dataDir: string, files: readonly string[] = KEY_FILES): string[] {
  return files.flatMap((f) =>
    readFileSync(path.join(dataDir, f), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('-----')),
  );
}

/** 在 text 里找到的秘密（私钥正文行、frp token），用于失败说明里只报个数和位置，不报原文。 */
export function leakedSecrets(text: string, secrets: readonly string[]): string[] {
  return secrets.flatMap((s, i) => (text.includes(s) ? [`第 ${i} 项（长 ${s.length}）`] : []));
}

/** 一个 onStep：在 step 那一步调 gate.hold()，其余步直接过。记下经过的步。 */
export function holdAt(step: BackupStep, gate: Gate, seen: BackupStep[] = []): (s: BackupStep) => Promise<void> {
  return async (s) => {
    seen.push(s);
    if (s === step) await gate.hold();
  };
}

// ---- 经测试管理端 ----

/** startManager 的 backup 选项（接线后 StartManagerOptions.backup 的形状）。 */
export interface BackupManagerOptions {
  link?: (existingPath: string, newPath: string) => void;
  skipAcl?: boolean;
  platform?: NodeJS.Platform;
  onStep?: (step: BackupStep) => void | Promise<void>;
}

/** startTestManager 加上 backup 选项（test-kit 还没有这个选项时类型上也能写）。 */
export function startBackupManager(opts: TestManagerOptions & { backup?: BackupManagerOptions } = {}): Promise<TestManager> {
  return startTestManager(opts);
}

/** tm.app.backup；还没接进 startManager 时抛错（测试因此失败，而不是空过）。 */
export function backupOf(m: TestManager): BackupScheduler {
  const b = (m.app as unknown as { backup?: BackupScheduler }).backup;
  if (b === undefined || b === null) throw new Error('tm.app.backup 不存在：备份还没有接进 startManager');
  return b;
}

/** 向任意端口的后台发请求（第二个管理端用；test-kit 的 adminRequest 只对它自己起的管理端）。 */
export function adminHttpTo(
  port: number,
  method: string,
  urlPath: string,
  body?: unknown,
  cookie?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }> {
  const headers: Record<string, string> = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-deepsea-admin': '1' };
  if (cookie !== undefined) headers.cookie = cookie;
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  if (payload !== undefined) headers['content-type'] = 'application/json';
  if (payload !== undefined || method === 'POST' || method === 'PUT') headers['content-length'] = String(payload?.length ?? 0);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, setHost: false, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = text === '' ? undefined : JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}
