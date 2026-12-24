// 已提交的录制文件都经过脱敏（design.md 决策 15）：扫描查不到邮箱、非占位 UUID 和形似 token 的字符串，
// 再脱敏一遍内容不变（说明账号配置列表等也已按规则处理过），格式是录制旁路写出的格式。
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { findSecrets, redactRecording, redactTranscript, Redactor } from '../src/redact.ts';

const DIR = fileURLToPath(new URL('../recordings/', import.meta.url));

/** 当前安装的 SDK 绑定的 claude 版本（SDK 的 package.json 里的 claudeCodeVersion）。 */
function sdkClaudeCodeVersion(): string {
  const entry = fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
  const pkg = JSON.parse(readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')) as {
    claudeCodeVersion: string;
  };
  return pkg.claudeCodeVersion;
}
const files = readdirSync(DIR).filter((f) => f.endsWith('.jsonl'));

test('P0 design.md 决策 15 和 P1a design.md 决策 11 要求的场景都有录制', () => {
  expect(files).toEqual(
    expect.arrayContaining([
      'single.jsonl',
      'two-turn.jsonl',
      'interrupt.jsonl',
      'bash.jsonl',
      'perm-allow.jsonl',
      'perm-deny.jsonl',
      'perm-interrupt.jsonl',
      'ask-question.jsonl',
      'plan-approve.jsonl',
      'controls.jsonl',
      'controls-reject.jsonl',
      'background-stop.jsonl',
      'resume-1.jsonl',
      'resume-2.jsonl',
      'auto-default.jsonl',
      // p1c-desktop-client design.md 决策 14
      'midturn.jsonl',
      'bg-after.jsonl',
      'thinking.jsonl',
      'fork-1.jsonl',
      'fork-2.jsonl',
      'stop-tasks.jsonl',
    ]),
  );
});

describe.each(files)('%s', (name) => {
  const text = readFileSync(path.join(DIR, name), 'utf8');

  test('查不到邮箱和 token 形式的字符串', () => {
    expect(findSecrets(text)).toEqual([]);
  });

  test('没有账号连接器的工具名（mcp__ 开头）', () => {
    expect(text).not.toMatch(/mcp__/);
  });

  test('再脱敏一遍内容不变', () => {
    expect(redactRecording(text)).toBe(text);
  });

  test('录制时的 claude 版本和当前 SDK 绑定的版本一致（升级 SDK 后要重新录制）', () => {
    const versions = [...text.matchAll(/\\"claude_code_version\\":\\"([^\\"]+)\\"/g)].map((m) => m[1]);
    expect(versions.length).toBeGreaterThan(0);
    expect(new Set(versions)).toEqual(new Set([sdkClaudeCodeVersion()]));
  });

  test('第一条是 meta，最后一条是退出记录', () => {
    const recs = text.trim().split('\n').map((l) => JSON.parse(l) as { kind?: string });
    expect(recs[0]?.kind).toBe('meta');
    expect(recs.at(-1)?.kind).toBe('exit');
  });
});

// ---------- 会话记录和 claude 命令行的录制（p1c-desktop-client 任务 2.3） ----------

const FIXTURES = fileURLToPath(new URL('../fixtures/', import.meta.url));
const transcripts = readdirSync(path.join(FIXTURES, 'transcripts')).filter((f) => f.endsWith('.jsonl'));
// manager/ 下是 p2-manager 的录制（和使用端假 claude 用的分开放，见 src/replay.ts 的 MANAGER_CLI_FIXTURES_DIR）
const cliFiles = [
  ...readdirSync(path.join(FIXTURES, 'claude-cli')).filter((f) => f.endsWith('.jsonl')),
  ...readdirSync(path.join(FIXTURES, 'claude-cli', 'manager'))
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => `manager/${f}`),
];

test('五个场景都有会话记录，命令行的录制齐全', () => {
  expect(transcripts).toEqual(
    expect.arrayContaining(['midturn.jsonl', 'bg-after.jsonl', 'thinking.jsonl', 'fork-1.jsonl', 'fork-2.jsonl', 'stop-tasks.jsonl']),
  );
  expect(cliFiles).toEqual(
    expect.arrayContaining([
      'title.jsonl',
      'context.jsonl',
      'models.jsonl',
      'btw.jsonl',
      'version.jsonl',
      'mcp-add.jsonl',
      'mcp-list.jsonl',
      'mcp-remove.jsonl',
      'plugin-list.jsonl',
      // p2-manager design.md 决策 18
      'manager/auth-login-incomplete.jsonl',
      'manager/auth-login-rejected.jsonl',
      'manager/auth-status-logged-out.jsonl',
      'manager/auth-logout.jsonl',
      'manager/auth-status.jsonl',
      'manager/mcp-list-vm.jsonl',
      'manager/auth-login-link-localhost.jsonl',
      'manager/mcp-list-connectors.jsonl',
      'manager/auth-logout-hang.jsonl',
    ]),
  );
});

test('额度接口的回应（quota.json）：查不到邮箱和 token 形式的字符串，再脱敏一遍不变，状态 200', () => {
  const text = readFileSync(path.join(FIXTURES, 'claude-cli', 'manager', 'quota.json'), 'utf8');
  expect(findSecrets(text)).toEqual([]);
  expect(`${JSON.stringify(new Redactor().value(JSON.parse(text)))}\n`).toBe(text);
  const q = JSON.parse(text) as { kind: string; status: number; claudeVersion: string; body: { five_hour?: unknown; seven_day?: unknown } };
  expect(q.kind).toBe('quota');
  expect(q.status).toBe(200);
  expect(q.claudeVersion).toContain(sdkClaudeCodeVersion());
  expect(q.body.five_hour).toBeDefined();
  expect(q.body.seven_day).toBeDefined();
});

test('auth status 的录制里账号字段是固定假值（p2-manager 任务 2.3）', () => {
  const recs = readFileSync(path.join(FIXTURES, 'claude-cli', 'manager', 'auth-status.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { dir?: string; line?: string });
  const status = JSON.parse(recs.filter((r) => r.dir === 'out').map((r) => r.line).join('\n')) as Record<string, unknown>;
  expect(status.loggedIn).toBe(true);
  expect(status.email).toBe('moor-test@example.invalid');
  expect(status.orgId).toBe('00000000-0000-0000-0000-000000000000');
  expect(status.orgName).toBe('Moor Test Org');
});

test('在真实录制上改出的故障录制，meta 里写明依据', () => {
  for (const name of ['auth-login-link-localhost', 'mcp-list-connectors', 'auth-logout-hang']) {
    const meta = JSON.parse(readFileSync(path.join(FIXTURES, 'claude-cli', 'manager', `${name}.jsonl`), 'utf8').split('\n')[0]!) as { basis?: unknown };
    expect(String(meta.basis ?? '')).toMatch(/在真实录制 \S+ 上修改/);
  }
});

// ---------- 账号的插件、连接器名单和用量百分比不进仓库（P0 用户决定；p2-manager 第 1 轮审查 E1、E3） ----------
// 依据：archive/2026-12-21-p0-relay-poc/design.md「账号的配置也不进仓库（用户决定，2026-12-21）」。
// 这里的判定和 src/redact.ts 分开写：脱敏规则漏了，检查不会因为规则相同而一起漏。

/** 录制里允许出现的 claude.ai 连接器名：都是编的假名（README「p2-manager 的命令行录制」）。 */
const FAKE_CONNECTORS = ['claude.ai Moor Test Docs', 'claude.ai Gmail'];
const managerCliFiles = cliFiles.filter((f) => f.startsWith('manager/'));

/**
 * 收集 JSON 值里键名含 utilization 或 percent（不分大小写）、值不是 0 的数字，返回 "路径=值"。
 * 字符串能解析成 JSON 的（录制每条的 line、工具结果里的 JSON）也递归查；数组元素沿用父键。
 * found 记下查到的这类数值（含 0）的个数，测试据此断言确实查到了东西。
 */
function nonZeroUsagePercents(v: unknown, where: string, found: { n: number }, key?: string): string[] {
  const isUsageKey = key !== undefined && /utilization|percent/i.test(key);
  if (typeof v === 'number') {
    if (!isUsageKey) return [];
    found.n++;
    return v === 0 ? [] : [`${where}=${v}`];
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s.startsWith('{') && !s.startsWith('[')) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      return [];
    }
    return nonZeroUsagePercents(parsed, `${where}<json>`, found, key);
  }
  if (Array.isArray(v)) return v.flatMap((e, i) => nonZeroUsagePercents(e, `${where}[${i}]`, found, key));
  if (v !== null && typeof v === 'object') {
    return Object.entries(v).flatMap(([k, e]) => nonZeroUsagePercents(e, `${where}.${k}`, found, k));
  }
  return [];
}

/** 一份录制（一行一条 JSON，或 quota.json 这样的一行 JSON）里所有不为 0 的用量百分比。 */
function nonZeroUsagePercentsInFile(file: string, found: { n: number }): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l, i) => nonZeroUsagePercents(JSON.parse(l), `${path.basename(file)}:${i + 1}`, found));
}

test('依据 P0 用户决定（账号的插件、连接器不进仓库）：管理端命令行录制里的 plugin: 条目只能是 plugin:moor-test: 开头', () => {
  let plugins = 0;
  for (const name of managerCliFiles) {
    const text = readFileSync(path.join(FIXTURES, 'claude-cli', name), 'utf8');
    for (const m of text.matchAll(/plugin:[^\s"\\]*/g)) {
      plugins++;
      expect(m[0], `${name} 里的 ${m[0]}`).toMatch(/^plugin:moor-test:/);
    }
  }
  // 前提：确实查到了 plugin: 条目（mcp-list-vm、mcp-list-connectors 里有）
  expect(plugins).toBeGreaterThan(0);
});

test('依据 P0 用户决定（账号的插件、连接器不进仓库）：管理端命令行录制里 claude.ai 开头的连接器名只能是假名单里的', () => {
  const seen = new Set<string>();
  for (const name of managerCliFiles) {
    const recs = readFileSync(path.join(FIXTURES, 'claude-cli', name), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { line?: unknown });
    for (const r of recs) {
      if (typeof r.line !== 'string' || !r.line.startsWith('claude.ai ')) continue;
      const connector = r.line.split(':')[0]!;
      seen.add(connector);
      expect(FAKE_CONNECTORS, `${name} 里的连接器 ${connector}`).toContain(connector);
    }
  }
  // 前提：确实查到了连接器行
  expect([...seen].sort()).toEqual([...FAKE_CONNECTORS].sort());
});

test('依据 P0 用户决定（用量百分比换成 0）：quota.json 里键名含 utilization、percent 的数值都是 0', () => {
  const found = { n: 0 };
  expect(nonZeroUsagePercentsInFile(path.join(FIXTURES, 'claude-cli', 'manager', 'quota.json'), found)).toEqual([]);
  // 前提：确实查到了这类数值（five_hour、seven_day、limits、seven_day_breakdown 等）
  expect(found.n).toBeGreaterThanOrEqual(10);
});

test('依据 P0 用户决定（用量百分比换成 0）：所有录制、会话记录、命令行录制里键名含 utilization、percent 的数值都是 0', () => {
  const all = [
    ...files.map((f) => path.join(DIR, f)),
    ...transcripts.map((f) => path.join(FIXTURES, 'transcripts', f)),
    ...cliFiles.map((f) => path.join(FIXTURES, 'claude-cli', f)),
  ];
  const found = { n: 0 };
  expect(all.flatMap((f) => nonZeroUsagePercentsInFile(f, found))).toEqual([]);
  // 前提：确实解析到了录制里嵌在 line 字符串中的 utilization
  expect(found.n).toBeGreaterThan(0);
});

test('使用端假 claude 读的 claude-cli/ 一层里，没有两份参数相同的录制（它按参数取排序后第一个匹配的）', () => {
  const top = cliFiles.filter((f) => !f.includes('/'));
  expect(top).toContain('mcp-list.jsonl');
  const argsOf = top.map((f) => JSON.stringify((JSON.parse(readFileSync(path.join(FIXTURES, 'claude-cli', f), 'utf8').split('\n')[0]!) as { args: unknown }).args));
  expect(new Set(argsOf).size).toBe(top.length);
});

describe.each(transcripts)('会话记录 %s', (name) => {
  const text = readFileSync(path.join(FIXTURES, 'transcripts', name), 'utf8');

  test('查不到邮箱和 token 形式的字符串', () => {
    expect(findSecrets(text)).toEqual([]);
  });

  test('没有账号连接器的工具名和账号同步的插件（mcp__、plugin:、claude_ai）', () => {
    expect(text).not.toMatch(/mcp__|plugin:|claude_ai/);
  });

  test('只有对话本身的条目（user、assistant、ai-title、last-prompt）', () => {
    const types = new Set(text.trim().split('\n').map((l) => (JSON.parse(l) as { type: string }).type));
    for (const t of types) expect(['user', 'assistant', 'ai-title', 'last-prompt']).toContain(t);
    expect(types.has('user') && types.has('assistant')).toBe(true);
  });

  test('再脱敏一遍内容不变', () => {
    expect(redactTranscript(text)).toBe(text);
  });
});

describe.each(cliFiles)('命令行录制 %s', (name) => {
  const text = readFileSync(path.join(FIXTURES, 'claude-cli', name), 'utf8');
  const recs = text.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

  test('查不到邮箱和 token 形式的字符串', () => {
    expect(findSecrets(text)).toEqual([]);
  });

  test('没有账号连接器的工具名（mcp__ 开头）', () => {
    expect(text).not.toMatch(/mcp__/);
  });

  test('再脱敏一遍内容不变', () => {
    expect(redactRecording(text)).toBe(text);
  });

  test('文件头写明命令、录制时间和版本，版本和当前 SDK 绑定的一致；最后一条是退出记录', () => {
    const meta = recs[0]!;
    expect(meta.kind).toBe('meta');
    expect(Array.isArray(meta.args)).toBe(true);
    expect(meta.command).toBe(['claude', ...(meta.args as string[])].join(' '));
    expect(String(meta.recordedAt)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(String(meta.claudeVersion)).toContain(sdkClaudeCodeVersion());
    expect(['vm-login', 'temp']).toContain(meta.config);
    expect(recs.at(-1)?.kind).toBe('exit');
  });
});
