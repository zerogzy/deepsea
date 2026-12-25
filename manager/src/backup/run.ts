// 一次备份（p3b-vm-access design.md 决策 12；规格 manager-backup「每天备份一次管理端的数据」「备份里的秘密不进日志」）。
//
// runBackup 的步骤（step 是 BackupStep，失败时报在哪一步）：
//   mkdir     建备份目录（recursive），再建 `.tmp-<名字>-<随机>`；备份目录不在数据目录下时，Windows 上用 icacls 把
//             备份目录和这个 .tmp- 目录（写任何文件之前）的权限都收到当前用户（参数数组，不经 shell；skipAcl 跳过）；
//   database  deepsea.db：node:sqlite 的 backup() 从打开着的连接导出一致的副本，读它的 user_version，改成 DELETE 日志
//             模式（备份里不留 -wal、-shm）；
//   certs     ca.*、agent-entry.*、client-entry.* 六个文件复制，私钥 chmod 0600；
//   frp_token frp/token 有的话复制到 frp/token，chmod 0600；
//   audit     audit/<YYYY-MM-DD>.jsonl：UTC 的今天和昨天的文件复制（还可能在追加）；更早的文件不会再变，用 link
//             建硬链接，建不了（不在同一个卷等）就复制；
//   manifest  写 manifest.json（BackupManifest）：只有文件名、大小和 SHA-256，没有内容；
//   rename    改名成 backupName(now)（同一分钟已有就加 -2、-3……）。
// 任何一步失败：删掉这次的 .tmp- 目录，返回 {ok: false, error, step}，不抛错。错误只归成 BackupErrorCategory，
// 不带 message（里面可能有路径以外的东西）。日志、审计由调用方（schedule.ts）写，这里不写。
// 保留天数的清理不在这里，在 schedule.ts（pruneBackups）。
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  createReadStream,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { listDays, utcDay } from '../audit/writer.ts';
import {
  AGENT_ENTRY_CERT_FILE,
  AGENT_ENTRY_KEY_FILE,
  AUDIT_DIR,
  CA_CERT_FILE,
  CA_KEY_FILE,
  CLIENT_ENTRY_CERT_FILE,
  CLIENT_ENTRY_KEY_FILE,
  DB_FILE,
} from '../data-dir.ts';
import type { RunCommand } from '../data-dir.ts';

/** 清单的文件名，在每份备份的根目录。 */
export const MANIFEST_FILE = 'manifest.json';
/** 写到一半的备份目录名的前缀：`.tmp-<名字>-<随机>`。启动时清掉。 */
export const BACKUP_TEMP_PREFIX = '.tmp-';
/** 写到一半的备份目录名的完整形状：`.tmp-<backupName>-<8 位小写十六进制>`（第 1 组是 backupName，不带 -2 这类序号）。 */
export const BACKUP_TEMP_RE = /^\.tmp-(\d{4}-\d{2}-\d{2}_\d{4})-[0-9a-f]{8}$/;
/** 数据目录里 frp 的 token 文件（相对路径，备份里同样的位置）。 */
export const FRP_TOKEN_REL = 'frp/token';
/** 正式名字：本地时间 YYYY-MM-DD_HHmm，同一分钟的第二份起加 -2、-3……。 */
export const BACKUP_NAME_RE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})(?:-(\d+))?$/;

/** 失败的类别：盘满、没权限、设置目录权限（icacls）失败、其他读写错误。 */
export type BackupErrorCategory = 'no_space' | 'permission' | 'acl' | 'io';

export type BackupStep = 'mkdir' | 'database' | 'certs' | 'frp_token' | 'audit' | 'manifest' | 'rename';

export interface BackupFileEntry {
  /** 相对备份根目录的路径，用 / 分隔，例如 deepsea.db、audit/2026-12-24.jsonl、frp/token。 */
  name: string;
  size: number;
  /** 小写十六进制。 */
  sha256: string;
}

export interface BackupManifest {
  version: 1;
  /** 备份开始的时间，ISO 字符串。 */
  at: string;
  /** 正式名字（目录名）。 */
  name: string;
  /** 备份里数据库的 PRAGMA user_version。 */
  dbUserVersion: number;
  /** 除 manifest.json 本身之外的全部文件，按 name 排序。 */
  files: BackupFileEntry[];
}

export interface RunBackupOptions {
  /** 数据目录（绝对路径）。 */
  dataDir: string;
  /** 备份目录（绝对路径），不在时建。 */
  backupDir: string;
  /** 管理端打开着的数据库连接（store.db），从它导出一致的副本。 */
  db: DatabaseSync;
  /** 备份开始的时间（毫秒），决定名字和清单里的 at、哪些审计文件算"今天"。 */
  now: number;
  /** 建硬链接，默认 fs.linkSync。测试注入抛错的，模拟不在同一个卷。 */
  link?: (existingPath: string, newPath: string) => void;
  /** 跳过 icacls（测试用临时目录）。 */
  skipAcl?: boolean;
  /** 默认 process.platform。 */
  platform?: NodeJS.Platform;
  /** 跑 icacls，默认用 child_process.spawn（不经 shell）。 */
  runCommand?: RunCommand;
  /** icacls 授权给谁，默认 `${USERDOMAIN}\${USERNAME}`。 */
  aclPrincipal?: string;
  /** 测试用：每一步开始前调用并等它；抛错按这一步失败（io）处理。测试要让它最终结束（放行或抛错）。 */
  onStep?: (step: BackupStep) => void | Promise<void>;
}

export type BackupResult =
  | {
      ok: true;
      /** 正式名字。 */
      name: string;
      /** 备份的绝对路径。 */
      path: string;
      at: number;
      /** 全部文件（含 manifest.json）的字节数之和。 */
      sizeBytes: number;
      manifest: BackupManifest;
    }
  | { ok: false; at: number; error: BackupErrorCategory; step: BackupStep };

const DAY_MS = 24 * 60 * 60 * 1000;

/** 证书和私钥：[文件名, 是不是私钥]。 */
const CERT_FILES: ReadonlyArray<readonly [string, boolean]> = [
  [CA_CERT_FILE, false],
  [CA_KEY_FILE, true],
  [AGENT_ENTRY_CERT_FILE, false],
  [AGENT_ENTRY_KEY_FILE, true],
  [CLIENT_ENTRY_CERT_FILE, false],
  [CLIENT_ENTRY_KEY_FILE, true],
];

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** 备份目录名：ms 对应的本地时间 YYYY-MM-DD_HHmm。 */
export function backupName(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** 解析正式名字，返回它的本地时间（分钟开始的毫秒）；不是正式名字（含 .tmp- 开头的）返回 undefined。 */
export function parseBackupName(name: string): number | undefined {
  const m = BACKUP_NAME_RE.exec(name);
  if (m === null) return undefined;
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  const t = new Date(y, mo - 1, d, h, mi);
  // 拒绝 13 月、25 点这类会被 Date 进位的名字
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d || t.getHours() !== h || t.getMinutes() !== mi) return undefined;
  return t.getTime();
}

/** 备份目录在数据目录里面（含相同）：数据目录的权限 init 时已经收过，不再 icacls。 */
function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** icacls 失败、取不到当前用户名。 */
class AclError extends Error {
  override name = 'AclError';
}

function categorize(err: unknown): BackupErrorCategory {
  if (err instanceof AclError) return 'acl';
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'no_space';
  if (code === 'EACCES' || code === 'EPERM') return 'permission';
  return 'io';
}

function defaultRunCommand(command: string, args: readonly string[]): Promise<{ code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, stdio: 'ignore', windowsHide: true });
    child.once('error', () => resolve({ code: null }));
    child.once('exit', (code) => resolve({ code }));
  });
}

function aclPrincipalFromEnv(): string {
  const user = process.env.USERNAME;
  const domain = process.env.USERDOMAIN;
  if (user === undefined || user === '' || domain === undefined || domain === '') throw new AclError('no principal');
  return `${domain}\\${user}`;
}

/** 复制一个文件（目标不能已存在）；secret 时 chmod 0600（复制带上源文件的权限位，再收一次）。 */
function copyFile(src: string, dest: string, secret: boolean): void {
  copyFileSync(src, dest, fsConstants.COPYFILE_EXCL);
  if (secret) chmodSync(dest, 0o600);
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const s = createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.once('error', reject);
    s.once('end', () => resolve(h.digest('hex')));
  });
}

/** dir 下的全部文件（相对路径，/ 分隔）：自己递归，不跟符号链接。 */
function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? e.name : `${prefix}/${e.name}`;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

/** 备份一次，见文件头。不抛错。 */
export async function runBackup(options: RunBackupOptions): Promise<BackupResult> {
  const at = options.now;
  const dataDir = path.resolve(options.dataDir);
  const backupDir = path.resolve(options.backupDir);
  const link = options.link ?? linkSync;
  let step: BackupStep = 'mkdir';
  let tmp: string | undefined;
  const enter = async (s: BackupStep): Promise<void> => {
    step = s;
    await options.onStep?.(s);
  };
  try {
    await enter('mkdir');
    mkdirSync(backupDir, { recursive: true });
    const restrict = (options.platform ?? process.platform) === 'win32' && options.skipAcl !== true && !isInside(dataDir, backupDir);
    const principal = restrict ? (options.aclPrincipal ?? aclPrincipalFromEnv()) : '';
    const restrictAcl = async (dir: string): Promise<void> => {
      const r = await (options.runCommand ?? defaultRunCommand)('icacls', [dir, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`]);
      if (r.code !== 0) throw new AclError('icacls failed');
    };
    if (restrict) await restrictAcl(backupDir);
    const base = backupName(at);
    tmp = path.join(backupDir, `${BACKUP_TEMP_PREFIX}${base}-${randomBytes(4).toString('hex')}`);
    mkdirSync(tmp);
    // 这次的备份目录在写任何文件之前再收一次（统一审查 S2）：备份目录上原有的、别的主体的显式 ACE，上面那次
    // /inheritance:r 去不掉，新建的目录会继承它们；这里去掉继承来的全部 ACE，只留运行管理端的用户。改名不改 ACL。
    if (restrict) await restrictAcl(tmp);

    // 数据库：从打开着的连接导出一致的副本，改成 DELETE 日志模式，备份里不留 -wal、-shm
    await enter('database');
    const dbCopy = path.join(tmp, DB_FILE);
    await sqliteBackup(options.db, dbCopy);
    let dbUserVersion: number;
    const copy = new DatabaseSync(dbCopy);
    try {
      dbUserVersion = Number((copy.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      copy.exec('PRAGMA journal_mode = DELETE');
    } finally {
      copy.close();
    }
    rmSync(`${dbCopy}-wal`, { force: true });
    rmSync(`${dbCopy}-shm`, { force: true });

    await enter('certs');
    for (const [name, secret] of CERT_FILES) copyFile(path.join(dataDir, name), path.join(tmp, name), secret);

    await enter('frp_token');
    const token = path.join(dataDir, ...FRP_TOKEN_REL.split('/'));
    if (existsSync(token)) {
      const dest = path.join(tmp, ...FRP_TOKEN_REL.split('/'));
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFile(token, dest, true);
    }

    // 审计：UTC 的今天和昨天的文件还可能在追加，复制；更早的不会再变，硬链接，建不了就复制
    await enter('audit');
    const srcAudit = path.join(dataDir, AUDIT_DIR);
    const destAudit = path.join(tmp, AUDIT_DIR);
    mkdirSync(destAudit);
    const recent = utcDay(at - DAY_MS);
    for (const day of listDays(srcAudit)) {
      const src = path.join(srcAudit, `${day}.jsonl`);
      const dest = path.join(destAudit, `${day}.jsonl`);
      if (day >= recent) {
        copyFile(src, dest, false);
        continue;
      }
      try {
        link(src, dest);
      } catch {
        rmSync(dest, { force: true });
        copyFile(src, dest, false);
      }
    }

    // 清单：只有文件名、大小和 SHA-256
    await enter('manifest');
    const files: BackupFileEntry[] = [];
    for (const rel of listFiles(tmp).sort()) {
      const abs = path.join(tmp, ...rel.split('/'));
      files.push({ name: rel, size: statSync(abs).size, sha256: await sha256File(abs) });
    }

    // 改名：同一分钟已有就加 -2、-3……；清单里的 name 是最后的名字
    await enter('rename');
    let name = base;
    for (let n = 2; existsSync(path.join(backupDir, name)); n++) name = `${base}-${n}`;
    const manifest: BackupManifest = { version: 1, at: new Date(at).toISOString(), name, dbUserVersion, files };
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    writeFileSync(path.join(tmp, MANIFEST_FILE), manifestText, { flag: 'wx' });
    const finalPath = path.join(backupDir, name);
    renameSync(tmp, finalPath);
    tmp = undefined;
    const sizeBytes = files.reduce((s, f) => s + f.size, 0) + Buffer.byteLength(manifestText);
    return { ok: true, name, path: finalPath, at, sizeBytes, manifest };
  } catch (err) {
    if (tmp !== undefined) {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // 尽力清理；下次启动时 cleanTempDirs 再清
      }
    }
    return { ok: false, at, error: categorize(err), step };
  }
}
