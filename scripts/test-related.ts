// 单项测试（design.md 决策 4）：
//   pnpm test:related <改动的文件或目录...> [-- <vitest 选项...>]
// 改动的源文件交给 `vitest related`，按 import 依赖图找出受影响的单元和集成测试
// （改了 packages/protocol，引用它的三端测试都会被找出来）；
// 传入的目录（如当前能力的场景测试目录 <包>/test/scenarios/<能力名>/）展开成其中的全部文件，
// 测试文件本身也算 related，所以整个目录的场景测试都会跑。
// 端到端层始终排除；Linux 专有层只在 Linux 上存在（见 vitest.config.ts）。
import { spawnSync } from 'node:child_process';
import { parseRelatedArgs, UsageError } from './lib/related-args.ts';
import { REPO_ROOT, runVitest } from './lib/run-vitest.ts';

function existsInHead(relPath: string): boolean {
  const r = spawnSync('git', ['cat-file', '-e', `HEAD:${relPath}`], { cwd: REPO_ROOT, stdio: 'ignore' });
  return r.status === 0;
}

let parsed;
try {
  parsed = parseRelatedArgs(process.argv.slice(2), { root: REPO_ROOT, existsInHead });
} catch (err) {
  if (!(err instanceof UsageError)) throw err;
  console.error(`${err.message}\n用法：pnpm test:related <改动的文件或目录...> [-- <vitest 选项...>]`);
  process.exit(2);
}
process.exit(runVitest(['related', '--run', '--project', '!e2e', ...parsed.files, ...parsed.options]));
