// pnpm check [文件…]：提交前检查（fix/dev-scripts）。
//   1. 不带参数时，文件取工作区里改过和新增的（含已暂存的、未跟踪的）；带参数时原样交给 test:related；
//   2. 依次跑类型检查（同 pnpm typecheck）和 test:related，任何一步失败就停下，非 0 退出，
//      只打印失败的用例名、断言信息和位置；
//   3. 通过时打印一行结果，加上 git status --short 和 git diff HEAD --stat（含已暂存的改动）。
// 完整输出写进 .dev/tmp/check-<时间>.log，输出里给出路径。不做 git add、git commit。
// 跑命令、写日志都经 CheckDeps 注入，单元测试用假的。
import { formatFailures, parseTscErrors, parseVitestFailures, tailLines, type Failure } from './test-failures.ts';

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface CheckDeps {
  git: (args: string[]) => CommandResult;
  /** 跑类型检查：tsc --noEmit -p tsconfig.json。 */
  typecheck: () => CommandResult;
  /** 跑 node scripts/test-related.ts <args>。 */
  testRelated: (args: string[]) => CommandResult;
  /** 追加到本次的日志文件。 */
  appendLog: (text: string) => void;
  /** 日志文件相对仓库根的路径。 */
  logPath: string;
  print: (line: string) => void;
}

/** 失败时最多列几个用例；每个两行，加上头尾不超过 20 行。 */
export const MAX_FAILURES = 8;
/** 通过时 git status、git diff --stat 各最多打印几行。 */
export const MAX_GIT_LINES = 8;

/**
 * 从 `git status --porcelain=v1 -z -uall` 的输出取改过和新增的文件（含已暂存的、未跟踪的）。
 * 删掉的文件不算；改名的取新名字。
 * 文件名原样交给 test:related；以 - 开头的未跟踪文件名不会被当成 vitest 选项，靠的是 related-args 拒绝 `--` 之前以 - 开头的参数
 * （check 以 2 退出）。改 related-args 时要保留这一点。
 */
export function changedFiles(porcelainZ: string): string[] {
  const entries = porcelainZ.split('\0');
  const out: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.length < 4) continue;
    const x = e[0]!;
    const y = e[1]!;
    const file = e.slice(3);
    // 改名、复制后面跟着一项原名，跳过它。工作区里的改名（git add -N 之后，Y 为 R）也一样。
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
    if (x === '!' || x === 'D' || y === 'D') continue;
    if (!out.includes(file)) out.push(file);
  }
  return out;
}

function combined(r: CommandResult): string {
  return [r.stdout, r.stderr].filter((s) => s !== '').join('\n');
}

/** 超过 max 行时截短；keepLast 为 true 时保留最后一行（git diff --stat 的合计）。 */
function limitLines(text: string, max: number, keepLast = false): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '');
  if (lines.length <= max) return lines;
  const tail = keepLast ? [lines[lines.length - 1]!] : [];
  const head = lines.slice(0, max - 1 - tail.length);
  return [...head, `…另有 ${lines.length - head.length - tail.length} 行，见日志`, ...tail];
}

function reportFailures(deps: CheckDeps, step: string, failures: Failure[], output: string): void {
  deps.print(`check 失败：${step}（完整日志 ${deps.logPath}）`);
  if (failures.length > 0) {
    for (const l of formatFailures(failures, MAX_FAILURES)) deps.print(l);
  } else {
    deps.print('没解析出失败的用例，输出末尾：');
    for (const l of tailLines(output, 10)) deps.print(`  ${l}`);
  }
}

export function runCheck(argv: readonly string[], deps: CheckDeps): number {
  let files: string[];
  if (argv.length > 0) {
    files = [...argv];
  } else {
    const st = deps.git(['status', '--porcelain=v1', '-z', '-uall']);
    if (st.status !== 0) {
      deps.print(`check: git status 失败：${st.stderr.trim()}`);
      return 2;
    }
    files = changedFiles(st.stdout);
  }

  const tc = deps.typecheck();
  const tcOut = combined(tc);
  deps.appendLog(`$ tsc --noEmit -p tsconfig.json\n${tcOut}\n[退出码 ${tc.status}]\n`);
  if (tc.status !== 0) {
    reportFailures(deps, '类型检查', parseTscErrors(tcOut), tcOut);
    return 1;
  }

  let testSummary = '没有改动的文件，未跑单项测试';
  if (files.length > 0) {
    const tr = deps.testRelated(files);
    const trOut = combined(tr);
    deps.appendLog(`\n$ test:related ${files.join(' ')}\n${trOut}\n[退出码 ${tr.status}]\n`);
    if (tr.status === 2) {
      // test:related 的用法错误（路径不存在等），原样转述。
      deps.print(`check 失败：test:related 参数不对（完整日志 ${deps.logPath}）`);
      for (const l of tailLines(tr.stderr, 4)) deps.print(`  ${l}`);
      return 2;
    }
    if (tr.status !== 0) {
      reportFailures(deps, '单项测试', parseVitestFailures(trOut), trOut);
      return 1;
    }
    const tests = /^\s*Tests\s+(.+?)\s*$/m.exec(trOut.replace(/\u001b\[[0-9;]*m/g, ''));
    testSummary = tests === null ? '没有相关的测试' : `单项测试 ${tests[1]}`;
  }

  deps.print(`check 通过：类型检查，${testSummary}（${files.length} 个文件，日志 ${deps.logPath}）`);
  // 这两条只是列出改动，不看退出码：失败时少打印几行，不影响检查结果。
  const status = deps.git(['status', '--short']);
  const stat = deps.git(['diff', 'HEAD', '--stat']);
  deps.appendLog(`\n$ git status --short\n${status.stdout}\n$ git diff HEAD --stat\n${stat.stdout}\n`);
  for (const l of limitLines(status.stdout, MAX_GIT_LINES)) deps.print(l);
  for (const l of limitLines(stat.stdout, MAX_GIT_LINES, true)) deps.print(l);
  return 0;
}
