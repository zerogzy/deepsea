// frpc 的版本、位置和校验（p3b-vm-access design.md 决策 7；规格 public-entry「frpc 是固定版本并经过校验」）。
//
// 版本、下载地址和 SHA-256 都写死在这里（和发布页的 frp_sha256_checksums.txt 核对过）。可执行文件放在仓库的
// manager/vendor/frp/（进 .gitignore，由 scripts/fetch-frp.ts 下载）。没有"frpc 路径"的设置：启动前按写死的哈希校验，
// 不在或哈希不对就不启动。
import { lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { sha256File } from '../hyperv/image/download.ts';

export const FRP_VERSION = '0.72.1';
export const FRP_ZIP_NAME = `frp_${FRP_VERSION}_windows_amd64.zip`;
export const FRP_ZIP_URL = `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/${FRP_ZIP_NAME}`;
export const FRP_ZIP_SHA256 = 'a84999c49c57a6a984b294b569b4432529a526d3772e213da21eb8a2802f4e25';

/** 从压缩包里取出的文件（压缩包里的相对路径 → 安装后的文件名、SHA-256）。 */
export interface FrpFile {
  /** 压缩包里的路径（tar 的成员名），例如 frp_0.72.1_windows_amd64/frpc.exe。 */
  member: string;
  /** 安装位置里的文件名。 */
  name: string;
  sha256: string;
}

export const FRP_FILES: readonly FrpFile[] = [
  { member: `frp_${FRP_VERSION}_windows_amd64/frpc.exe`, name: 'frpc.exe', sha256: '2963409d1b4cdc60b00b36993fae695b2de2c5bebeafec6fdafc7b2c57094583' },
  { member: `frp_${FRP_VERSION}_windows_amd64/frps.exe`, name: 'frps.exe', sha256: '19b609cf22836180c6727e05df3134d358290fe3ca148b7fa1debb747b2038bc' },
  { member: `frp_${FRP_VERSION}_windows_amd64/LICENSE`, name: 'LICENSE', sha256: 'c6596eb7be8581c18be736c846fb9173b69eccf6ef94c5135893ec56bd92ba08' },
];

export const FRPC_SHA256 = FRP_FILES[0]!.sha256;
export const FRPS_SHA256 = FRP_FILES[1]!.sha256;

/** 安装位置：仓库的 manager/vendor/frp/。 */
export const FRP_VENDOR_DIR = fileURLToPath(new URL('../../vendor/frp/', import.meta.url));

export type BinaryCheck = { ok: true; path: string } | { ok: false; reason: 'missing' | 'hash_mismatch' };

/** 校验一个可执行文件：在，而且 SHA-256 是写死的值。 */
export async function verifyBinary(path: string, sha256: string): Promise<BinaryCheck> {
  let st;
  try {
    st = await lstat(path);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  // 只认普通文件：链接、目录都算不在
  if (!st.isFile()) return { ok: false, reason: 'missing' };
  let actual: string;
  try {
    actual = await sha256File(path);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  return actual === sha256 ? { ok: true, path } : { ok: false, reason: 'hash_mismatch' };
}
