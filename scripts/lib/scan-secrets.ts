// 凭据扫描：用固定版本的 gitleaks 扫所有分支的全部历史（fix/ci）。
// gitleaks 从官方 release 下载，SHA-256 写死在这里（取自该版本官方的 gitleaks_<版本>_checksums.txt）；
// 核对不上就不解压、不运行。有发现、下载失败、校验和不对都以非 0 退出。
// 下载、解压、运行都经 ScanDeps 注入，单元测试用假的，不下载真的包。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const GITLEAKS_VERSION = '8.30.1';

export interface GitleaksPackage {
  /** 官方 release 里的文件名。 */
  file: string;
  sha256: string;
  /** 解压后可执行文件的名字。 */
  binary: string;
}

const PACKAGES: Record<string, GitleaksPackage> = {
  'win32-x64': {
    file: `gitleaks_${GITLEAKS_VERSION}_windows_x64.zip`,
    sha256: 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e',
    binary: 'gitleaks.exe',
  },
  'linux-x64': {
    file: `gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz`,
    sha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    binary: 'gitleaks',
  },
};

export class ScanSecretsError extends Error {
  override name = 'ScanSecretsError';
}

export function gitleaksPackage(platform: string, arch: string): GitleaksPackage {
  const pkg = PACKAGES[`${platform}-${arch}`];
  if (pkg === undefined) throw new ScanSecretsError(`没有 ${platform}-${arch} 的 gitleaks 包，只支持 Windows x64 和 Linux x64`);
  return pkg;
}

export function downloadUrl(pkg: GitleaksPackage): string {
  return `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/${pkg.file}`;
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface ScanDeps {
  platform: string;
  arch: string;
  /** 工具目录，包解压到 <toolsDir>/gitleaks-<版本>/。 */
  toolsDir: string;
  /** 被扫描的仓库根目录。 */
  repoRoot: string;
  download: (url: string) => Promise<Uint8Array>;
  /** 把压缩包解压到目录。 */
  extract: (archive: string, destDir: string) => void;
  /** 运行 gitleaks，返回退出码。 */
  run: (binary: string, args: string[], cwd: string) => number;
  log: (message: string) => void;
  /** 只给测试用：覆盖写死的 SHA-256，好让假的压缩包能通过校验、走完解压流程。真实运行不设。 */
  expectedSha256?: string;
}

/** 返回 gitleaks 可执行文件的路径；不存在时下载、核对 SHA-256、解压。 */
export async function ensureGitleaks(deps: ScanDeps): Promise<string> {
  const pkg = gitleaksPackage(deps.platform, deps.arch);
  const dir = path.join(deps.toolsDir, `gitleaks-${GITLEAKS_VERSION}`);
  const binary = path.join(dir, pkg.binary);
  if (existsSync(binary)) return binary;

  const url = downloadUrl(pkg);
  deps.log(`scan:secrets: 下载 ${url}`);
  let data: Uint8Array;
  try {
    data = await deps.download(url);
  } catch (err) {
    throw new ScanSecretsError(`下载 gitleaks 失败：${err instanceof Error ? err.message : String(err)}`);
  }
  const actual = sha256Hex(data);
  const expected = deps.expectedSha256 ?? pkg.sha256;
  if (actual !== expected) {
    throw new ScanSecretsError(`gitleaks 包的 SHA-256 不对（期望 ${expected}，实际 ${actual}），不解压、不运行`);
  }

  // 先解压到临时目录再改名，中途失败不会留下一个看起来装好了的目录。
  const tmp = `${dir}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  try {
    const archive = path.join(tmp, pkg.file);
    writeFileSync(archive, data);
    const out = path.join(tmp, 'out');
    mkdirSync(out);
    deps.extract(archive, out);
    if (!existsSync(path.join(out, pkg.binary))) throw new ScanSecretsError(`解压后没有找到 ${pkg.binary}`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(out, dir);
    if (deps.platform !== 'win32') chmodSync(binary, 0o755);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return binary;
}

/** gitleaks 的参数：--redact 让输出里不出现秘密原文，--log-opts=--all 扫所有分支的全部历史。 */
export const GITLEAKS_ARGS = ['git', '--redact', '-v', '--no-banner', '--log-opts=--all', '.'];

/** 返回进程退出码：0 表示没有发现。 */
export async function scanSecrets(deps: ScanDeps): Promise<number> {
  let binary: string;
  try {
    binary = await ensureGitleaks(deps);
  } catch (err) {
    deps.log(`scan:secrets: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  let code: number;
  try {
    code = deps.run(binary, GITLEAKS_ARGS, deps.repoRoot);
  } catch (err) {
    deps.log(`scan:secrets: 运行 gitleaks 失败：${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (code !== 0) {
    deps.log(`scan:secrets: gitleaks 退出码 ${code}，有发现或运行出错，见上面的输出`);
    return code;
  }
  deps.log('scan:secrets: 没有发现');
  return 0;
}

/** 真实环境的依赖。 */
export function realDeps(repoRoot: string): ScanDeps {
  return {
    platform: process.platform,
    arch: process.arch,
    toolsDir: path.join(repoRoot, '.dev', 'tools'),
    repoRoot,
    download: async (url) => {
      const res = await fetch(url, { redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    extract: (archive, destDir) => {
      // Windows 自带的 bsdtar 能解 zip；不用 PATH 里的 tar，Git Bash 的 GNU tar 解不了 zip。
      const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      const r = spawnSync(tar, ['-xf', archive, '-C', destDir], { stdio: 'inherit' });
      if (r.error) throw r.error;
      if (r.status !== 0) throw new Error(`解压失败，退出码 ${r.status}`);
    },
    run: (binary, args, cwd) => {
      const r = spawnSync(binary, args, { cwd, stdio: 'inherit' });
      if (r.error) throw r.error;
      return r.status ?? 1;
    },
    log: (message) => console.error(message),
  };
}
