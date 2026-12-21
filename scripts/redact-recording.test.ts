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

// 假的账号文件：形状和开发 VM 上的一样，值都是编的。OAuth token 故意用全小写字母，第二层按格式认不出，只能靠第一层。
const FAKE_TOKEN = 'plainlowercasesecretvalue';
const FAKE_ORG_NAME = 'Fakeorg Robotics';
const FAKE_DISPLAY_NAME = 'Zed';

function accountFiles(dir: string, credentials: unknown = { claudeAiOauth: { accessToken: FAKE_TOKEN } }) {
  const claudeJson = path.join(dir, 'claude.json');
  const creds = path.join(dir, 'credentials.json');
  writeFileSync(
    claudeJson,
    JSON.stringify({
      userID: 'f'.repeat(64),
      oauthAccount: { emailAddress: SECRET_EMAIL, organizationName: FAKE_ORG_NAME, displayName: FAKE_DISPLAY_NAME },
    }),
  );
  writeFileSync(creds, JSON.stringify(credentials));
  return ['--claude-json', claudeJson, '--credentials', creds];
}

function spawnScript(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

/** 带上假的账号文件运行。 */
function run(...args: string[]) {
  return spawnScript([...accountFiles(makeTempDir('redact-account')), ...args]);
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
  ['选项缺值', ['a.jsonl', 'b.jsonl', '--claude-json']],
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
  // 15 个字符的一段不会被替换；JSON 编码后前面的 \n 转义让它在文本里连成 16 个字符，扫描会报出来。
  const line = JSON.stringify({ text: '\nABCDEF012345678' });
  writeFileSync(input, `${JSON.stringify({ t: 0, dir: 'out', line })}\n`);
  const r = run(input, path.join(dir, 'out.jsonl'));
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('没有写输出');
  expect(r.stderr).not.toContain('ABCDEF012345678');
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});

test.each([
  ['没给 --claude-json', ['--credentials']],
  ['没给 --credentials', ['--claude-json']],
])('%s：用法错误，退出码 2（不能悄悄少了第一层）', (_name, keep) => {
  const dir = makeTempDir('redact');
  const files = accountFiles(dir);
  const args: string[] = [];
  for (let i = 0; i < files.length; i += 2) if (keep.includes(files[i]!)) args.push(files[i]!, files[i + 1]!);
  const r = spawnScript([...args, rawRecording(dir), path.join(dir, 'out.jsonl')]);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('用法');
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});

test('账号文件里读不出 OAuth token 时报错，错误信息不带文件内容', () => {
  const dir = makeTempDir('redact');
  const r = spawnScript([
    ...accountFiles(dir, { somethingElse: { refreshToken: FAKE_TOKEN } }),
    rawRecording(dir),
    path.join(dir, 'out.jsonl'),
  ]);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('OAuth token');
  expect(r.stderr + r.stdout).not.toContain(FAKE_TOKEN);
  expect(r.stderr + r.stdout).not.toContain(SECRET_EMAIL);
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});

test('账号文件不存在时报错', () => {
  const dir = makeTempDir('redact');
  const r = spawnScript([
    '--claude-json',
    path.join(dir, 'missing.json'),
    '--credentials',
    path.join(dir, 'missing2.json'),
    rawRecording(dir),
    path.join(dir, 'out.jsonl'),
  ]);
  expect(r.status).toBe(2);
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});

test('第一层：账号的真实值（格式上认不出的 token、组织名）按账号文件精确替换，输出和日志里都没有；短的显示名不进第一层', () => {
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'raw.jsonl');
  const out = path.join(dir, 'out.jsonl');
  const line = JSON.stringify({
    type: 'assistant',
    text: `token ${FAKE_TOKEN.toUpperCase()} 属于 ${FAKE_ORG_NAME}，你好 ${FAKE_DISPLAY_NAME}！Zedd 不是名字。`,
  });
  writeFileSync(input, `${JSON.stringify({ t: 0, dir: 'out', line })}\n`);
  const r = spawnScript([...accountFiles(dir), input, out]);
  expect(r.status, r.stderr).toBe(0);
  const text = readFileSync(out, 'utf8');
  for (const v of [FAKE_TOKEN, FAKE_ORG_NAME, 'Fakeorg', 'Robotics']) expect(text.toLowerCase()).not.toContain(v.toLowerCase());
  expect(text).toContain(`你好 ${FAKE_DISPLAY_NAME}！Zedd 不是名字`);
  expect(r.stdout + r.stderr).not.toContain(FAKE_TOKEN);
});

test('残留只在拼起来的流式分片里时，报错说明在分片里，不打印残留内容', () => {
  // 名字里含 token 但不以秘密词结尾，脱敏的赋值规则不认，扫描的赋值规则认；拆成两片后，单看每条记录都扫描不出。
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'raw.jsonl');
  const secret = 'correcthorsebatterystaple';
  const piece = (p: string) =>
    JSON.stringify({
      t: 0,
      dir: 'out',
      line: JSON.stringify({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } },
      }),
    });
  writeFileSync(input, [piece('export api_tok'), piece(`ens_x=${secret}`)].join('\n') + '\n');
  const r = run(input, path.join(dir, 'out.jsonl'));
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('流式分片');
  expect(r.stderr).not.toContain(secret);
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});

test('驼峰词被切开的流式分片能正常脱敏写出，不被扫描误报（第 2 组第 6 轮安全-3）', () => {
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'raw.jsonl');
  const out = path.join(dir, 'out.jsonl');
  const pieces = ['use cach', 'eCreationEphemeral1hInputTokens', ' ok'];
  const lines = pieces.map((p) =>
    JSON.stringify({
      t: 0,
      dir: 'out',
      line: JSON.stringify({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } },
      }),
    }),
  );
  writeFileSync(input, `${lines.join('\n')}\n`);
  const r = run(input, out);
  expect(r.status, r.stderr).toBe(0);
  expect(readFileSync(out, 'utf8')).toContain('eCreationEphemeral1hInputTokens');
});
