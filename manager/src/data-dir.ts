// 数据目录：init 和 serve 启动时的证书检查（p2-manager design.md 决策 2，规格 admin-console「初始化数据目录」
// 「中转端入口的证书」）。
//
// 目录里的文件：deepsea.db（及 -wal、-shm）、ca.crt、ca.key、agent-entry.crt、agent-entry.key、client-entry.crt、
// client-entry.key、audit/。私钥属于凭据（CLAUDE.md「凭据」）：写完 chmod 0600，不进日志和错误信息。
//
// init 的顺序：
//   1. 目录里已有 deepsea.db 就抛 InitError（退出码 2），不建也不改任何文件；
//   2. 校验用户名和密码，不合规抛 InitError（退出码 2），这时还没写任何文件；
//   3. 生成 CA 和两张入口证书，写数据库（默认设置、第一个管理员）。每个文件先写成同目录的临时文件再 rename，
//      deepsea.db 最后 rename；中途失败删掉这次写的全部文件（含临时文件），再把错误抛出；
//   4. 私钥 chmod 0600；Windows 上用 icacls 把目录权限收到当前用户（参数数组，不经 shell），skipAcl 只跳过这一步。
import { spawn } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { hashPassword, isValidPassword, isValidUsername } from './accounts/password.ts';
import { agentEntryHostnames, clientEntryHostnames, DEFAULT_SETTINGS, isSettingKey, isValidSetting, resolveSettings } from './settings.ts';
import type { Settings } from './settings.ts';
import { openStore } from './store/index.ts';
import { generateCa, issueServerCert } from './tls.ts';
import type { CertAndKey } from './tls.ts';

export const DB_FILE = 'deepsea.db';
export const CA_CERT_FILE = 'ca.crt';
export const CA_KEY_FILE = 'ca.key';
export const AGENT_ENTRY_CERT_FILE = 'agent-entry.crt';
export const AGENT_ENTRY_KEY_FILE = 'agent-entry.key';
export const CLIENT_ENTRY_CERT_FILE = 'client-entry.crt';
export const CLIENT_ENTRY_KEY_FILE = 'client-entry.key';
export const AUDIT_DIR = 'audit';

/** CA 有效期 10 年，入口证书 2 年；入口证书 30 天内过期时 serve 重签。 */
export const CA_VALID_DAYS = 3650;
export const ENTRY_CERT_VALID_DAYS = 730;
export const ENTRY_CERT_RENEW_DAYS = 30;

/** init 失败、要以给定退出码结束的情况。message 是给人看的中文，不含密码和私钥。 */
export class InitError extends Error {
  override name = 'InitError';
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** 跑一个外部命令（icacls）：参数数组，不经 shell。返回退出码。 */
export type RunCommand = (command: string, args: readonly string[]) => Promise<{ code: number | null }>;

export interface InitOptions {
  dataDir: string;
  username: string;
  password: string;
  /** 跳过 icacls（只给测试用：测试只用临时目录）。 */
  skipAcl?: boolean;
  /** 设置的初始值，没给的用默认值（测试用：端口填 0、加主机名）。 */
  settings?: Partial<Settings>;
  /** 当前时间（毫秒），默认 Date.now。 */
  now?: () => number;
  /** 默认 process.platform。 */
  platform?: NodeJS.Platform;
  /** 默认用 child_process.spawn 跑（不经 shell）。 */
  runCommand?: RunCommand;
  /** Windows 上 icacls 授权给谁：默认 `${USERDOMAIN}\${USERNAME}`，取自环境变量。 */
  aclPrincipal?: string;
  /** 测试用：每个文件 rename 到位之后调用，抛错模拟中途失败。 */
  afterFile?: (file: string) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** 证书的起始时间往前一小时，容忍各端时钟略有偏差。 */
const NOT_BEFORE_SLACK_MS = 60 * 60 * 1000;

/** 目录里已有数据库：init 不能再跑，serve 可以起。 */
export function isInitialized(dataDir: string): boolean {
  return existsSync(path.join(dataDir, DB_FILE));
}

/** 同目录下的临时文件名：<名字>.tmp-<随机>，失败时按前缀清理。 */
function tempName(file: string): string {
  return `${file}.tmp-${randomBytes(6).toString('hex')}`;
}

/** 写一个文件：先写临时文件再 rename。secret 为 true 时是私钥，写完 chmod 0600（mode 只对新建的文件生效）。 */
function writeAtomic(file: string, content: string, secret: boolean, written: string[]): void {
  const tmp = tempName(file);
  written.push(tmp);
  writeFileSync(tmp, content, { mode: secret ? 0o600 : 0o644, flag: 'wx' });
  if (secret) chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  written.push(file);
}

function defaultRunCommand(command: string, args: readonly string[]): Promise<{ code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, stdio: 'ignore', windowsHide: true });
    child.once('error', () => resolve({ code: null }));
    child.once('exit', (code) => resolve({ code }));
  });
}

/** 初始化数据目录，见文件头。 */
export async function initDataDir(options: InitOptions): Promise<void> {
  const dir = path.resolve(options.dataDir);
  // 1. 已初始化：先查，不建也不改任何文件
  if (isInitialized(dir)) throw new InitError('数据目录已初始化，没有做任何改动', 2);
  // 2. 校验输入，这时还没写任何文件
  if (!isValidUsername(options.username)) throw new InitError('用户名不合规：3 到 32 个字符，只能有字母、数字和 _ . -', 2);
  if (!isValidPassword(options.password)) throw new InitError('密码不合规：8 到 128 个字符', 2);
  const initial: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const [k, v] of Object.entries(options.settings ?? {})) {
    if (!isSettingKey(k) || !isValidSetting(k, v)) throw new InitError(`设置不合规：${isSettingKey(k) ? k : '未知的键'}`, 2);
    initial[k] = v;
  }
  const settings = resolveSettings(initial);
  const now = options.now ?? Date.now;
  const platform = options.platform ?? process.platform;

  const createdDir = !existsSync(dir);
  const written: string[] = [];
  try {
    mkdirSync(dir, { recursive: true });
    // 3. Windows 上先把目录权限收到当前用户，之后写的私钥都继承这份权限（参数数组，不经 shell）
    if (platform === 'win32' && options.skipAcl !== true) {
      const principal = options.aclPrincipal ?? aclPrincipalFromEnv();
      const run = options.runCommand ?? defaultRunCommand;
      const r = await run('icacls', [dir, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`]);
      if (r.code !== 0) throw new InitError('设置数据目录的权限失败（icacls）', 1);
    }
    // 4. CA 和两张入口证书
    const notBefore = new Date(now() - NOT_BEFORE_SLACK_MS);
    const ca = await generateCa({ commonName: 'DeepSea CA', validDays: CA_VALID_DAYS, notBefore });
    const agent = await issueServerCert(ca, agentEntryHostnames(settings), { validDays: ENTRY_CERT_VALID_DAYS, notBefore });
    const client = await issueServerCert(ca, clientEntryHostnames(settings), { validDays: ENTRY_CERT_VALID_DAYS, notBefore });
    const files: Array<[string, string, boolean]> = [
      [CA_KEY_FILE, ca.keyPem, true],
      [CA_CERT_FILE, ca.certPem, false],
      [AGENT_ENTRY_KEY_FILE, agent.keyPem, true],
      [AGENT_ENTRY_CERT_FILE, agent.certPem, false],
      [CLIENT_ENTRY_KEY_FILE, client.keyPem, true],
      [CLIENT_ENTRY_CERT_FILE, client.certPem, false],
    ];
    for (const [name, content, secret] of files) {
      writeAtomic(path.join(dir, name), content, secret, written);
      options.afterFile?.(name);
    }
    const auditDir = path.join(dir, AUDIT_DIR);
    if (!existsSync(auditDir)) {
      mkdirSync(auditDir);
      written.push(auditDir);
    }
    // 5. 数据库：建在临时文件里，写完默认设置和第一个管理员，关掉后最后 rename
    const dbFile = path.join(dir, DB_FILE);
    const tmpDb = tempName(dbFile);
    written.push(tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`);
    const passwordHash = await hashPassword(options.password);
    const store = openStore(tmpDb);
    try {
      store.transaction(() => {
        store.settings.setMany(settings as unknown as Record<string, unknown>);
        store.admins.insert({ username: options.username, passwordHash, createdAt: now() });
      });
    } finally {
      store.close();
    }
    renameSync(tmpDb, dbFile);
    written.push(dbFile);
    options.afterFile?.(DB_FILE);
  } catch (err) {
    removeWritten(written, createdDir ? dir : undefined);
    throw err;
  }
}

/** icacls 授权给谁：当前用户（USERDOMAIN\USERNAME）。 */
function aclPrincipalFromEnv(): string {
  const user = process.env.USERNAME;
  const domain = process.env.USERDOMAIN;
  if (user === undefined || user === '' || domain === undefined || domain === '') {
    throw new InitError('取不到当前用户名（USERDOMAIN、USERNAME），无法设置目录权限', 1);
  }
  return `${domain}\\${user}`;
}

/** 删掉这次写的文件（倒序）；目录是这次建的、而且已经空了，也删掉。 */
function removeWritten(written: string[], createdDir: string | undefined): void {
  for (const f of [...written].reverse()) {
    try {
      rmSync(f, { recursive: true, force: true });
    } catch {
      // 尽力清理
    }
  }
  if (createdDir !== undefined) {
    try {
      if (readdirSync(createdDir).length === 0) rmdirSync(createdDir);
    } catch {
      // 尽力清理
    }
  }
}

/** 入口证书的检查结果。 */
export interface EntryCertsResult {
  /** 重签了哪些（文件名，不含私钥内容）。 */
  reissued: string[];
  ca: string;
  agentEntry: { cert: string; key: string };
  clientEntry: { cert: string; key: string };
}

/**
 * serve 启动时检查两张入口证书：SAN 和设置不一致，或 ENTRY_CERT_RENEW_DAYS 天内过期，就用数据目录里的同一个 CA 重签
 * （先写临时文件再 rename，私钥 0600）。返回证书和私钥的 PEM。
 */
export async function ensureEntryCerts(
  dataDir: string,
  settings: Settings,
  now: () => number = Date.now,
  /** 使用端入口证书额外要带的主机名：公网入口的 frps 地址（p3b-vm-access 决策 7）。 */
  extra: { clientEntry?: readonly string[] } = {},
): Promise<EntryCertsResult> {
  const dir = path.resolve(dataDir);
  const ca: CertAndKey = {
    certPem: readFileSync(path.join(dir, CA_CERT_FILE), 'utf8'),
    keyPem: readFileSync(path.join(dir, CA_KEY_FILE), 'utf8'),
  };
  const caCert = new X509Certificate(ca.certPem);
  const reissued: string[] = [];
  const check = async (certFile: string, keyFile: string, hosts: string[]): Promise<{ cert: string; key: string }> => {
    const certPath = path.join(dir, certFile);
    const keyPath = path.join(dir, keyFile);
    let current: { cert: string; key: string } | undefined;
    if (existsSync(certPath) && existsSync(keyPath)) {
      current = { cert: readFileSync(certPath, 'utf8'), key: readFileSync(keyPath, 'utf8') };
      if (certStillGood(current.cert, caCert, hosts, now())) return current;
    }
    const notBefore = new Date(now() - NOT_BEFORE_SLACK_MS);
    const issued = await issueServerCert(ca, hosts, { validDays: ENTRY_CERT_VALID_DAYS, notBefore });
    const written: string[] = [];
    writeAtomic(keyPath, issued.keyPem, true, written);
    writeAtomic(certPath, issued.certPem, false, written);
    reissued.push(certFile);
    return { cert: issued.certPem, key: issued.keyPem };
  };
  const agentEntry = await check(AGENT_ENTRY_CERT_FILE, AGENT_ENTRY_KEY_FILE, agentEntryHostnames(settings));
  const clientHosts = clientEntryHostnames(settings);
  for (const h of extra.clientEntry ?? []) if (!clientHosts.some((x) => x.toLowerCase() === h.toLowerCase())) clientHosts.push(h);
  const clientEntry = await check(CLIENT_ENTRY_CERT_FILE, CLIENT_ENTRY_KEY_FILE, clientHosts);
  return { reissued, ca: ca.certPem, agentEntry, clientEntry };
}

/** 证书能接着用：由这个 CA 签发，SAN 正好是 hosts（不分顺序和大小写），离过期还有 ENTRY_CERT_RENEW_DAYS 天以上。 */
function certStillGood(certPem: string, caCert: X509Certificate, hosts: readonly string[], nowMs: number): boolean {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certPem);
  } catch {
    return false;
  }
  if (!cert.checkIssued(caCert) || !cert.verify(caCert.publicKey)) return false;
  if (Date.parse(cert.validTo) - nowMs < ENTRY_CERT_RENEW_DAYS * DAY_MS) return false;
  const want = new Set(hosts.map(sanKey));
  const have = new Set((cert.subjectAltName ?? '').split(',').map((s) => s.trim()).filter((s) => s !== '').map(sanEntryKey));
  return want.size === have.size && [...want].every((k) => have.has(k));
}

/** 设置里的主机名对应的 SAN 比较键：IP 写成 ip:<地址>，域名写成 dns:<小写>。 */
function sanKey(host: string): string {
  return net.isIP(host) !== 0 ? `ip:${host}` : `dns:${host.toLowerCase()}`;
}

/** X509Certificate.subjectAltName 的一项（"DNS:x"、"IP Address:1.2.3.4"）的比较键；不认识的类型原样保留，让比较不等。 */
function sanEntryKey(entry: string): string {
  if (entry.startsWith('DNS:')) return `dns:${entry.slice(4).toLowerCase()}`;
  if (entry.startsWith('IP Address:')) return `ip:${entry.slice(11)}`;
  return `other:${entry}`;
}
