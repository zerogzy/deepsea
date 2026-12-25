// 场景测试：sub-accounts / 记住登录的凭据
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「记住登录的凭据」，design.md 决策 4（30 天不滑动，只存 SHA-256）、
// 决策 6（ticket 的 401 expired / revoked / bad_credentials），sub-accounts.ts 文件头（格式不对或查不到 bad_credentials；
// 先看作废再看过期），client-api.ts 文件头（Bearer 缺失、方案不对、为空都按 bad_credentials），tasks.md 6.1 的安全项
// （数据目录下任何文件，含 WAL，都没有 deepsea_rt_ 原文；过期和已作废的凭据换不到票据）。
//
// 有效期用 test-kit 的假时钟（createFakeClock）。换票据用 client-core 的 account-api；Bearer 头的各种坏法用 node:https 直接发。
import { afterEach, expect, test } from 'vitest';
import { login, logout, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { clientRaw, DAY, ep, expectNotInDataDir, jsonOf, MINUTE } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

async function aliceToken(m: TestManager): Promise<string> {
  const r = await login(ep(m), { username: 'alice', password: PASSWORD });
  if (!r.ok) throw new Error(`alice 登录失败：${r.status} ${r.error}`);
  return r.refreshToken;
}

test('sub-accounts / 记住登录的凭据 / 数据库里没有凭据原文', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);
  // 用一次，确认它是有效的凭据
  expect((await ticket(ep(mgr), token)).ok).toBe(true);

  expectNotInDataDir(mgr, token, 'refreshToken 整串');
  expectNotInDataDir(mgr, token.slice('deepsea_rt_'.length), 'refreshToken 去掉前缀的随机部分');
});

test('sub-accounts / 记住登录的凭据 / 过期后换不到票据', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);

  // 对照：差 1 分钟满 30 天时还能用
  clock.advance(30 * DAY - MINUTE);
  expect((await ticket(ep(mgr), token)).ok).toBe(true);

  // 过了 30 天
  clock.advance(2 * MINUTE);
  expect(await ticket(ep(mgr), token)).toEqual({ ok: false, status: 401, error: 'expired' });
});

test('sub-accounts / 记住登录的凭据 / 使用不延长有效期', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);

  clock.advance(29 * DAY);
  expect((await ticket(ep(mgr), token)).ok).toBe(true);

  clock.advance(DAY + MINUTE);
  expect(await ticket(ep(mgr), token)).toEqual({ ok: false, status: 401, error: 'expired' });
});

test('sub-accounts / 记住登录的凭据 / 过期后换不到票据（已作废又过期的回 revoked）', async () => {
  // sub-accounts.ts 文件头：先看作废再看过期
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);
  expect((await logout(ep(mgr), token)).ok).toBe(true);
  clock.advance(30 * DAY + MINUTE);
  expect(await ticket(ep(mgr), token)).toEqual({ ok: false, status: 401, error: 'revoked' });
});

test('sub-accounts / 记住登录的凭据 / 过期后换不到票据（格式不对或查不到的凭据回 bad_credentials）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);
  const last = token.at(-1) === 'A' ? 'B' : 'A';
  const bad = [
    'deepsea-test-not-a-token',
    // 格式对、查不到
    `deepsea_rt_${'A'.repeat(43)}`,
    // 真凭据改一个字符、少一个字符、多一个字符
    token.slice(0, -1) + last,
    token.slice(0, -1),
    token + 'A',
    // 前缀不对
    'deepsea_tk_' + token.slice('deepsea_rt_'.length),
    'deepsea_as_' + token.slice('deepsea_rt_'.length),
  ];
  for (const t of bad) {
    expect(await ticket(ep(mgr), t), t.slice(0, 12)).toEqual({ ok: false, status: 401, error: 'bad_credentials' });
  }
  // 对照：原来的凭据能用
  expect((await ticket(ep(mgr), token)).ok).toBe(true);
});

test('sub-accounts / 记住登录的凭据 / 过期后换不到票据（Bearer 缺失、方案不对、为空回 401 bad_credentials）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);
  const cases: Array<{ label: string; headers: Record<string, string> }> = [
    { label: '没有 Authorization', headers: {} },
    { label: '方案是 Basic', headers: { authorization: `Basic ${token}` } },
    { label: '只有凭据没有方案', headers: { authorization: token } },
    { label: 'Bearer 后为空', headers: { authorization: 'Bearer ' } },
    { label: '只有 Bearer', headers: { authorization: 'Bearer' } },
  ];
  for (const c of cases) {
    for (const p of ['/client/api/ticket', '/client/api/logout']) {
      const res = await clientRaw(mgr, p, { headers: c.headers });
      expect(res.status, `${p} ${c.label}`).toBe(401);
      expect(jsonOf(res), `${p} ${c.label}`).toEqual({ error: 'bad_credentials' });
      expect(res.headers['cache-control'], `${p} ${c.label}`).toBe('no-store');
    }
  }
  // 对照：正确的 Bearer 能换到票据（没有请求体）
  const ok = await clientRaw(mgr, '/client/api/ticket', { bearer: token });
  expect(ok.status).toBe(200);
});
