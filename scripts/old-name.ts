// pnpm old-name <命令>：旧名字的扫描、替换和核对（rename-to-deepsea design.md 决策 4）。逻辑见 lib/old-name.ts，例外见 lib/old-name-exceptions.ts。
//
//   scan [--summary]          列出例外之外的旧名字；有发现退出 1，没有退出 0
//   apply [路径...]           按三条规则替换受管文件（不给路径时是全部），跳过例外
//   verify <起点>[..<终点>]   只读，核对 diff 是不是纯机械替换；不给终点时拿工作区比；有手工改动退出 1
//
// 用法错误、路径不存在、范围写错、不是提交，都以 2 退出。
import { OLD_NAME_EXCEPTIONS } from './lib/old-name-exceptions.ts';
import {
  OldNameError,
  applyRepo,
  countLines,
  formatVerify,
  hasManualChanges,
  pathExists,
  scanRepo,
  summarize,
  verifyRepo,
} from './lib/old-name.ts';
import { REPO_ROOT } from './lib/run-vitest.ts';

const USAGE = ['用法：', '  pnpm old-name scan [--summary]', '  pnpm old-name apply [路径...]', '  pnpm old-name verify <起点>[..<终点>]'].join(
  '\n',
);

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

function apply(args: string[]): void {
  const bad = args.filter((a) => a.startsWith('-'));
  if (bad.length > 0) return usage(`apply 不认识的参数：${bad.join(' ')}`);
  const missing = args.filter((a) => !pathExists(REPO_ROOT, a));
  if (missing.length > 0) return usage(`路径不存在：${missing.join(' ')}`);
  const r = applyRepo(REPO_ROOT, args, OLD_NAME_EXCEPTIONS);
  for (const [file, n] of r.changed) console.log(`${String(n).padStart(5)}  ${file}`);
  console.log(`合计：${r.changed.length} 个文件，${r.total} 处`);
  process.exitCode = 0;
}

function verify(args: string[]): void {
  if (args.length !== 1) return usage('verify 要一个范围参数');
  const items = verifyRepo(REPO_ROOT, args[0]!, OLD_NAME_EXCEPTIONS);
  for (const line of formatVerify(items)) console.log(line);
  const manual = hasManualChanges(items);
  console.log(manual ? '有不是机械替换的改动（见上）' : '全部是机械替换');
  process.exitCode = manual ? 1 : 0;
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === 'scan') scan(rest);
    else if (command === 'apply') apply(rest);
    else if (command === 'verify') verify(rest);
    else usage(command === undefined ? '缺少命令' : `未知命令：${command}`);
  } catch (err) {
    if (!(err instanceof OldNameError)) throw err;
    usage(err.message);
  }
}

process.exitCode = 1;
setImmediate(main);
