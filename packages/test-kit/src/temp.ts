// 测试临时目录和残留清理（design.md 决策 5，docs/review-and-testing.md「测试不能伤到宿主机和订阅」）。
//
// - 临时目录一律命名为 `deepsea-test-<运行编号>-<标签>-<随机>`，里面写一个 pid 文件，记录这次运行的主进程 PID。
// - 清理残留只动 `deepsea-test-` 开头的目录，并且只删 pid 文件里的进程已经不在的；
//   进程还在（可能是另一次正在跑的测试）、或者没有可读的 pid 文件（可能刚建好还没写入）的一律不碰。
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRunId, getRunPid } from './run.ts';

export const TEMP_PREFIX = 'deepsea-test-';
export const PID_FILE = 'deepsea-test.pid';

/** 进程是否还在。signal 0 只检查，不发信号；EPERM 说明进程存在但属于别的用户。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface MakeTempDirOptions {
  /** 放在哪个目录下，默认系统临时目录。 */
  root?: string;
  runId?: string;
  pid?: number;
}

/**
 * 系统临时目录的规范路径。Windows 上 os.tmpdir() 可能是 8.3 短名（GitHub 的 runner 上是 C:\Users\RUNNER~1\...），
 * 而中转端、Electron 报出来的家目录和路径是长名（runneradmin），两边拿字符串比较就对不上。
 */
export function canonicalTmpdir(): string {
  return realpathSync.native(os.tmpdir());
}

/** 建一个本次运行的临时目录，并写入 pid 文件。 */
export function makeTempDir(label = 'tmp', options: MakeTempDirOptions = {}): string {
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 24) || 'tmp';
  const runId = options.runId ?? getRunId();
  const root = options.root ?? canonicalTmpdir();
  const dir = mkdtempSync(path.join(root, `${TEMP_PREFIX}${runId}-${safeLabel}-`));
  writeFileSync(path.join(dir, PID_FILE), String(options.pid ?? getRunPid()));
  return dir;
}

function readPid(dir: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(path.join(dir, PID_FILE), 'utf8').trim();
  } catch {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) return undefined;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** 列出 root 下 `deepsea-test-` 开头的真实目录（符号链接不算，不跟随）。 */
function listTestDirs(root: string, prefix: string): string[] {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(root, name);
    try {
      if (lstatSync(full).isDirectory()) dirs.push(full);
    } catch {
      // 扫描期间被别人删掉了，跳过。
    }
  }
  return dirs;
}

export interface CleanupResult {
  removed: string[];
  kept: string[];
  /** 判定为残留但删除失败的目录（例如文件被占用）。 */
  failed: string[];
}

export interface CleanupOptions {
  root?: string;
  isAlive?: (pid: number) => boolean;
}

/** 删除进程已经不在的那些运行留下的临时目录。 */
export function cleanupStaleTempDirs(options: CleanupOptions = {}): CleanupResult {
  const root = options.root ?? os.tmpdir();
  const isAlive = options.isAlive ?? isProcessAlive;
  const result: CleanupResult = { removed: [], kept: [], failed: [] };
  for (const dir of listTestDirs(root, TEMP_PREFIX)) {
    const pid = readPid(dir);
    if (pid === undefined || isAlive(pid)) {
      result.kept.push(dir);
      continue;
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      result.removed.push(dir);
    } catch {
      result.failed.push(dir);
    }
  }
  return result;
}

/** 删除指定运行编号的全部临时目录，用于本次运行结束时的清理。 */
export function removeRunTempDirs(runId: string, root: string = os.tmpdir()): string[] {
  const removed: string[] = [];
  for (const dir of listTestDirs(root, `${TEMP_PREFIX}${runId}-`)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      removed.push(dir);
    } catch {
      // 留给下一次运行的残留清理。
    }
  }
  return removed;
}
