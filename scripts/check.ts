// pnpm check [文件…]：提交前跑类型检查和相关的单项测试，并列出改动。逻辑见 lib/check.ts。
// 通过以 0 退出；类型检查或测试失败以 1 退出；参数不对、git 出错以 2 退出。
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, type CommandResult } from './lib/check.ts';
import { devLogPath } from './lib/dev-log.ts';
import { REPO_ROOT } from './lib/run-vitest.ts';

function run(cmd: string, args: string[]): CommandResult {
  const r = spawnSync(cmd, args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (r.error) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function tscBin(): string {
  const pkgPath = fileURLToPath(import.meta.resolve('typescript/package.json'));
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin: { tsc: string } };
  return path.join(path.dirname(pkgPath), pkg.bin.tsc);
}

function main(): void {
  const log = devLogPath(REPO_ROOT, 'check');
  const print = (line: string): void => console.log(line);
  process.exitCode = runCheck(process.argv.slice(2), {
    git: (args) => run('git', args),
    typecheck: () => {
      print('类型检查…');
      return run(process.execPath, [tscBin(), '--noEmit', '-p', 'tsconfig.json']);
    },
    testRelated: (args) => {
      print(`单项测试（${args.length} 个参数）…`);
      return run(process.execPath, [path.join(REPO_ROOT, 'scripts', 'test-related.ts'), ...args]);
    },
    appendLog: (text) => appendFileSync(log.abs, text),
    logPath: log.rel,
    print,
  });
}

process.exitCode = 1;
setImmediate(main);
