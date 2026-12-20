// 单项测试（design.md 决策 4）：
//   pnpm test:related <改动的文件或目录...>
// 改动的源文件交给 `vitest related`，按 import 依赖图找出受影响的单元和集成测试
// （改了 packages/protocol，引用它的三端测试都会被找出来）；
// 传入的目录（如当前能力的场景测试目录 <包>/test/scenarios/<能力名>/）展开成其中的全部文件，
// 测试文件本身也算 related，所以整个目录的场景测试都会跑。
// 端到端层始终排除；Linux 专有层只在 Linux 上存在（见 vitest.config.ts）。
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, runVitest } from './lib/run-vitest.ts';

// 不进入依赖目录和本地配置目录，也不跟随符号链接（pnpm 在 Windows 上用 junction 链接依赖）。
const SKIP_DIRS = new Set(['node_modules', '.dev', '.git']);

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
}

function expand(target: string): string[] {
  const abs = path.resolve(REPO_ROOT, target);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) {
    // 已删除的文件也是一种改动，原样交给 vitest。
    return [abs];
  }
  if (!st.isDirectory()) return [abs];
  const out: string[] = [];
  walk(abs, out);
  return out;
}

// 以 - 开头的参数（如 --reporter=verbose）是 vitest 的选项，原样转交。
const args = process.argv.slice(2);
const options = args.filter((a) => a.startsWith('-'));
const targets = args.filter((a) => !a.startsWith('-'));
if (targets.length === 0) {
  console.error('用法：pnpm test:related <改动的文件或目录...>');
  process.exit(2);
}

const files = targets.flatMap(expand).map((f) => path.relative(REPO_ROOT, f).split(path.sep).join('/'));
process.exit(runVitest(['related', '--run', '--project', '!e2e', ...options, ...files]));
