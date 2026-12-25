// 场景测试：sub-accounts / 退出登录
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「退出登录」，design.md 决策 6（作废这一个凭据，回 204；
// 已作废的再退出也回 204），client-api.ts 文件头（logout → 204；401 bad_credentials），tasks.md 6.1 的安全项（退出只作废这一个）。
//
// 返回 204 和空响应体要看原始响应，用 node:https 直接发；换票据用 client-core 的 account-api。
import { afterEach, expect, test } from 'vitest';
import { login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { clientRaw, ep, jsonOf } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const LOGOUT = '/client/api/logout';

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

test('sub-accounts / 退出登录 / 退出后凭据作废', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  // 两台电脑各登录一次
  const first = await aliceToken(mgr);
  const second = await aliceToken(mgr);
  expect(first).not.toBe(second);

  const res = await clientRaw(mgr, LOGOUT, { bearer: first });
  expect(res.status).toBe(204);
  expect(res.body.length).toBe(0);

  expect(await ticket(ep(mgr), first)).toEqual({ ok: false, status: 401, error: 'revoked' });
  const t = await ticket(ep(mgr), second);
  expect(t.ok).toBe(true);
});

test('sub-accounts / 退出登录 / 退出后凭据作废（已退出的凭据再退出回 204）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);
  expect((await clientRaw(mgr, LOGOUT, { bearer: token })).status).toBe(204);
  const again = await clientRaw(mgr, LOGOUT, { bearer: token });
  expect(again.status).toBe(204);
  expect(again.body.length).toBe(0);
  expect(await ticket(ep(mgr), token)).toEqual({ ok: false, status: 401, error: 'revoked' });
});

test('sub-accounts / 退出登录 / 退出后凭据作废（查不到的凭据回 401 bad_credentials，不影响已有的）', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const token = await aliceToken(mgr);
  const res = await clientRaw(mgr, LOGOUT, { bearer: `deepsea_rt_${'A'.repeat(43)}` });
  expect(res.status).toBe(401);
  expect(jsonOf(res)).toEqual({ error: 'bad_credentials' });
  expect((await ticket(ep(mgr), token)).ok).toBe(true);
});
