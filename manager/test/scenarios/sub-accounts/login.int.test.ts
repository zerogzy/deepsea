// 场景测试：sub-accounts / 子账号登录
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「子账号登录」，design.md 决策 4、6，client-api.ts 文件头的接口约定
// （检查顺序、16 KiB、400 bad_request、413 too_large、Cache-Control: no-store），tasks.md 6.1 的安全项（用户名不存在和密码不对：
// 状态码、除日期外的响应头、响应体逐字节相同；停用的子账号密码对也不签发凭据）。
//
// 要比较原始字节的（"密码不对""用户名不存在""请求体不对"）用 node:https 直接发；其余用 client-core 的 account-api。
// "不签发凭据"用 refresh_tokens 表的行数判断（只读）。
import { afterEach, expect, test } from 'vitest';
import { login } from '../../../../packages/client-core/src/account-api.ts';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { clientRaw, DAY, ep, headersWithoutDate, jsonOf, MINUTE, REFRESH_RE, refreshTokenRows } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const LOGIN = '/client/api/login';
const MAX_BODY = 16 * 1024;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

test('sub-accounts / 子账号登录 / 登录成功', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  await mgr.createSubAccount('alice', PASSWORD);

  const r = await login(ep(mgr), { username: 'alice', password: PASSWORD, clientVersion: 'deepsea-test-client/0.0.0' });
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(r.refreshToken).toMatch(REFRESH_RE);
  const expiresAt = Date.parse(r.expiresAt);
  expect(Number.isNaN(expiresAt)).toBe(false);
  expect(Math.abs(expiresAt - (clock.now() + 30 * DAY))).toBeLessThanOrEqual(MINUTE);
  expect(refreshTokenRows(mgr)).toBe(1);
});

test('sub-accounts / 子账号登录 / 登录成功（用户名不分大小写，响应带 Cache-Control: no-store）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const res = await clientRaw(mgr, LOGIN, { body: { username: 'ALICE', password: PASSWORD } });
  expect(res.status).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['content-type']).toMatch(/^application\/json/);
  expect(jsonOf(res)?.refreshToken).toMatch(REFRESH_RE);
});

test('sub-accounts / 子账号登录 / 密码不对', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);

  const res = await clientRaw(mgr, LOGIN, { body: { username: 'alice', password: 'deepsea-test-wrong-1' } });
  expect(res.status).toBe(401);
  expect(res.body.toString('utf8')).toBe('{"error":"bad_credentials"}');
  expect(res.headers['cache-control']).toBe('no-store');

  // 经 account-api 也是 401 bad_credentials
  const r = await login(ep(mgr), { username: 'alice', password: 'deepsea-test-wrong-2' });
  expect(r).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
  expect(refreshTokenRows(mgr)).toBe(0);
});

test('sub-accounts / 子账号登录 / 用户名不存在', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);

  const wrongPassword = await clientRaw(mgr, LOGIN, { body: { username: 'alice', password: 'deepsea-test-wrong-1' } });
  const noUser = await clientRaw(mgr, LOGIN, { body: { username: 'nobody', password: 'deepsea-test-wrong-1' } });

  expect(noUser.status).toBe(401);
  expect(noUser.status).toBe(wrongPassword.status);
  // 响应体逐字节相同
  expect(noUser.body.equals(wrongPassword.body), `${noUser.body.toString('utf8')} vs ${wrongPassword.body.toString('utf8')}`).toBe(true);
  // 响应头除了 date 以外相同（名、值、顺序）
  expect(headersWithoutDate(noUser)).toEqual(headersWithoutDate(wrongPassword));
  expect(refreshTokenRows(mgr)).toBe(0);
});

test('sub-accounts / 子账号登录 / 子账号已停用', async () => {
  mgr = await startTestManager();
  const id = await mgr.createSubAccount('alice', PASSWORD);
  const s = await mgr.adminSession();
  expect((await s.post(`/admin/api/sub-accounts/${id}/disable`)).status).toBe(204);

  const r = await login(ep(mgr), { username: 'alice', password: PASSWORD });
  expect(r).toEqual({ ok: false, status: 403, error: 'disabled' });
  // 不签发凭据
  const raw = await clientRaw(mgr, LOGIN, { body: { username: 'alice', password: PASSWORD } });
  expect(raw.status).toBe(403);
  expect(jsonOf(raw)).toEqual({ error: 'disabled' });
  expect(raw.body.toString('utf8')).not.toContain('deepsea_rt_');
  expect(refreshTokenRows(mgr)).toBe(0);
});

test('sub-accounts / 子账号登录 / 子账号已停用（密码不对时仍回 401，不暴露已停用）', async () => {
  // 加的反例：设计里只有"密码对但已停用"才回 disabled
  mgr = await startTestManager();
  const id = await mgr.createSubAccount('alice', PASSWORD);
  const s = await mgr.adminSession();
  expect((await s.post(`/admin/api/sub-accounts/${id}/disable`)).status).toBe(204);

  const r = await login(ep(mgr), { username: 'alice', password: 'deepsea-test-wrong-1' });
  expect(r).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
});

test('sub-accounts / 子账号登录 / 请求体不对', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);

  // 不是 JSON（用户名和密码都是对的，只是 JSON 没写完）
  const truncated = `{"username":"alice","password":"${PASSWORD}"`;
  const bad = await clientRaw(mgr, LOGIN, { body: truncated });
  expect(bad.status).toBe(400);
  expect(jsonOf(bad)?.error).toBe('bad_request');
  expect(bad.body.toString('utf8')).not.toContain(PASSWORD);

  // 超过 16 KiB：合法的 JSON、用户名和密码都对，用 clientVersion 撑大到 16 KiB + 1 字节
  const big = bodyOfSize(MAX_BODY + 1);
  const tooLarge = await clientRaw(mgr, LOGIN, { body: big });
  expect(tooLarge.status).toBe(413);
  expect(jsonOf(tooLarge)?.error).toBe('too_large');

  // 都不签发凭据
  expect(refreshTokenRows(mgr)).toBe(0);
});

test('sub-accounts / 子账号登录 / 请求体不对（正好 16 KiB 的请求体能登录）', async () => {
  // 加的对照：上限是"超过 16 KiB"，16384 字节本身不算超过
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const res = await clientRaw(mgr, LOGIN, { body: bodyOfSize(MAX_BODY) });
  expect(res.status).toBe(200);
  expect(jsonOf(res)?.refreshToken).toMatch(REFRESH_RE);
});

test('sub-accounts / 子账号登录 / 请求体不对（字段不对回 400）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const bodies: unknown[] = [
    [],
    'alice',
    { username: 'alice' },
    { password: PASSWORD },
    { username: 'alice', password: 12345678 },
    { username: ['alice'], password: PASSWORD },
  ];
  for (const b of bodies) {
    const res = await clientRaw(mgr, LOGIN, { body: JSON.stringify(b) });
    expect(res.status, JSON.stringify(b)).toBe(400);
    expect(jsonOf(res)?.error, JSON.stringify(b)).toBe('bad_request');
  }
  expect(refreshTokenRows(mgr)).toBe(0);
});

/** 一个大小正好为 bytes 字节的合法登录请求体（用户名、密码都对，clientVersion 用 ASCII 填充）。 */
function bodyOfSize(bytes: number): Buffer {
  const head = `{"username":"alice","password":"${PASSWORD}","clientVersion":"`;
  const tail = '"}';
  const pad = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
  if (pad < 0) throw new Error('bodyOfSize: 太小');
  const buf = Buffer.from(head + 'v'.repeat(pad) + tail, 'utf8');
  if (buf.length !== bytes) throw new Error('bodyOfSize: 大小不对');
  return buf;
}
