// pnpm spec:brief <变更名> <组号>：打印做这一组要看的 tasks 原文、需求和设计决策。逻辑见 lib/spec-brief.ts。
// 参数不对、变更或组不存在时以 2 退出。
import { SpecToolError } from './lib/openspec-doc.ts';
import { REPO_ROOT } from './lib/run-vitest.ts';
import { buildBrief } from './lib/spec-brief.ts';

const USAGE = '用法：pnpm spec:brief <变更名> <组号>';

function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args.some((a) => a.startsWith('-'))) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    process.stdout.write(buildBrief(REPO_ROOT, args[0]!, args[1]!));
    process.exitCode = 0;
  } catch (err) {
    if (!(err instanceof SpecToolError)) throw err;
    console.error(`spec:brief: ${err.message}\n${USAGE}`);
    process.exitCode = 2;
  }
}

process.exitCode = 1;
setImmediate(main);
