// 生成使用端安装包的后台任务（p3b-vm-access design.md 决策 11；规格 client-package「在后台生成安装包」「安装包过期时提示」
// 「下载安装包」「安装包里没有凭据」）。
//
// 一次生成：
//   1. 拒绝的情况（按这个顺序查）：已有任务在跑 → busy；<electronDistDir> 不在 → client_build_unavailable；
//      地址取不到（address.ts）→ no_address。拒绝时记管理审计 client_package.build，outcome 是这个代码；
//   2. 在 <数据目录>\client-package\.tmp-<随机> 下写连接文件（connection.ts，地址和 <数据目录>\ca.crt 里的证书块），
//      起子进程 process.execPath [<buildScript>, '--connection', <连接文件>, '--out', <临时目录下的 out>]
//      （参数数组，不经 shell，cwd 是仓库根目录，stdout、stderr 合起来收着最后 OUTPUT_TAIL_LINES 行）；
//   3. 以 0 退出且 out 下正好一个 .zip：移到 <数据目录>\client-package\DeepSea-<使用端版本>-<UTC 时间>.zip，写 current.json，
//      删掉别的包；状态 succeeded。否则状态 failed，带输出的最后 OUTPUT_TAIL_LINES 行（或说明出了什么事的一行）；原来的包不动；
//   4. 不管成败删掉临时目录；记管理审计 client_package.build（带地址，不带 CA 内容）。
// 使用端版本取 <仓库根目录>\client\package.json 的 version。
// 启动时（start）清掉上次留下的 .tmp- 目录，删掉 current.json 没指向的 zip。
// 日志和审计里只有地址、文件名、版本、指纹和退出码；构建的输出只放在状态里给后台看。
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuditSink } from '../audit/index.ts';
import type { AuditTarget } from '../audit/types.ts';
import type { Clock } from '../clock.ts';
import { CA_CERT_FILE } from '../data-dir.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import { clientPackageUrl } from './address.ts';
import { caFingerprint, CONNECTION_FILE_NAME, renderConnectionFile } from './connection.ts';

/** 数据目录下放安装包的子目录。 */
export const CLIENT_PACKAGE_DIR = 'client-package';
/** 记当前包的文件（在 CLIENT_PACKAGE_DIR 下）。 */
export const CURRENT_FILE = 'current.json';
/** 生成时的临时目录名前缀（在 CLIENT_PACKAGE_DIR 下）。 */
export const TEMP_PREFIX = '.tmp-';
/** 失败时带的输出行数。 */
export const OUTPUT_TAIL_LINES = 20;
/** 包的文件名：DeepSea-<版本>-<YYYYMMDD>-<HHmmss>.zip（UTC）。 */
export const PACKAGE_NAME_RE = /^DeepSea-[0-9A-Za-z.+-]+-\d{8}-\d{6}\.zip$/;

/** 仓库根目录（这个文件在 manager/src/client-package/ 下）。 */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_BUILD_SCRIPT = path.join(REPO_ROOT, 'client', 'scripts', 'dist.mts');
const DEFAULT_ELECTRON_DIST = path.join(REPO_ROOT, 'client', 'node_modules', 'electron', 'dist');
const CLIENT_PACKAGE_JSON = path.join(REPO_ROOT, 'client', 'package.json');
const VERSION_RE = /^[0-9A-Za-z.+-]{1,64}$/;
/** 一行输出最多留这么多字符（超长的截断），未换行的半行最多攒这么多。 */
const MAX_LINE_CHARS = 1000;
/** 子进程退出后等输出流读完的时间（孙进程可能还拿着管道，不无限等）。 */
const DRAIN_MS = 2000;
const TARGET: AuditTarget = { type: 'infra', id: 'client-package', name: null };

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** 包的文件名：DeepSea-<version>-<YYYYMMDD>-<HHmmss>.zip，时间取 UTC。 */
export function packageFileName(version: string, ms: number): string {
  const d = new Date(ms);
  const day = `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `DeepSea-${version}-${day}-${time}.zip`;
}

/** current.json 的内容。 */
export interface CurrentPackage {
  fileName: string;
  url: string;
  /** connection.ts 的 caFingerprint。 */
  caFingerprint: string;
  clientVersion: string;
  /** ISO 字符串。 */
  builtAt: string;
}

/** idle：从没生成过（这次启动以来）；building：在跑；succeeded、failed：最近一次的结果。 */
export type BuildState = 'idle' | 'building' | 'succeeded' | 'failed';

export interface BuildFailure {
  /** ISO 字符串。 */
  at: string;
  /** 输出的最后 OUTPUT_TAIL_LINES 行（不含空行）；不是子进程非 0 退出时是说明出了什么事的一行。 */
  lines: string[];
}

export interface ClientPackageStatus {
  state: BuildState;
  /** 当前的包；current.json 不在、读不了或它指的 zip 不在时为 null。outdated：地址或 CA 指纹和现在的不同。 */
  current: (CurrentPackage & { outdated: boolean }) | null;
  /** 现在生成会用的地址；取不到时 null。 */
  wouldUse: { url: string } | null;
  /** state 为 failed 时有，否则 null。 */
  failure: BuildFailure | null;
}

/** 可注入的部分（StartManagerOptions.clientPackage）。 */
export interface ClientPackageOptions {
  /** 打包脚本，默认 <仓库根目录>\client\scripts\dist.mts。测试换成假的构建脚本（同样的命令行参数）。 */
  buildScript?: string;
  /** 这个目录不在时回 client_build_unavailable，默认 <仓库根目录>\client\node_modules\electron\dist。 */
  electronDistDir?: string;
}

export interface ClientPackageDeps extends ClientPackageOptions {
  dataDir: string;
  store: Store;
  clock: Clock;
  logger: Logger;
  audit?: AuditSink;
  /** 这次启动时生效的 clientEntry.hostnames（不是数据库里现在的值，见 address.ts）。 */
  clientEntryHostnames: () => readonly string[];
  /** 使用端入口实际监听的端口。 */
  clientEntryPort: () => number;
}

export type BuildStartResult = { ok: true } | { ok: false; error: 'busy' | 'no_address' | 'client_build_unavailable' };

export interface ClientPackageBuilder {
  status(): ClientPackageStatus;
  /** 开始一次生成（在后台跑）；actor 是点"生成"的管理员。 */
  build(actor: { id: number; username: string }): BuildStartResult;
  /** 当前包的绝对路径和文件名；没有时 null。 */
  currentFile(): { path: string; fileName: string } | null;
  /** 启动时调：清临时目录、删 current.json 没指向的 zip。 */
  start(): void;
  /** 测试的进程内句柄：正在跑的打包子进程的 PID。 */
  buildPid(): number | undefined;
  /** 等正在跑的任务结束（没有时立即 resolve）。 */
  idle(): Promise<void>;
  /** 结束正在跑的子进程（按 PID）并等它退出，删临时目录。 */
  close(): Promise<void>;
}

/** 构建失败，lines 是要给后台看的几行。 */
class BuildFailed extends Error {
  readonly lines: string[];
  readonly exitCode: number | null;
  constructor(lines: string[], exitCode: number | null = null) {
    super('build failed');
    this.lines = lines;
    this.exitCode = exitCode;
  }
}

/** 收着最后 max 行（非空、截到 MAX_LINE_CHARS）；每个流各有自己的半行。 */
class Tail {
  private readonly lines: string[] = [];
  private readonly partial = new Map<string, string>();
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }

  push(stream: string, chunk: string): void {
    const parts = ((this.partial.get(stream) ?? '') + chunk).split(/\r\n|\r|\n/);
    const rest = parts.pop() ?? '';
    for (const p of parts) this.add(p);
    this.partial.set(stream, rest.slice(-MAX_LINE_CHARS));
  }

  /** 收尾：把没换行的半行也算上。 */
  result(): string[] {
    for (const rest of this.partial.values()) this.add(rest);
    this.partial.clear();
    return [...this.lines];
  }

  private add(line: string): void {
    if (line.trim() === '') return;
    this.lines.push(line.slice(0, MAX_LINE_CHARS));
    if (this.lines.length > this.max) this.lines.shift();
  }
}

const errorCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : err instanceof Error ? err.name : typeof err;
};

/**
 * 结束打包子进程和它起的整棵进程树（统一审查 F14），等结束的动作做完。只在子进程还没退出时调：
 * 这时它的 PID 由 Node 持有、不会被复用。
 * - Windows：taskkill /PID <pid> /T /F。libuv 起的子进程在 Node 的作业对象里，结束 node 时作业里的后代一起结束，
 *   但脱离作业起的（detached 等）不会；/T 按父 PID 找后代，把它们也结束。限制同 test-kit processes.ts 的说明：
 *   父进程早已退出的进程记的父 PID 不会更新，碰巧等于树里某个 PID 时会被连带结束；打包进程树存在的时间很短。
 *   taskkill 起不来或失败时退回 child.kill()；
 * - 其他平台：子进程以 detached 启动、自成进程组，向整个进程组发 SIGKILL。
 */
function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { shell: false, stdio: 'ignore', windowsHide: true });
    const done = (ok: boolean): void => {
      if (!ok) child.kill();
      resolve();
    };
    tk.once('error', () => done(false));
    tk.once('exit', (code) => done(code === 0));
  });
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readClientVersion(): string {
  let v: unknown;
  try {
    v = (JSON.parse(readFileSync(CLIENT_PACKAGE_JSON, 'utf8')) as { version?: unknown }).version;
  } catch (err) {
    throw new BuildFailed([`读不了 client/package.json（${errorCode(err)}）`]);
  }
  if (typeof v !== 'string' || !VERSION_RE.test(v)) throw new BuildFailed(['client/package.json 里的 version 不合规']);
  return v;
}

function parseCurrent(text: string): CurrentPackage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const str = (k: string): string | null => (typeof r[k] === 'string' ? (r[k] as string) : null);
  const fileName = str('fileName');
  const url = str('url');
  const fp = str('caFingerprint');
  const clientVersion = str('clientVersion');
  const builtAt = str('builtAt');
  // 文件名按正式名字查：current.json 被手改成别的路径也不会读到包目录外面去
  if (fileName === null || !PACKAGE_NAME_RE.test(fileName) || url === null || fp === null || clientVersion === null || builtAt === null) return null;
  return { fileName, url, caFingerprint: fp, clientVersion, builtAt };
}

/** 先写临时文件再改名。 */
function writeFileAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function createClientPackageBuilder(deps: ClientPackageDeps): ClientPackageBuilder {
  const { dataDir, clock, logger } = deps;
  const buildScript = deps.buildScript ?? DEFAULT_BUILD_SCRIPT;
  const electronDistDir = deps.electronDistDir ?? DEFAULT_ELECTRON_DIST;
  const pkgDir = path.join(dataDir, CLIENT_PACKAGE_DIR);
  const currentPath = path.join(pkgDir, CURRENT_FILE);

  let state: BuildState = 'idle';
  let failure: BuildFailure | null = null;
  let running: Promise<void> | null = null;
  let child: ChildProcess | null = null;
  let closed = false;

  const urlNow = (): string | null => {
    try {
      return clientPackageUrl({ store: deps.store, clientEntryHostnames: deps.clientEntryHostnames, clientEntryPort: deps.clientEntryPort });
    } catch {
      return null;
    }
  };

  const fingerprintNow = (): string | null => {
    try {
      return caFingerprint(readFileSync(path.join(dataDir, CA_CERT_FILE), 'utf8'));
    } catch {
      return null;
    }
  };

  /** current.json 读得出来、它指的 zip 也在。 */
  const readCurrent = (): CurrentPackage | null => {
    let text: string;
    try {
      text = readFileSync(currentPath, 'utf8');
    } catch {
      return null;
    }
    const cur = parseCurrent(text);
    if (cur === null) return null;
    try {
      if (!statSync(path.join(pkgDir, cur.fileName)).isFile()) return null;
    } catch {
      return null;
    }
    return cur;
  };

  /** 删掉 keep 以外的正式包（keep 为 null 时全删）。 */
  const removeOtherPackages = (keep: string | null): void => {
    let names: string[];
    try {
      names = readdirSync(pkgDir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === keep || !PACKAGE_NAME_RE.test(n)) continue;
      try {
        rmSync(path.join(pkgDir, n), { force: true });
      } catch (err) {
        logger.warn('client_package_remove_failed', { fileName: n, error: errorCode(err) });
      }
    }
  };

  const audit = (actor: { id: number; username: string }, outcome: string, detail: Record<string, unknown>): void => {
    deps.audit?.admin({ actor, action: 'client_package.build', target: TARGET, detail, outcome });
  };

  /** 起打包子进程，等它退出；输出进 tail。返回退出码（被信号结束时 null）。 */
  const runChild = (connectionFile: string, outDir: string, tail: Tail): Promise<number | null> =>
    new Promise((resolve, reject) => {
      const c = spawn(process.execPath, [buildScript, '--connection', connectionFile, '--out', outDir], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        // 非 Windows 上自成进程组，关闭时连孙进程一起结束（killTree）
        detached: process.platform !== 'win32',
      });
      child = c;
      const ended: Array<Promise<void>> = [];
      for (const [name, stream] of [['stdout', c.stdout], ['stderr', c.stderr]] as const) {
        if (stream === null) continue;
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => tail.push(name, chunk));
        ended.push(new Promise((r) => stream.once('close', () => r())));
        stream.on('error', () => undefined);
      }
      c.once('error', (err) => {
        child = null;
        reject(new BuildFailed([`启动打包子进程失败（${errorCode(err)}）`]));
      });
      // 等退出用 exit（孙进程可能拿着管道，close 不一定来）；之后最多再等 DRAIN_MS 把输出读完
      c.once('exit', (code) => {
        child = null;
        let timer: NodeJS.Timeout | undefined;
        const drained = new Promise<void>((r) => {
          timer = setTimeout(r, DRAIN_MS);
          timer.unref();
        });
        void Promise.race([Promise.all(ended), drained]).then(() => {
          clearTimeout(timer);
          c.stdout?.destroy();
          c.stderr?.destroy();
          resolve(code);
        });
      });
    });

  const run = async (actor: { id: number; username: string }, url: string): Promise<void> => {
    let tempDir: string | null = null;
    let exitCode: number | null = null;
    try {
      mkdirSync(pkgDir, { recursive: true });
      tempDir = mkdtempSync(path.join(pkgDir, TEMP_PREFIX));
      let connection: string;
      let fingerprint: string;
      try {
        const caText = readFileSync(path.join(dataDir, CA_CERT_FILE), 'utf8');
        connection = renderConnectionFile(url, caText);
        fingerprint = caFingerprint(caText);
      } catch (err) {
        throw new BuildFailed([`写不出连接文件（${err instanceof Error && !('code' in err) ? err.message : errorCode(err)}）`]);
      }
      const clientVersion = readClientVersion();
      const connectionFile = path.join(tempDir, CONNECTION_FILE_NAME);
      writeFileSync(connectionFile, connection);
      const outDir = path.join(tempDir, 'out');
      mkdirSync(outDir);
      const tail = new Tail(OUTPUT_TAIL_LINES);
      logger.info('client_package_build_started', { url, clientVersion, by: actor.id });
      exitCode = await runChild(connectionFile, outDir, tail);
      const lines = tail.result();
      if (exitCode !== 0) throw new BuildFailed(lines.length > 0 ? lines : [`打包子进程以 ${exitCode ?? '信号'} 退出，没有输出`], exitCode);
      const zips = readdirSync(outDir).filter((n) => n.toLowerCase().endsWith('.zip'));
      if (zips.length !== 1) throw new BuildFailed([`打包结束了，但输出目录里有 ${zips.length} 个 zip（应该正好一个）`], exitCode);
      const builtAtMs = clock.now();
      const fileName = packageFileName(clientVersion, builtAtMs);
      renameSync(path.join(outDir, zips[0]!), path.join(pkgDir, fileName));
      const current: CurrentPackage = { fileName, url, caFingerprint: fingerprint, clientVersion, builtAt: new Date(builtAtMs).toISOString() };
      writeFileAtomic(currentPath, `${JSON.stringify(current, null, 2)}\n`);
      removeOtherPackages(fileName);
      state = 'succeeded';
      failure = null;
      logger.info('client_package_built', { fileName, url, clientVersion });
      audit(actor, 'ok', { url, fileName, clientVersion, caFingerprint: fingerprint });
    } catch (err) {
      const lines = err instanceof BuildFailed ? err.lines : [`生成失败（${errorCode(err)}）`];
      if (err instanceof BuildFailed) exitCode = err.exitCode ?? exitCode;
      state = 'failed';
      failure = { at: new Date(clock.now()).toISOString(), lines };
      logger.warn('client_package_build_failed', { url, exitCode, error: err instanceof BuildFailed ? 'build' : errorCode(err) });
      audit(actor, 'failed', { url, exitCode });
    } finally {
      if (tempDir !== null) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch (err) {
          logger.warn('client_package_cleanup_failed', { error: errorCode(err) });
        }
      }
    }
  };

  return {
    status() {
      const url = urlNow();
      const cur = readCurrent();
      return {
        state,
        current: cur === null ? null : { ...cur, outdated: cur.url !== url || cur.caFingerprint !== fingerprintNow() },
        wouldUse: url === null ? null : { url },
        failure: state === 'failed' ? failure : null,
      };
    },

    build(actor) {
      const refuse = (error: 'busy' | 'no_address' | 'client_build_unavailable', url: string | null): BuildStartResult => {
        audit(actor, error, { url });
        logger.info('client_package_build_refused', { error });
        return { ok: false, error };
      };
      if (running !== null || closed) return refuse('busy', urlNow());
      if (!isDirectory(electronDistDir)) return refuse('client_build_unavailable', urlNow());
      const url = urlNow();
      if (url === null) return refuse('no_address', null);
      state = 'building';
      failure = null;
      running = run(actor, url).finally(() => {
        running = null;
      });
      return { ok: true };
    },

    currentFile() {
      const cur = readCurrent();
      return cur === null ? null : { path: path.join(pkgDir, cur.fileName), fileName: cur.fileName };
    },

    start() {
      let names: string[];
      try {
        names = readdirSync(pkgDir);
      } catch {
        return;
      }
      for (const n of names) {
        if (!n.startsWith(TEMP_PREFIX)) continue;
        try {
          rmSync(path.join(pkgDir, n), { recursive: true, force: true });
        } catch (err) {
          logger.warn('client_package_cleanup_failed', { error: errorCode(err) });
        }
      }
      removeOtherPackages(readCurrent()?.fileName ?? null);
    },

    buildPid: () => child?.pid,

    async idle() {
      await running;
    },

    async close() {
      closed = true;
      if (child !== null) await killTree(child);
      await running;
    },
  };
}
