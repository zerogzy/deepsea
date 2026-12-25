// 界面测试的沙箱（p1c design.md 决策 14）：test-kit 的 sandboxShell 之上，往 <沙箱>/bin 里放假的 claude 和 python3。
//
// - claude：一个 sh 脚本，转给 fake-claude.mjs（按参数回放 fixtures/claude-cli 的录制，调用记录写到 <沙箱>/claude-calls.jsonl）；
// - python3：转给 DEEPSEA_TEST_PYTHON 指定的解释器，没设时用 `py -3` 找到的那个（Linux 上用 PATH 里的 python3）；
//   找不到时 python3 以 1 退出并提示设 DEEPSEA_TEST_PYTHON，不跳过；
// - 依赖 python 的用例先调 assertSandboxPython：宿主机上 Python 的 expanduser 看 USERPROFILE，要确认它落在沙箱里。
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxShell, toPosixPath } from '../../../packages/test-kit/src/index.ts';
import type { SandboxShell } from '../../../packages/test-kit/src/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_CLAUDE = path.join(HERE, 'fake-claude.mjs');
export const CLAUDE_CLI_FIXTURES = path.resolve(HERE, '..', '..', '..', 'packages', 'test-kit', 'fixtures', 'claude-cli');

export interface UiSandbox extends SandboxShell {
  /** 假 claude 的调用记录文件。 */
  claudeCallsFile: string;
}

/** 假 claude 的一次调用。 */
export interface FakeClaudeCall {
  args: string[];
  stdin: string;
  /** 匹配到的录制文件名；匹配不到时为 null。 */
  fixture: string | null;
  code: number;
}

/** sh 的单引号引用。 */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

let pythonCache: { path: string } | { error: string } | undefined;

/** 找宿主机上的 Python 解释器（绝对路径）。 */
export function findHostPython(): { path: string } | { error: string } {
  if (pythonCache !== undefined) return pythonCache;
  const hint = '找不到 Python 解释器：请设环境变量 DEEPSEA_TEST_PYTHON 为 python 可执行文件的绝对路径';
  const override = process.env.DEEPSEA_TEST_PYTHON;
  if (override !== undefined && override !== '') {
    pythonCache = existsSync(override) ? { path: override } : { error: `${hint}（DEEPSEA_TEST_PYTHON=${override} 不存在）` };
    return pythonCache;
  }
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync('py', ['-3', '-c', 'import sys;print(sys.executable)'], { encoding: 'utf8', timeout: 15_000 })
        : execFileSync('python3', ['-c', 'import sys;print(sys.executable)'], { encoding: 'utf8', timeout: 15_000 });
    const p = out.trim();
    pythonCache = p !== '' && existsSync(p) ? { path: p } : { error: hint };
  } catch {
    pythonCache = { error: hint };
  }
  return pythonCache;
}

function writeScript(file: string, body: string): void {
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** 程序路径写进 sh 脚本：Windows 上转成 /c/... 形式。 */
const exePath = (p: string): string => (process.platform === 'win32' ? toPosixPath(p) : p);

/** 建界面测试的沙箱：sandboxShell 加假的 claude 和 python3。 */
export function prepareSandbox(dir: string): UiSandbox {
  const sb = sandboxShell(dir);
  const claudeCallsFile = path.join(sb.home, 'claude-calls.jsonl');
  writeFileSync(claudeCallsFile, '');
  // MSYS_NO_PATHCONV、MSYS2_ARG_CONV_EXCL：Git Bash 启动 Windows 的 node 时不改写像路径的参数
  writeScript(
    path.join(sb.bin, 'claude'),
    [
      `DEEPSEA_FAKE_CLAUDE_FIXTURES=${shQuote(CLAUDE_CLI_FIXTURES)} DEEPSEA_FAKE_CLAUDE_LOG=${shQuote(claudeCallsFile)} \\`,
      `MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' \\`,
      `exec ${shQuote(exePath(process.execPath))} ${shQuote(FAKE_CLAUDE)} "$@"`,
    ].join('\n'),
  );
  const py = findHostPython();
  writeScript(
    path.join(sb.bin, 'python3'),
    'path' in py
      ? `MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' exec ${shQuote(exePath(py.path))} "$@"`
      : `echo ${shQuote(py.error)} >&2\nexit 1`,
  );
  return { ...sb, claudeCallsFile };
}

/** 读假 claude 的调用记录。 */
export function claudeCalls(sb: UiSandbox): FakeClaudeCall[] {
  return readFileSync(sb.claudeCallsFile, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as FakeClaudeCall);
}

/** 在沙箱里跑一条命令（和中转端 exec 的启动方式相同）。 */
export function runInSandbox(sb: SandboxShell, command: string, input?: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(sb.shell, [...sb.shellArgs, command], { encoding: 'utf8', input, timeout: 30_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * 依赖 python 的用例先调它：沙箱里 python3 的 expanduser('~') 必须落在沙箱目录，否则判无效（抛错）。
 * 找不到 Python 时同样抛错，提示设 DEEPSEA_TEST_PYTHON。
 */
export function assertSandboxPython(sb: SandboxShell): void {
  const r = runInSandbox(sb, `python3 -c "import os;print(os.path.expanduser('~'))"`);
  if (r.status !== 0) throw new Error(`沙箱里的 python3 跑不起来（${r.status}）：${r.stderr.trim()}`);
  const home = path.resolve(r.stdout.trim());
  if (home !== path.resolve(sb.home)) throw new Error(`沙箱里 python3 的 ~ 是 ${home}，不在沙箱 ${sb.home} 里：用例无效`);
}
