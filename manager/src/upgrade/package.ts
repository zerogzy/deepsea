// 管理端这份代码对应的中转端包（p3b-vm-access design.md 决策 9）：P3a 的 buildTar(await agentPackageEntries())，
// 版本是 tar 的 SHA-256 前 16 个十六进制字符。管理端启动时算一次，连同 tar 的内容留在内存里。
// 算不出来（不在 git 检出里、列不出文件）时返回 null，升级功能关闭。
import type { AgentUpgradePackage } from '../app.ts';
import { createHash } from 'node:crypto';
import { agentPackageEntries, gitLsFiles } from '../hyperv/image/agent-package.ts';
import type { FileLister } from '../hyperv/image/agent-package.ts';
import { REPO_ROOT } from '../hyperv/image/inputs.ts';
import { buildTar } from '../hyperv/image/tar.ts';

/** tar 的版本：SHA-256 的前 16 个小写十六进制字符。 */
export function packageVersion(tar: Uint8Array): string {
  return createHash('sha256').update(tar).digest('hex').slice(0, 16);
}

/** 算这份代码的中转端包；列不出文件、读不了时返回 null（不抛）。 */
export async function agentPackage(repoRoot: string = REPO_ROOT, lister: FileLister = gitLsFiles): Promise<AgentUpgradePackage | null> {
  try {
    const tar = buildTar(await agentPackageEntries(repoRoot, lister));
    return { version: packageVersion(tar), tar };
  } catch {
    return null;
  }
}
