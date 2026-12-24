// 镜像构建的固定输入（p3a-vm-infra design.md 决策 7；vm-image「下载的安装介质和运行时先校验哈希」）。
// 下载的文件和 SHA-256 都写死在这里；升级时改这里，镜像的输入哈希跟着变，会重新构建。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 一个要下载、校验的文件。 */
export interface DownloadItem {
  /** 缓存里的文件名，也写进清单。 */
  name: string;
  url: string;
  /** 小写十六进制。 */
  sha256: string;
}

/**
 * Ubuntu Server 24.04 的最新点版本（2026-12-24 取值）。
 * 来源：https://releases.ubuntu.com/24.04.5/SHA256SUMS
 */
export const UBUNTU_ISO: DownloadItem = {
  name: 'ubuntu-24.04.5-live-server-amd64.iso',
  url: 'https://releases.ubuntu.com/24.04.5/ubuntu-24.04.5-live-server-amd64.iso',
  sha256: '97f3d7ffb032c3eb3b23d2c8be9cc76e60c2c1f2c0146ba5ba9fe01cafae0fd8',
};

/**
 * Node 24.24.0 的 Linux x64 二进制包（2026-12-24 取值）。
 * 来源：https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
 */
export const NODE_TARBALL: DownloadItem = {
  name: 'node-v24.24.0-linux-x64.tar.xz',
  url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz',
  sha256: 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17',
};

export const NODE_VERSION = 'v24.24.0';
export const PNPM_VERSION = '11.5.2';

/** 仓库根目录。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
/** manager/hyperv：autoinstall、provision、guest 三个目录在它下面。 */
export const HYPERV_DIR = path.join(REPO_ROOT, 'manager', 'hyperv');

/**
 * 中转端包里放的文件（相对仓库根目录、`/` 分隔）：`git ls-files` 列出的文件里，
 * 根目录的 package.json、pnpm-lock.yaml、pnpm-workspace.yaml，以及 agent/、packages/protocol/ 下的
 * package.json 和 src/ 里除 `*.test.ts` 以外的文件。
 */
export function isAgentPackageFile(rel: string): boolean {
  if (rel === 'package.json' || rel === 'pnpm-lock.yaml' || rel === 'pnpm-workspace.yaml') return true;
  for (const pkg of ['agent', 'packages/protocol']) {
    if (rel === `${pkg}/package.json`) return true;
    if (rel.startsWith(`${pkg}/src/`) && !rel.endsWith('.test.ts')) return true;
  }
  return false;
}
