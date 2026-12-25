// 场景测试：sub-accounts / 最近登录的时间和来源地址
// 依据：openspec/changes/p3b-vm-access/specs/sub-accounts/spec.md「最近登录的时间和来源地址」；design.md 决策 8「后台显示最近登录」
// （sub_accounts 加 last_login_at、last_login_ip，登录成功时更新；子账号列表和详情里显示）。
//
// 接口约定（任务 16.2 交给测试的）：GET /admin/api/sub-accounts 的每个子账号多 lastLoginAt（ISO 字符串或 null）、
// lastLoginIp（字符串或 null）；使用端入口的任何响应里没有这两个字段。
// 不同来源用本地地址 127.0.0.x（ip-helpers.ts）；时间用假时钟，lastLoginAt 和登录时管理端的时钟比。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { MINUTE } from './helpers.ts';
import { ADDR_A, ADDR_HOME, loginFrom, postFrom } from './ip-helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const NEW_PASSWORD = 'deepsea-test-pass-2';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

/** 后台列表里这个用户名的那一项。 */
async function listed(s: AdminClient, username: string): Promise<Record<string, unknown>> {
  const res = await s.get('/admin/api/sub-accounts');
  expect(res.status).toBe(200);
  const hit = (res.body.subAccounts as Array<Record<string, unknown>>).find((a) => a.username === username);
  if (hit === undefined) throw new Error(`后台列表里没有 ${username}`);
  return hit;
}

describe('sub-accounts / 最近登录的时间和来源地址', () => {
  test('登录后后台能看到', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    const s = await mgr.adminSession();
    // 登录时刻和建账号的时刻错开，免得把建账号的时间当成登录时间也能过
    clock.advance(7 * MINUTE);
    const loginAt = clock.now();
    const r = await loginFrom(mgr, ADDR_HOME, 'alice', PASSWORD);
    expect(r.status, r.text).toBe(200);

    const a = await listed(s, 'alice');
    expect(typeof a.lastLoginAt, `lastLoginAt=${String(a.lastLoginAt)}`).toBe('string');
    expect(Date.parse(a.lastLoginAt as string)).toBe(loginAt);
    // ISO 8601 的 UTC 写法
    expect(a.lastLoginAt).toBe(new Date(loginAt).toISOString());
    expect(a.lastLoginIp).toBe('127.0.0.1');

    // 再从另一个地址登录：两项都换成这一次的
    clock.advance(3 * MINUTE);
    const secondAt = clock.now();
    expect((await loginFrom(mgr, ADDR_A, 'alice', PASSWORD)).status).toBe(200);
    const b = await listed(s, 'alice');
    expect(Date.parse(b.lastLoginAt as string)).toBe(secondAt);
    expect(b.lastLoginIp).toBe(ADDR_A);
  });

  test('没登录过', async () => {
    mgr = await startTestManager();
    await mgr.createSubAccount('alice', PASSWORD);
    await mgr.createSubAccount('bob', PASSWORD);
    // 对照：alice 登录过，bob 没有；bob 的两项不能被 alice 的登录带上
    expect((await loginFrom(mgr, ADDR_HOME, 'alice', PASSWORD)).status).toBe(200);
    const s = await mgr.adminSession();
    const bob = await listed(s, 'bob');
    expect(bob).toHaveProperty('lastLoginAt', null);
    expect(bob).toHaveProperty('lastLoginIp', null);
    expect((await listed(s, 'alice')).lastLoginIp).toBe('127.0.0.1');
  });

  test('登录失败不更新', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    const s = await mgr.adminSession();
    clock.advance(MINUTE);
    const okAt = clock.now();
    expect((await loginFrom(mgr, ADDR_HOME, 'alice', PASSWORD)).status).toBe(200);

    clock.advance(5 * MINUTE);
    const bad = await loginFrom(mgr, ADDR_A, 'alice', 'deepsea-test-wrong-pass');
    expect(bad.status, bad.text).toBe(401);

    const a = await listed(s, 'alice');
    expect(a.lastLoginIp).toBe('127.0.0.1');
    expect(Date.parse(a.lastLoginAt as string)).toBe(okAt);
  });
});

// 需求正文："这些信息只在后台显示，使用端入口的任何响应里 MUST NOT 有它们"（任务 16.1 的安全项"最近登录的地址只在后台"）。
// 使用端入口的接口：login、ticket、password、logout（logout 回 204 没有响应体）。不同的错误响应也查。
// 用例期限：这个用例要算 6 次 scrypt（含后台登录），宿主机有负载时超过默认的 5 秒
describe('sub-accounts / 最近登录的时间和来源地址 / 使用端入口的响应里没有', { timeout: 15_000 }, () => {
  test('登录、换票据、改密码的成功和失败响应里都没有 lastLoginAt、lastLoginIp，也没有登录过的来源地址', async () => {
    mgr = await startTestManager();
    const id = await mgr.createSubAccount('alice', PASSWORD);
    const { vmId } = await mgr.createVm('vm-a');
    mgr.markReady(vmId);
    expect((await mgr.assign(vmId, id)).status).toBe(200);

    // 先从 ADDR_A 登录一次，留下最近登录的地址
    const first = await loginFrom(mgr, ADDR_A, 'alice', PASSWORD);
    expect(first.status, first.text).toBe(200);

    const texts: Array<[string, string]> = [['login 200', first.text]];
    const second = await loginFrom(mgr, ADDR_HOME, 'alice', PASSWORD);
    expect(second.status).toBe(200);
    texts.push(['login 200（第二次）', second.text]);
    texts.push(['login 401', (await loginFrom(mgr, ADDR_HOME, 'alice', 'deepsea-test-wrong-pass')).text]);
    const refresh = second.json.refreshToken as string;
    const t = await postFrom(mgr, ADDR_HOME, '/client/api/ticket', {}, refresh);
    expect(t.status, t.text).toBe(200);
    texts.push(['ticket 200', t.text]);
    texts.push(['ticket 401', (await postFrom(mgr, ADDR_HOME, '/client/api/ticket', {}, 'deepsea_rt_' + 'x'.repeat(43))).text]);
    texts.push(['password 400', (await postFrom(mgr, ADDR_HOME, '/client/api/password', { oldPassword: PASSWORD, newPassword: 'x' }, refresh)).text]);
    const p = await postFrom(mgr, ADDR_HOME, '/client/api/password', { oldPassword: PASSWORD, newPassword: NEW_PASSWORD }, refresh);
    expect(p.status, p.text).toBe(200);
    texts.push(['password 200', p.text]);

    // 对照：后台确实记着 ADDR_A 之后的那次登录，所以下面查的字段和地址是存在的
    const s = await mgr.adminSession();
    expect((await listed(s, 'alice')).lastLoginIp).toBe('127.0.0.1');

    for (const [label, text] of texts) {
      expect(text, label).not.toContain('lastLogin');
      expect(text, label).not.toContain('last_login');
      expect(text, label).not.toContain(ADDR_A);
    }
  });
});
