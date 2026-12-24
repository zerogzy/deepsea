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

// ---------- 多对文件和会话记录（p1c-desktop-client design.md 决策 14） ----------

function rawTranscript(dir: string, name = 'transcript.jsonl'): string {
  const file = path.join(dir, name);
  const lines = [
    { type: 'user', sessionId: SECRET_SESSION, uuid: '9a8b7c6d-1111-4222-8333-444455556666', message: { role: 'user', content: `mail ${SECRET_EMAIL}` } },
    { type: 'assistant', sessionId: SECRET_SESSION, parentUuid: '9a8b7c6d-1111-4222-8333-444455556666', message: { content: [{ type: 'text', text: 'ok' }] } },
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

test('会话记录：每行按 JSON 脱敏，输出里没有邮箱和会话 ID，行数不变', () => {
  const dir = makeTempDir('redact');
  const out = path.join(dir, 'out.jsonl');
  const r = run('--transcript', rawTranscript(dir), out);
  expect(r.status, r.stderr).toBe(0);
  const text = readFileSync(out, 'utf8');
  expect(text).not.toContain(SECRET_EMAIL);
  expect(text).not.toContain(SECRET_SESSION);
  const lines = text.trim().split('\n').map((l) => JSON.parse(l) as { parentUuid?: string; uuid?: string });
  expect(lines).toHaveLength(2);
  // 同一个文件里同一个 UUID 换成同一个占位符：parentUuid 仍指向上一条
  expect(lines[1]!.parentUuid).toBe(lines[0]!.uuid);
});

test('一次给录制和会话记录：同一个会话 ID 换成同一个占位 UUID', () => {
  const dir = makeTempDir('redact');
  const outRec = path.join(dir, 'rec.out.jsonl');
  const outTr = path.join(dir, 'tr.out.jsonl');
  const r = run(rawRecording(dir), outRec, '--transcript', rawTranscript(dir), outTr);
  expect(r.status, r.stderr).toBe(0);
  const rec = readFileSync(outRec, 'utf8').trim().split('\n')[1]!;
  const recSession = (JSON.parse((JSON.parse(rec) as { line: string }).line) as { session_id: string }).session_id;
  const trSession = (JSON.parse(readFileSync(outTr, 'utf8').split('\n')[0]!) as { sessionId: string }).sessionId;
  expect(recSession).toMatch(/^00000000-0000-4000-8000-\d{12}$/);
  expect(trSession).toBe(recSession);
});

test('分开两次运行时编号各自从 1 开始（所以要一次给全）', () => {
  const dir = makeTempDir('redact');
  const a = path.join(dir, 'a.jsonl');
  const b = path.join(dir, 'b.jsonl');
  expect(run(rawRecording(dir), a).status).toBe(0);
  const other = path.join(dir, 'other.jsonl');
  writeFileSync(other, `${JSON.stringify({ t: 0, dir: 'out', line: JSON.stringify({ session_id: '11111111-2222-4333-8444-555555555555' }) })}\n`);
  expect(run(other, b).status).toBe(0);
  expect(readFileSync(a, 'utf8')).toContain('00000000-0000-4000-8000-000000000001');
  expect(readFileSync(b, 'utf8')).toContain('00000000-0000-4000-8000-000000000001');
});

test.each([
  ['--transcript 缺输出', ['--transcript', 'a.jsonl']],
  ['--transcript 后面跟选项', ['--transcript', 'a.jsonl', '--claude-json']],
  ['录制的文件对不齐', ['a.jsonl', 'b.jsonl', 'c.jsonl', '--transcript', 'd.jsonl', 'e.jsonl']],
])('%s：用法错误，退出码 2', (_name, args) => {
  const r = run(...args);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('用法');
});

test('同一个输出给了两次时报错，不写输出', () => {
  const dir = makeTempDir('redact');
  const out = path.join(dir, 'out.jsonl');
  const r = run(rawRecording(dir), out, '--transcript', rawTranscript(dir), out);
  expect(r.status).toBe(2);
  expect(existsSync(out)).toBe(false);
});

test('其中一个文件脱敏后有残留时，一个输出都不写', () => {
  const dir = makeTempDir('redact');
  const bad = path.join(dir, 'bad.jsonl');
  writeFileSync(bad, `${JSON.stringify({ type: 'user', text: '\nABCDEF012345678' })}\n`);
  const good = path.join(dir, 'good.out.jsonl');
  const badOut = path.join(dir, 'bad.out.jsonl');
  const r = run(rawRecording(dir), good, '--transcript', bad, badOut);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('没有写输出');
  expect(r.stderr).not.toContain('ABCDEF012345678');
  expect(existsSync(good)).toBe(false);
  expect(existsSync(badOut)).toBe(false);
});

// ---------- 按字段的规则（p2-manager design.md 决策 18「录制」、任务 2.2） ----------

const AUTH_STATUS = {
  loggedIn: true,
  authMethod: 'claude.ai',
  apiProvider: 'firstParty',
  email: 'alice.real@corp-example.org',
  orgId: '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f',
  orgName: 'Acme Robotics',
  subscriptionType: 'max',
};

/** 写一个录制文件：meta 加上给定的 stdout 行，最后是退出记录。 */
function recordingWithOut(dir: string, outLines: string[], args: string[] = ['auth', 'status', '--json']): string {
  const file = path.join(dir, 'raw.jsonl');
  const recs = [
    { kind: 'meta', format: 1, args },
    ...outLines.map((line, i) => ({ t: i, dir: 'out', line })),
    { t: 99, kind: 'exit', code: 0, signal: null },
  ];
  writeFileSync(file, `${recs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return file;
}

/** 运行脚本脱敏，返回输出里 stdout 行。 */
function redactOut(input: string): string[] {
  const out = path.join(path.dirname(input), 'out.jsonl');
  const r = run(input, out);
  expect(r.status, r.stderr).toBe(0);
  return readFileSync(out, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { dir?: string; line?: string })
    .filter((rec) => rec.dir === 'out')
    .map((rec) => rec.line!);
}

test('auth status（一行 JSON）：email、orgId、orgName 换成固定假值，其余字段不变', () => {
  const lines = redactOut(recordingWithOut(makeTempDir('redact'), [JSON.stringify(AUTH_STATUS)]));
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toEqual({
    ...AUTH_STATUS,
    email: 'moor-test@example.invalid',
    orgId: '00000000-0000-0000-0000-000000000000',
    orgName: 'Moor Test Org',
  });
});

test('auth status（缩进 2 格的多行 JSON）：换成固定假值，行数不变', () => {
  const pretty = JSON.stringify(AUTH_STATUS, null, 2).split('\n');
  const lines = redactOut(recordingWithOut(makeTempDir('redact'), [...pretty, '']));
  expect(lines).toHaveLength(pretty.length + 1);
  const parsed = JSON.parse(lines.join('\n')) as Record<string, unknown>;
  expect(parsed.email).toBe('moor-test@example.invalid');
  expect(parsed.orgId).toBe('00000000-0000-0000-0000-000000000000');
  expect(parsed.orgName).toBe('Moor Test Org');
  expect(parsed.subscriptionType).toBe('max');
});

test('已脱敏的 auth status 录制再脱敏一遍，内容不变', () => {
  const dir = makeTempDir('redact');
  const first = path.join(dir, 'first.jsonl');
  expect(run(recordingWithOut(dir, JSON.stringify(AUTH_STATUS, null, 2).split('\n')), first).status).toBe(0);
  const second = path.join(dir, 'second.jsonl');
  const r = run(first, second);
  expect(r.status, r.stderr).toBe(0);
  expect(readFileSync(second, 'utf8')).toBe(readFileSync(first, 'utf8'));
});

test('授权链接（claude.ai 短链接、claude.com 的 /cai 路径）的查询部分换成固定假值', () => {
  const lines = redactOut(
    recordingWithOut(
      makeTempDir('redact'),
      [
        "Browser didn't open? Use the url below to sign in (c to copy)",
        'https://claude.ai/oauth/authorize?Xq7pLm2Rt9vZk4Wb8NcYd3Hs',
        'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&state=Pq8Rs7Tu6Vw5Xy4Za3',
      ],
      ['auth', 'login', '--claudeai'],
    ),
  );
  expect(lines[1]).toBe('https://claude.ai/oauth/authorize?moor-test-query');
  expect(lines[2]).toBe('https://claude.com/cai/oauth/authorize?moor-test-query');
});

test('授权链接里的 redirect_uri 保留，其余参数换掉；再脱敏一遍不变', () => {
  const dir = makeTempDir('redact');
  const link = 'https://claude.ai/oauth/authorize?code=true&state=Pq8Rs7Tu6Vw5Xy4Za3&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&scope=user';
  const first = path.join(dir, 'first.jsonl');
  expect(run(recordingWithOut(dir, [link], ['auth', 'login', '--claudeai']), first).status).toBe(0);
  const text = readFileSync(first, 'utf8');
  expect(text).toContain('https://claude.ai/oauth/authorize?moor-test-query&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback');
  expect(text).not.toContain('Pq8Rs7Tu6Vw5Xy4Za3');
  const second = path.join(dir, 'second.jsonl');
  expect(run(first, second).status).toBe(0);
  expect(readFileSync(second, 'utf8')).toBe(text);
});

test('反例：JSON 原文里字段名相同、但不是 auth status 结构的值，不换成固定假值', () => {
  const notStatus = { type: 'result', email: 'bob.real@corp-example.org', orgId: AUTH_STATUS.orgId, orgName: 'Foo Corp' };
  const lines = redactOut(recordingWithOut(makeTempDir('redact'), [JSON.stringify(notStatus)], ['-p']));
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  // 通用规则照样换掉了原值，只是不用 auth status 的固定假值。
  expect(parsed.email).not.toBe('moor-test@example.invalid');
  expect(parsed.email).not.toBe(notStatus.email);
  expect(parsed.orgName).not.toBe('Moor Test Org');
  expect(parsed.orgId).not.toBe('00000000-0000-0000-0000-000000000000');
  expect(parsed.orgId).not.toBe(notStatus.orgId);
});

test('反例：别的主机和路径上的链接，查询部分不换成固定假值', () => {
  const lines = redactOut(
    recordingWithOut(
      makeTempDir('redact'),
      ['https://claude.ai.example.invalid/oauth/authorize?abc=1', 'https://claude.ai/settings?tab=usage', 'http://claude.ai/oauth/authorize?abc=1'],
      ['auth', 'login', '--claudeai'],
    ),
  );
  for (const l of lines) expect(l).not.toContain('moor-test-query');
});

test('--json：按 JSON 值脱敏，写成一行', () => {
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'quota.json');
  writeFileSync(input, JSON.stringify({ kind: 'quota', status: 200, body: { five_hour: { resets_at: '2026-12-24T05:00:00Z' }, owner: SECRET_EMAIL } }));
  const out = path.join(dir, 'quota.out.json');
  const r = run('--json', input, out);
  expect(r.status, r.stderr).toBe(0);
  const text = readFileSync(out, 'utf8');
  expect(text).not.toContain(SECRET_EMAIL);
  expect(text).toBe(`${JSON.stringify(JSON.parse(text))}\n`);
  expect((JSON.parse(text) as { body: { five_hour: unknown } }).body.five_hour).toEqual({ resets_at: '2026-12-24T05:00:00Z' });
});

test('--json：不是 JSON 时以 1 退出，不写输出', () => {
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'quota.json');
  writeFileSync(input, `not json ${SECRET_EMAIL}`);
  const out = path.join(dir, 'quota.out.json');
  const r = run('--json', input, out);
  expect(r.status).toBe(1);
  expect(r.stderr).not.toContain(SECRET_EMAIL);
  expect(existsSync(out)).toBe(false);
});

test('会话记录里有一行不是 JSON 时报错，错误信息不带原文', () => {
  const dir = makeTempDir('redact');
  const input = path.join(dir, 'bad.jsonl');
  writeFileSync(input, `{"ok":1}\nnot json ${SECRET_EMAIL}\n`);
  const r = run('--transcript', input, path.join(dir, 'out.jsonl'));
  expect(r.status).toBe(1);
  expect(r.stderr).not.toContain(SECRET_EMAIL);
  expect(existsSync(path.join(dir, 'out.jsonl'))).toBe(false);
});
