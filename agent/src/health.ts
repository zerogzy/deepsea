// agent.health 的结果（p2-manager design.md 决策 13，规格 vm-health「健康信息」）。
//
// 每次调用时现取（并行）：
// - `claude --version`（VERSION_TIMEOUT_MS）：退出码 0 时取第一行非空的输出；
// - `claude auth status --json`（AUTH_TIMEOUT_MS）：输出是带布尔 loggedIn 的 JSON 对象才用。退出码 0 照用；退出码非 0 时
//   只认 loggedIn 为 false 的（没登录时 claude 打出 JSON 后以 1 退出，见录制 auth-status-logged-out），其余为 null；
// - 家目录的 statfs（总量 blocks×bsize，剩余 bavail×bsize：普通用户能用的）；
// - 内存：Linux 读 /proc/meminfo 的 MemTotal、MemAvailable，读不到或别的平台用 os.totalmem()、os.freemem()。
// 某一项取不到时这一项为 null，其余照常。
//
// 连接器和额度由后台维护：start() 时先跑一次，之后每 backgroundIntervalMs（默认 10 分钟）一次，结果和检查时间缓存起来，
// 随 agent.health 返回；还没检查过时为 null。上一轮还没跑完时跳过这一轮。background 为 false 时不跑（测试默认关，
// 要测的用例显式打开或调 refresh()）。
// 日志只记结果的类别（连接器个数、额度失败原因），不记账号信息和 token。
import { readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import { MAX_HEALTH_TEXT_LENGTH } from '@deepsea/protocol';
import type { AgentHealth, HealthAuth, QuotaError, QuotaWindow } from '@deepsea/protocol';
import { runClaudeCli } from './claude-cli.ts';
import type { CliProcess, SpawnClaudeCli } from './claude-cli.ts';
import type { ChildEnv } from './child-env.ts';
import type { AgentLogger } from './connection.ts';
import { checkConnectors, CONNECTORS_TIMEOUT_MS } from './connectors.ts';
import { checkQuota, QUOTA_TIMEOUT_MS } from './quota.ts';
import type { QuotaFetch } from './quota.ts';
import { readAgentVersion, readLastUpgrade } from './version.ts';

export const VERSION_TIMEOUT_MS = 10_000;
export const AUTH_TIMEOUT_MS = 15_000;
/** 连接器和额度的后台检查间隔。 */
export const BACKGROUND_INTERVAL_MS = 600_000;
/** 文本字段截到协议的上限，管理端才收。 */
const MAX_TEXT = MAX_HEALTH_TEXT_LENGTH;

export interface HealthTimeouts {
  versionMs: number;
  authMs: number;
  connectorsMs: number;
  quotaMs: number;
}

export interface HealthMonitorOptions {
  spawnCli: SpawnClaudeCli;
  /** 中转端的子进程环境，每次启动命令行时取一份。 */
  env: () => ChildEnv;
  /** statfs 看的目录（家目录）。 */
  homeDir: string;
  /** claude 的配置目录（读 .credentials.json）。 */
  claudeConfigDir: string;
  fetchQuota?: QuotaFetch;
  /** 默认 true。 */
  background?: boolean;
  backgroundIntervalMs?: number;
  timeouts?: Partial<HealthTimeouts>;
  /** 测试注入；默认按文件头的规则读。 */
  readMemory?: () => Promise<{ totalBytes: number; availableBytes: number } | null>;
  /** 启动了的命令行进程交给它（中转端关闭时结束还在跑的）。 */
  track?: (proc: CliProcess) => void;
  logger?: AgentLogger;
  /** 版本文件和最近一次升级的结果文件（p3b-vm-access 决策 9），默认见 version.ts。每次 health() 现读。 */
  versionFile?: string;
  lastUpgradeFile?: string;
}

const text = (v: unknown): string | null => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : null);
const count = (v: number): number | null => (Number.isSafeInteger(v) && v >= 0 ? v : null);

/** 解析 `claude auth status --json` 的输出（规则见文件头）。 */
export function parseAuthStatus(stdout: string, code: number | null): HealthAuth | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (typeof o.loggedIn !== 'boolean') return null;
  if (code !== 0 && o.loggedIn !== false) return null;
  return {
    loggedIn: o.loggedIn,
    authMethod: text(o.authMethod),
    email: text(o.email),
    orgId: text(o.orgId),
    orgName: text(o.orgName),
    subscriptionType: text(o.subscriptionType),
    planTier: text(o.planTier),
    loginExpiresAt: text(o.loginExpiresAt),
  };
}

/** 解析 /proc/meminfo 的 MemTotal、MemAvailable（kB）；缺一项就返回 null。 */
export function parseMeminfo(textContent: string): { totalBytes: number; availableBytes: number } | null {
  const kb = (key: string): number | null => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(textContent);
    return m === null ? null : Number(m[1]) * 1024;
  };
  const total = kb('MemTotal');
  const available = kb('MemAvailable');
  if (total === null || available === null) return null;
  const t = count(total);
  const a = count(available);
  return t === null || a === null || t === 0 ? null : { totalBytes: t, availableBytes: Math.min(a, t) };
}

async function defaultReadMemory(): Promise<{ totalBytes: number; availableBytes: number } | null> {
  if (process.platform === 'linux') {
    const fromProc = await readFile('/proc/meminfo', 'utf8').then(parseMeminfo, () => null);
    if (fromProc !== null) return fromProc;
  }
  const total = count(os.totalmem());
  const free = count(os.freemem());
  return total === null || free === null || total === 0 ? null : { totalBytes: total, availableBytes: Math.min(free, total) };
}

async function readDisk(dir: string): Promise<{ totalBytes: number; freeBytes: number } | null> {
  try {
    const s = await statfs(dir);
    const total = count(Number(s.blocks) * Number(s.bsize));
    const free = count(Number(s.bavail) * Number(s.bsize));
    if (total === null || free === null || total === 0) return null;
    return { totalBytes: total, freeBytes: Math.min(free, total) };
  } catch {
    return null;
  }
}

export class HealthMonitor {
  readonly #o: HealthMonitorOptions;
  readonly #t: HealthTimeouts;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running: Promise<void> | undefined;
  #closed = false;
  #connectors: string[] | null = null;
  #connectorsCheckedAt: string | null = null;
  #quota: { fiveHour: QuotaWindow; sevenDay: QuotaWindow } | null = null;
  #quotaError: QuotaError | null = null;
  #quotaCheckedAt: string | null = null;

  constructor(opts: HealthMonitorOptions) {
    this.#o = opts;
    this.#t = { versionMs: VERSION_TIMEOUT_MS, authMs: AUTH_TIMEOUT_MS, connectorsMs: CONNECTORS_TIMEOUT_MS, quotaMs: QUOTA_TIMEOUT_MS, ...opts.timeouts };
  }

  /** 开始后台检查（background 为 false 时什么都不做）。 */
  start(): void {
    if (this.#o.background === false || this.#timer !== undefined || this.#closed) return;
    void this.refresh();
    this.#timer = setInterval(() => void this.refresh(), this.#o.backgroundIntervalMs ?? BACKGROUND_INTERVAL_MS);
    this.#timer.unref?.();
  }

  /** 跑一轮连接器和额度的检查；上一轮还没跑完时等它，不另起一轮。 */
  refresh(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#running ??= this.#refreshOnce().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #refreshOnce(): Promise<void> {
    const { spawnCli, track, logger } = this.#o;
    await Promise.all([
      checkConnectors({ spawnCli, env: this.#o.env(), timeoutMs: this.#t.connectorsMs, ...(track === undefined ? {} : { onSpawn: track }) }).then((c) => {
        this.#connectors = c;
        this.#connectorsCheckedAt = new Date().toISOString();
        logger?.info('health_connectors_checked', { count: c === null ? null : c.length });
      }),
      checkQuota(this.#o.claudeConfigDir, this.#o.fetchQuota, this.#t.quotaMs).then((q) => {
        this.#quota = q.quota;
        this.#quotaError = q.quotaError;
        this.#quotaCheckedAt = new Date().toISOString();
        logger?.info('health_quota_checked', { error: q.quotaError });
      }),
    ]);
  }

  /** agent.health（见文件头）。 */
  async health(): Promise<AgentHealth> {
    const { spawnCli, track } = this.#o;
    const env = this.#o.env();
    const onSpawn = track === undefined ? {} : { onSpawn: track };
    const [version, auth, disk, memory] = await Promise.all([
      runClaudeCli(spawnCli, ['--version'], { timeoutMs: this.#t.versionMs, env, ...onSpawn }).then((r) => {
        if (r.code !== 0 || r.timedOut) return null;
        const line = r.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
        return line === undefined ? null : line.slice(0, MAX_TEXT);
      }),
      runClaudeCli(spawnCli, ['auth', 'status', '--json'], { timeoutMs: this.#t.authMs, env, ...onSpawn }).then((r) =>
        r.timedOut ? null : parseAuthStatus(r.stdout, r.code),
      ),
      readDisk(this.#o.homeDir),
      (this.#o.readMemory ?? defaultReadMemory)().catch(() => null),
    ]);
    return {
      claudeVersion: version,
      auth,
      disk,
      memory,
      connectors: this.#connectors,
      connectorsCheckedAt: this.#connectorsCheckedAt,
      quota: this.#quota,
      quotaError: this.#quotaError,
      quotaCheckedAt: this.#quotaCheckedAt,
      agentVersion: readAgentVersion(this.#o.versionFile),
      lastUpgrade: readLastUpgrade(this.#o.lastUpgradeFile),
    };
  }

  /** 停掉后台检查。 */
  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
