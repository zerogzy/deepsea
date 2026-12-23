// 中转端包的文件（p3a-vm-infra design.md 决策 7「输入和缓存」）：`git ls-files` 列出的文件里
// 按 inputs.ts 的 isAgentPackageFile 筛出来，路径相对仓库根目录、`/` 分隔。打包由 tar.ts 做（按路径排序）。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isAgentPackageFile, REPO_ROOT } from './inputs.ts';
import type { TarEntry } from './tar.ts';

/** 列出仓库里受 git 管理的文件（相对路径、`/` 分隔）。 */
export type FileLister = (repoRoot: string) => string[];

export const gitLsFiles: FileLister = (repoRoot) => {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter((f) => f !== '');
};

/** 中转端包的文件清单（排序后）。 */
export function agentPackageFiles(files: readonly string[]): string[] {
  return files.filter(isAgentPackageFile).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/** 读出中转端包的条目。列出的文件不在磁盘上（例如已删但没提交）时抛错。 */
export async function agentPackageEntries(repoRoot: string = REPO_ROOT, lister: FileLister = gitLsFiles): Promise<TarEntry[]> {
  return agentPackageFiles(lister(repoRoot)).map((rel) => ({
    path: rel,
    data: readFileSync(path.join(repoRoot, ...rel.split('/'))),
  }));
}
