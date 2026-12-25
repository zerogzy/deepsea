// pnpm old-name scan：列出例外之外的旧名字（rename-to-deepsea design.md 决策 4）。逻辑见 lib/old-name.ts，例外见 lib/old-name-exceptions.ts。
//
//   scan [--summary]   有发现退出 1，没有退出 0
//
// 用法错误以 2 退出。改名时用过的 apply、verify 已删掉（tasks.md 8.4）。
import { OLD_NAME_EXCEPTIONS } from './lib/old-name-exceptions.ts';
import { countLines, scanRepo, summarize } from './lib/old-name.ts';
import { REPO_ROOT } from './lib/run-vitest.ts';

const USAGE = ['用法：', '  pnpm old-name scan [--summary]'].join('\n');

function usage(message: string): void {
  console.error(`old-name: ${message}\n${USAGE}`);
  process.exitCode = 2;
}

function scan(args: string[]): void {
  const summary = args.includes('--summary');
  if (args.some((a) => a !== '--summary')) return usage(`scan 不认识的参数：${args.filter((a) => a !== '--summary').join(' ')}`);
  const r = scanRepo(REPO_ROOT, OLD_NAME_EXCEPTIONS);
  if (summary) {
    for (const [token, n] of summarize(r.findings)) console.log(`${String(n).padStart(6)}  ${token}`);
  } else {
    for (const f of r.findings) console.log(f.line === 0 ? `${f.file}（文件名）: ${f.token}` : `${f.file}:${f.line}: ${f.token}`);
  }
  const files = new Set(r.findings.map((f) => f.file)).size;
  console.log(`合计：${r.findings.length} 处，${countLines(r.findings)} 行，${files} 个文件（扫过 ${r.scannedFiles} 个文本文件，跳过 ${r.binaryFiles.length} 个二进制文件）`);
  process.exitCode = r.findings.length > 0 ? 1 : 0;
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'scan') scan(rest);
  else usage(command === undefined ? '缺少命令' : `未知命令：${command}`);
}

process.exitCode = 1;
setImmediate(main);
