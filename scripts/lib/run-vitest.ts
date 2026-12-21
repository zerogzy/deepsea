// 用当前的 node 直接运行工作区里的 vitest，不经过 shell，参数原样传递。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function vitestBin(): string {
  // vitest 的 exports 只暴露 package.json，按其中的 bin 字段找到命令行入口。
  const pkgPath = fileURLToPath(import.meta.resolve('vitest/package.json'));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin: { vitest: string } };
  return path.join(path.dirname(pkgPath), pkg.bin.vitest);
}

export function runVitest(args: string[]): number {
  const result = spawnSync(process.execPath, [vitestBin(), ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
