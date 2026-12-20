// scripts/redact-recording.ts 的命令行行为。值都是编出来的假数据。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { makeTempDir } from '../packages/test-kit/src/index.ts';

const SCRIPT = fileURLToPath(new URL('./redact-recording.ts', import.meta.url));
const SECRET_EMAIL = 'someone.fake@example.org';
const SECRET_SESSION = '3f2b9c1e-7a4d-4e8b-9c0f-1a2b3c4d5e6f';

function run(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

function rawRecording(dir: string): string {
  const file = path.join(dir, 'raw.jsonl');
  const line = JSON.stringify({ type: 'system', session_id: SECRET_SESSION, note: SECRET_EMAIL });
  writeFileSync(file, `${JSON.stringify({ kind: 'meta', format: 1, args: [] })}\n${JSON.stringify({ t: 0, dir: 'out', line })}\n`);
  return file;
}

test('脱敏后写出，输出里没有原来的邮箱和会话 ID', () => {
  const dir = makeTempDir('redact');
  const out = path.join(dir, 'out.jsonl');
  const r = run(rawRecording(dir), out);
  expect(r.status, r.stderr).toBe(0);
  const text = readFileSync(out, 'utf8');
  expect(text).not.toContain(SECRET_EMAIL);
  expect(text).not.toContain(SECRET_SESSION);
});

test.each([
  ['没有参数', []],
  ['只有一个参数', ['a.jsonl']],
  ['多出参数', ['a.jsonl', 'b.jsonl', 'c.jsonl']],
  ['带选项', ['--force', 'a.jsonl']],
])('%s：用法错误，退出码 2', (_name, args) => {
  const r = run(...args);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('用法');
});

test('输出文件已存在时不覆盖', () => {
  const dir = makeTempDir('redact');
  const out = path.join(dir, 'out.jsonl');
  writeFileSync(out, 'keep');
  const r = run(rawRecording(dir), out);
  expect(r.status).toBe(2);
  expect(readFileSync(out, 'utf8')).toBe('keep');
});

test('输入不存在时报错', () => {
  const dir = makeTempDir('redact');
  const r = run(path.join(dir, 'missing.jsonl'), path.join(dir, 'out.jsonl'));
  expect(r.status).toBe(2);
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});

test('输入不是合法的录制时报错，错误信息不带原文', () => {
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'bad.jsonl');
  writeFileSync(input, `{"line": "${SECRET_EMAIL}"\n`);
  const r = run(input, path.join(dir, 'out.jsonl'));
  expect(r.status).toBe(1);
  expect(r.stderr).not.toContain(SECRET_EMAIL);
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});

test('脱敏后仍有残留时不写输出，也不打印残留内容', () => {
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'raw.jsonl');
  // 23 个字符的 token 不会被替换；JSON 编码后前面的 \n 转义让它在文本里连成 24 个字符，扫描会报出来。
  const line = JSON.stringify({ text: '\nAbCdEf0123456789GhIjKlM' });
  writeFileSync(input, `${JSON.stringify({ t: 0, dir: 'out', line })}\n`);
  const r = run(input, path.join(dir, 'out.jsonl'));
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('没有写输出');
  expect(r.stderr).not.toContain('AbCdEf0123456789GhIjKlM');
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});
