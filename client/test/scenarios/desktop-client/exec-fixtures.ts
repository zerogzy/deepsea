// 第 12 组场景测试（exec-*.int.test.ts、exec-*.ui.test.ts）共用：claude 命令行录制的读取、带账号邮箱的模型列表录制、
// 记下 exec 输出的 ExecRemote、本用例的假 claude 调用。不依赖 Playwright 和 Electron。
//
// - claude 命令行的录制在 packages/test-kit/fixtures/claude-cli/（任务 2.3），期望值（标题、/context 的文字、旁问的回答、
//   模型列表）一律从录制里读，不手抄；
// - 模型列表：录下的 models.jsonl 里账号邮箱已脱敏成 "redacted"。规格「模型列表」要求初始化响应里带
//   deepsea-account@example.invalid：useAccountFixtures 把全部录制复制到测试自己的临时目录（deepsea-test- 前缀），只把
//   models.jsonl 初始化响应里的 account.email 换成这个地址，再把沙箱的 bin/claude 改指向这个目录（其余录制原样复制，
//   假 claude 的行为不变）。bin/claude 的写法和 ui-kit/sandbox.ts 的 prepareSandbox 相同，只换录制目录。
import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { makeTempDir, toPosixPath } from '../../../../packages/test-kit/src/index.ts';
import { CLAUDE_CLI_FIXTURES, FAKE_CLAUDE, shQuote } from '../../ui-kit/sandbox.ts';
import type { FakeClaudeCall, UiSandbox } from '../../ui-kit/sandbox.ts';
import type { ExecRemote, ExecStream } from './exec-api.ts';
import type { Json } from './chat-recording.ts';

/** 规格「模型列表」里初始化响应带的账号邮箱。 */
export const ACCOUNT_EMAIL = 'deepsea-account@example.invalid';

// ---------- claude 命令行的录制 ----------

export interface CliFixture {
  name: string;
  /** meta 行。 */
  meta: Json;
  args: string[];
  /** meta 之后的各行。 */
  records: Json[];
}

export function cliFixture(name: string): CliFixture {
  const lines = readFileSync(path.join(CLAUDE_CLI_FIXTURES, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Json);
  const meta = lines[0]!;
  expect(meta.kind).toBe('meta');
  return { name, meta, args: meta.args as string[], records: lines.slice(1) };
}

/** 录制里 claude 写到 stdout 的各行，解析成对象（不是 JSON 的跳过）。 */
export function cliOuts(f: CliFixture): Json[] {
  const out: Json[] = [];
  for (const r of f.records) {
    if (r.dir !== 'out') continue;
    try {
      out.push(JSON.parse(String(r.line)) as Json);
    } catch {
      // 不是 JSON 的行（--version 的输出）
    }
  }
  return out;
}

/** 录制里 stdout 的原文各行。 */
export function cliOutLines(f: CliFixture): string[] {
  return f.records.filter((r) => r.dir === 'out').map((r) => String(r.line));
}

/** 录制里唯一的 result 消息（--output-format json 时整个输出就是它）。 */
export function cliResult(f: CliFixture): Json {
  const results = cliOuts(f).filter((o) => o.type === 'result');
  expect(results.length).toBe(1);
  return results[0]!;
}

/** 录制里模型列表的初始化响应（control_response 的 response.response）。 */
export function initializeResponse(f: CliFixture): Json {
  const r = cliOuts(f).find((o) => o.type === 'control_response' && o.response?.subtype === 'success');
  expect(r).toBeDefined();
  return r!.response.response as Json;
}

/** /context 输出里「Estimated usage by category」表格的类别名，按顺序。 */
export function contextCategories(text: string): string[] {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^###\s+Estimated usage by category/.test(l));
  expect(start).toBeGreaterThanOrEqual(0);
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i]!.trim();
    if (l.startsWith('###')) break;
    if (!l.startsWith('|')) continue;
    const cell = l.split('|')[1]!.trim();
    if (cell === 'Category' || /^-+$/.test(cell)) continue;
    out.push(cell);
  }
  return out;
}

// ---------- 带账号邮箱的模型列表录制 ----------

/**
 * 复制全部录制到临时目录，models.jsonl 初始化响应里的 account.email 换成 ACCOUNT_EMAIL，
 * 沙箱的 bin/claude 改指向这个目录。返回新的录制目录。
 */
export function useAccountFixtures(sb: UiSandbox): string {
  return useFixtureDir(sb, (name, text) => (name === 'models.jsonl' ? withAccountEmail(text) : text), {});
}

/**
 * 复制全部录制到临时目录，models.jsonl 初始化响应的 commands 末尾加上 extra（模拟 VM 上的 claude 返回这些斜杠命令），
 * 沙箱的 bin/claude 改指向这个目录。返回新的录制目录。之后再取模型列表（和斜杠命令）时用的就是这一份。
 */
export function useExtraCommandFixtures(sb: UiSandbox, extra: Array<{ name: string; description: string }>): string {
  return useFixtureDir(sb, (name, text) => (name === 'models.jsonl' ? withExtraCommands(text, extra) : text), {});
}

/** models.jsonl 的全文，初始化响应的 commands 末尾加上 extra（其余不变）。 */
function withExtraCommands(text: string, extra: Array<{ name: string; description: string }>): string {
  let replaced = 0;
  const lines = text.split('\n').map((l) => {
    if (l.trim() === '') return l;
    const rec = JSON.parse(l) as Json;
    if (rec.dir !== 'out') return l;
    const msg = JSON.parse(String(rec.line)) as Json;
    const res = msg?.response?.response as Json | undefined;
    if (msg.type !== 'control_response' || res === undefined || !Array.isArray(res.models)) return l;
    // 录制的形态：初始化响应里有 commands 数组
    expect(Array.isArray(res.commands)).toBe(true);
    res.commands = [...(res.commands as Json[]), ...extra];
    replaced++;
    return JSON.stringify({ ...rec, line: JSON.stringify(msg) });
  });
  expect(replaced).toBe(1);
  return lines.join('\n');
}

/** 旁问的录制改出来的一份：参数去掉 --resume <ID> 和 --fork-session（对话还没开始时的旁问），其余照录制。 */
export const BTW_UNSTARTED_FIXTURE = 'deepsea-test-btw-unstarted.jsonl';

/**
 * 复制全部录制到临时目录，另加一份 BTW_UNSTARTED_FIXTURE（btw.jsonl 的 meta 参数去掉 --resume <ID> 和 --fork-session，
 * 回答照录制），沙箱的 bin/claude 改指向这个目录。没有这份录制时假 claude 匹配不到参数，不读 stdin 就退出。
 * 返回去掉之后的参数。
 */
export function useUnstartedBtwFixture(sb: UiSandbox): string[] {
  const text = readFileSync(path.join(CLAUDE_CLI_FIXTURES, 'btw.jsonl'), 'utf8');
  const lines = text.split('\n');
  const meta = JSON.parse(lines[0]!) as Json;
  const args = [...(meta.args as string[])];
  const i = args.indexOf('--resume');
  expect(i).toBeGreaterThanOrEqual(0);
  args.splice(i, 2);
  const j = args.indexOf('--fork-session');
  expect(j).toBeGreaterThanOrEqual(0);
  args.splice(j, 1);
  const newMeta = { ...meta, args, command: `claude ${args.join(' ')}`, basis: 'deepsea-test：btw.jsonl 去掉 --resume <ID> 和 --fork-session，测对话还没开始时的旁问' };
  useFixtureDir(sb, (_name, t) => t, { [BTW_UNSTARTED_FIXTURE]: [JSON.stringify(newMeta), ...lines.slice(1)].join('\n') });
  return args;
}

/** 复制全部录制（edit 可改内容）和 extra 到临时目录，沙箱的 bin/claude 改指向它。返回目录。 */
function useFixtureDir(sb: UiSandbox, edit: (name: string, text: string) => string, extra: Record<string, string>): string {
  const dir = makeTempDir('clifixtures');
  for (const name of readdirSync(CLAUDE_CLI_FIXTURES)) {
    if (!name.endsWith('.jsonl')) continue;
    writeFileSync(path.join(dir, name), edit(name, readFileSync(path.join(CLAUDE_CLI_FIXTURES, name), 'utf8')));
  }
  for (const [name, text] of Object.entries(extra)) writeFileSync(path.join(dir, name), text);
  const exe = (p: string): string => (process.platform === 'win32' ? toPosixPath(p) : p);
  const script = path.join(sb.bin, 'claude');
  writeFileSync(
    script,
    `#!/bin/sh\n${[
      `DEEPSEA_FAKE_CLAUDE_FIXTURES=${shQuote(dir)} DEEPSEA_FAKE_CLAUDE_LOG=${shQuote(sb.claudeCallsFile)} \\`,
      `MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' \\`,
      `exec ${shQuote(exe(process.execPath))} ${shQuote(FAKE_CLAUDE)} "$@"`,
    ].join('\n')}\n`,
  );
  chmodSync(script, 0o755);
  return dir;
}

/** models.jsonl 的全文，初始化响应里的 account.email 换成 ACCOUNT_EMAIL（其余不变）。 */
function withAccountEmail(text: string): string {
  let replaced = 0;
  const lines = text.split('\n').map((l) => {
    if (l.trim() === '') return l;
    const rec = JSON.parse(l) as Json;
    if (rec.dir !== 'out') return l;
    const msg = JSON.parse(String(rec.line)) as Json;
    const account = msg?.response?.response?.account as Json | undefined;
    if (msg.type !== 'control_response' || account === undefined) return l;
    // 录制的形态：account 里有 email（脱敏成占位）、organization、subscriptionType
    expect(typeof account.email).toBe('string');
    expect(account.subscriptionType).toBeDefined();
    account.email = ACCOUNT_EMAIL;
    replaced++;
    return JSON.stringify({ ...rec, line: JSON.stringify(msg) });
  });
  expect(replaced).toBe(1);
  return lines.join('\n');
}

// ---------- ExecRemote ----------

/** 包一层 ExecRemote：记下 exec 和 exec.stream 返回给主进程的全部输出（stdout、stderr）。 */
export function recordingRemote(r: ExecRemote): { remote: ExecRemote; outputs: string[] } {
  const outputs: string[] = [];
  const remote: ExecRemote = {
    async exec(command, stdin) {
      const res = await r.exec(command, stdin);
      outputs.push(res.out, res.err);
      return res;
    },
    async execStream(command, stdin) {
      const s: ExecStream = await r.execStream(command, stdin);
      s.on('data', (d: unknown) => outputs.push(String(d)));
      s.stderr.on('data', (d: unknown) => outputs.push(String(d)));
      return s;
    },
    toShell: (p) => r.toShell(p),
  };
  return { remote, outputs };
}

// ---------- 假 claude 的调用 ----------

/** 从现在起的假 claude 调用：返回一个函数，取这之后新增的调用。 */
export function callsFrom(source: () => FakeClaudeCall[]): () => FakeClaudeCall[] {
  const from = source().length;
  return () => source().slice(from);
}

/** 参数里 name 后面紧跟的那个值；没有 name 时为 undefined。 */
export function argAfter(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** 递归找满足条件的对象（ev 里按形状找数据用）。 */
export function findDeep(v: unknown, match: (o: Json) => boolean, depth = 0): Json | undefined {
  if (depth > 20 || v === null || typeof v !== 'object') return undefined;
  if (!Array.isArray(v) && match(v as Json)) return v as Json;
  for (const x of Object.values(v as Json)) {
    const f = findDeep(x, match, depth + 1);
    if (f !== undefined) return f;
  }
  return undefined;
}

/** 对象里所有叫 key 的字段的值（递归）。 */
export function valuesOfKey(v: unknown, key: string, depth = 0): unknown[] {
  if (depth > 20 || v === null || typeof v !== 'object') return [];
  const out: unknown[] = [];
  for (const [k, x] of Object.entries(v as Json)) {
    if (k === key) out.push(x);
    out.push(...valuesOfKey(x, key, depth + 1));
  }
  return out;
}
