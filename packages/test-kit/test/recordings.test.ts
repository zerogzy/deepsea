// 已提交的录制文件都经过脱敏（design.md 决策 15）：扫描查不到邮箱、非占位 UUID 和形似 token 的字符串，
// 再脱敏一遍内容不变（说明账号配置列表等也已按规则处理过），格式是录制旁路写出的格式。
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { findSecrets, redactRecording } from '../src/redact.ts';

const DIR = fileURLToPath(new URL('../recordings/', import.meta.url));
const files = readdirSync(DIR).filter((f) => f.endsWith('.jsonl'));

test('设计决策 15 要求的 4 个场景都有录制', () => {
  expect(files).toEqual(expect.arrayContaining(['single.jsonl', 'two-turn.jsonl', 'interrupt.jsonl', 'bash.jsonl']));
});

describe.each(files)('%s', (name) => {
  const text = readFileSync(path.join(DIR, name), 'utf8');

  test('查不到邮箱和 token 形式的字符串', () => {
    expect(findSecrets(text)).toEqual([]);
  });

  test('再脱敏一遍内容不变', () => {
    expect(redactRecording(text)).toBe(text);
  });

  test('第一条是 meta，最后一条是退出记录', () => {
    const recs = text.trim().split('\n').map((l) => JSON.parse(l) as { kind?: string });
    expect(recs[0]?.kind).toBe('meta');
    expect(recs.at(-1)?.kind).toBe('exit');
  });
});
