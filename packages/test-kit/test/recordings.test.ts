// 已提交的录制文件都经过脱敏（design.md 决策 15）：扫描查不到邮箱、非占位 UUID 和形似 token 的字符串，
// 再脱敏一遍内容不变（说明账号配置列表等也已按规则处理过），格式是录制旁路写出的格式。
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { findSecrets, redactRecording, redactTranscript } from '../src/redact.ts';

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
const cliFiles = readdirSync(path.join(FIXTURES, 'claude-cli')).filter((f) => f.endsWith('.jsonl'));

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
    ]),
  );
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
