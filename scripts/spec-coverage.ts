// pnpm spec:coverage <变更名> [组号] [--strict]：列出变更规格里没有对应测试的场景。逻辑见 lib/spec-coverage.ts。
// 默认退出码 0；带 --strict 时有没对上的场景就以 1 退出。参数不对、变更或组不存在以 2 退出。
import { SpecToolError } from './lib/openspec-doc.ts';
import { REPO_ROOT } from './lib/run-vitest.ts';
import { formatCoverage, runCoverage } from './lib/spec-coverage.ts';

const USAGE = '用法：pnpm spec:coverage <变更名> [组号] [--strict]';

function main(): void {
  const args = process.argv.slice(2);
  const strict = args.includes('--strict');
  const rest = args.filter((a) => a !== '--strict');
  if (rest.length < 1 || rest.length > 2 || rest.some((a) => a.startsWith('-'))) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  try {
    const result = runCoverage(REPO_ROOT, rest[0]!, rest[1] ?? null);
    for (const line of formatCoverage(result, rest[1] !== undefined)) console.log(line);
    process.exitCode = strict && result.missing.length > 0 ? 1 : 0;
  } catch (err) {
    if (!(err instanceof SpecToolError)) throw err;
    console.error(`spec:coverage: ${err.message}\n${USAGE}`);
    process.exitCode = 2;
  }
}

process.exitCode = 1;
setImmediate(main);
