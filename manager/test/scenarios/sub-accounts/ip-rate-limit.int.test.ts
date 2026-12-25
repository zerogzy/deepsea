// 场景测试：sub-accounts / 按来源地址限制登录尝试
// 依据：openspec/changes/p3b-vm-access/specs/sub-accounts/spec.md「按来源地址限制登录尝试」；design.md 决策 8「按 IP 限制登录尝试」
// （login 和 password 各一个令牌桶，容量 10，每 6 秒补 1 个；没有令牌时回 429，在算 scrypt、记用户名的失败次数之前返回；
// 设置 login.ipAttemptsPerMinute 1 到 600、改了立即生效；被限制的请求记一条 rate_limited 登录审计，同一地址每分钟最多一条）；
// tasks.md 16.1 的安全项（被限制的请求不校验密码、不计入锁定；被限制时密码对也不放行）。
//
// - 来源地址用本地地址 127.0.0.x（ip-helpers.ts）；时钟用假时钟，不动时钟时桶不会补；
// - 用掉次数时每次换一个不存在的用户名（useUpLogins），不会让哪个用户名被锁定；
// - scrypt 的子账号限流器给一个只计数、不阻塞的 hold，用来看"被限制的请求没有进 scrypt"。
//
// 每次没被限制的登录要算一次 scrypt（约 100 毫秒），这里的用例各自登录 10 到 25 次，超出集成层 2 秒的预算是因为
// 规格的默认次数就是 10。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { auditRecords, auditText, waitAudit } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import { refreshTokenRows, SECOND } from './helpers.ts';
import { ADDR_A, ADDR_B, ADDR_HOME, DEFAULT_PER_MINUTE, isTooMany, loginFrom, postFrom, useUpLogins } from './ip-helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const WRONG = 'deepsea-test-wrong-pass-7';
/**
 * 用例期限：用例各自要算 11 到 25 次 scrypt（N=2^15，空闲时约 100 毫秒，宿主机有负载时几百毫秒），超过默认的 5 秒。
 * 次数由规格的默认值（每分钟 10 次）决定，不能靠少发请求省掉。
 */
const LOGIN_HEAVY_TIMEOUT_MS = 30_000;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

const rateLimited = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'login' && r.action === 'rate_limited');

describe('sub-accounts / 按来源地址限制登录尝试', { timeout: LOGIN_HEAVY_TIMEOUT_MS }, () => {
  test('一分钟内第 11 次', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE);
    const r = await loginFrom(mgr, ADDR_A, 'deepsea-test-nobody-11', WRONG);
    expect(isTooMany(r)).toBeNull();
    // 时钟没动：下一个令牌正好 6 秒后补上
    expect(r.json.retryAfterSec).toBe(6);
    // 过 2 秒，剩下的等待随之减少
    clock.advance(2 * SECOND);
    const later = await loginFrom(mgr, ADDR_A, 'deepsea-test-nobody-12', WRONG);
    expect(isTooMany(later)).toBeNull();
    expect(later.json.retryAfterSec).toBe(4);
  });

  test('被限制的请求不计入锁定', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE);
    // 10 次都超过按用户名锁定的 5 次
    for (let i = 1; i <= 10; i++) {
      const r = await loginFrom(mgr, ADDR_A, 'alice', `${WRONG}-${i}`);
      expect(isTooMany(r), `第 ${i} 次`).toBeNull();
    }
    const ok = await loginFrom(mgr, ADDR_B, 'alice', PASSWORD);
    expect(ok.status, ok.text).toBe(200);
    expect(typeof ok.json.refreshToken).toBe('string');
  });

  test('被限制时密码对也不放行', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE);
    const rowsBefore = refreshTokenRows(mgr);
    const r = await loginFrom(mgr, ADDR_A, 'alice', PASSWORD);
    expect(isTooMany(r)).toBeNull();
    expect(r.text).not.toContain('deepsea_rt_');
    expect(refreshTokenRows(mgr), '不签发记住登录的凭据').toBe(rowsBefore);
  });

  test('别的地址不受影响', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE);
    // 前提：A 已经被限制
    expect(isTooMany(await loginFrom(mgr, ADDR_A, 'alice', PASSWORD))).toBeNull();
    const b = await loginFrom(mgr, ADDR_B, 'alice', PASSWORD);
    expect(b.status, b.text).toBe(200);
    // A 仍被限制
    expect(isTooMany(await loginFrom(mgr, ADDR_A, 'alice', PASSWORD))).toBeNull();
  });

  test('过一会儿恢复', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE);
    expect(isTooMany(await loginFrom(mgr, ADDR_A, 'alice', PASSWORD))).toBeNull();
    clock.advance(60 * SECOND);
    const r = await loginFrom(mgr, ADDR_A, 'alice', PASSWORD);
    expect(r.status, r.text).toBe(200);
    // 过了 60 秒桶是满的：再用 9 次（共 10 次）都不被限制，第 11 次才被限制
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE - 1, 'deepsea-test-after');
    expect(isTooMany(await loginFrom(mgr, ADDR_A, 'deepsea-test-after-x', WRONG))).toBeNull();
  });

  test('被限制的请求记审计', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE);
    // 被限制后的 5 次：用户名和密码都用审计里别处不会出现的串
    const limitedUser = 'deepsea-test-limited-user';
    const limitedPass = 'deepsea-test-limited-pass-Zq81';
    for (let i = 1; i <= 5; i++) {
      // 中间让时钟走一点，仍在同一分钟内
      if (i > 1) clock.advance(SECOND);
      expect(isTooMany(await loginFrom(mgr, ADDR_A, limitedUser, limitedPass)), `第 ${i} 次`).toBeNull();
    }
    const recs = await waitAudit(mgr, (r) => rateLimited(r).length >= 1, 'rate_limited 的登录记录');
    // 写审计是异步的：再等一次落盘，确认没有多出来的
    const all = rateLimited(await auditRecords(mgr));
    expect(all.length, JSON.stringify(rateLimited(recs))).toBe(1);
    const rec = all[0]!;
    expect(rec).toMatchObject({ cat: 'login', kind: 'login', who: 'sub', action: 'rate_limited', username: null, remote: ADDR_A });
    expect(JSON.stringify(rec)).not.toContain(limitedUser);
    expect(JSON.stringify(rec)).not.toContain(limitedPass);
    const text = await auditText(mgr);
    expect(text).not.toContain(limitedUser);
    expect(text).not.toContain(limitedPass);

    // 对照：另一个地址被限制，另记一条
    await useUpLogins(mgr, ADDR_B, DEFAULT_PER_MINUTE, 'deepsea-test-b');
    expect(isTooMany(await loginFrom(mgr, ADDR_B, limitedUser, limitedPass))).toBeNull();
    const both = rateLimited(await waitAudit(mgr, (r) => rateLimited(r).length >= 2, '第二个地址的 rate_limited'));
    expect(both.map((r) => r.remote).sort()).toEqual([ADDR_A, ADDR_B].sort());
  });

  test('改密码也受限制', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    await mgr.createSubAccount('alice', PASSWORD);
    // 从同一个地址登录：login 和 password 各一个桶，这次登录不占 password 的次数
    const lg = await loginFrom(mgr, ADDR_A, 'alice', PASSWORD);
    expect(lg.status, lg.text).toBe(200);
    const refresh = lg.json.refreshToken as string;
    // 旧密码对、新密码不合规：回 400，不改密码、不作废凭据，也不计入按用户名的失败次数
    for (let i = 1; i <= DEFAULT_PER_MINUTE; i++) {
      const r = await postFrom(mgr, ADDR_A, '/client/api/password', { oldPassword: PASSWORD, newPassword: 'x' }, refresh);
      expect(r.status, `第 ${i} 次：${r.text}`).toBe(400);
    }
    const eleventh = await postFrom(mgr, ADDR_A, '/client/api/password', { oldPassword: PASSWORD, newPassword: 'x' }, refresh);
    expect(isTooMany(eleventh)).toBeNull();
    // 被限制时改成合规的新密码也不放行，密码没变
    const valid = await postFrom(mgr, ADDR_A, '/client/api/password', { oldPassword: PASSWORD, newPassword: 'deepsea-test-pass-2' }, refresh);
    expect(isTooMany(valid)).toBeNull();
    expect((await loginFrom(mgr, ADDR_B, 'alice', PASSWORD)).status).toBe(200);
  });

  test('设置不合规', async () => {
    mgr = await startTestManager();
    const s = await mgr.adminSession();
    const before = await s.get('/admin/api/settings');
    expect(before.status).toBe(200);
    expect(before.body.settings['login.ipAttemptsPerMinute'], '默认每分钟 10 次').toBe(DEFAULT_PER_MINUTE);

    const res = await s.put('/admin/api/settings', { 'login.ipAttemptsPerMinute': 0 });
    expect(res.status).toBe(400);
    expect(res.body?.error).toBe('bad_setting');
    expect(res.body?.field).toBe('login.ipAttemptsPerMinute');
    // 范围外和不是整数的同样不合规
    for (const v of [601, -1, 1.5, '10']) {
      const r = await s.put('/admin/api/settings', { 'login.ipAttemptsPerMinute': v });
      expect(r.status, JSON.stringify(v)).toBe(400);
      expect(r.body?.field, JSON.stringify(v)).toBe('login.ipAttemptsPerMinute');
    }
    expect((await s.get('/admin/api/settings')).body.settings).toEqual(before.body.settings);
    // 对照：两端的值合规
    for (const v of [1, 600]) {
      const ok = await s.put('/admin/api/settings', { 'login.ipAttemptsPerMinute': v });
      expect(ok.status, String(v)).toBe(200);
      expect((await s.get('/admin/api/settings')).body.settings['login.ipAttemptsPerMinute']).toBe(v);
    }
  });
});

// design.md 决策 8："改了立即生效"
describe('sub-accounts / 按来源地址限制登录尝试 / 改了设置立即生效', () => {
  test('把每分钟次数改成 2：不重启，同一地址第 3 次登录就回 429，retryAfterSec 为 30', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    const s = await mgr.adminSession();
    expect((await s.put('/admin/api/settings', { 'login.ipAttemptsPerMinute': 2 })).status).toBe(200);
    await useUpLogins(mgr, ADDR_A, 2);
    const r = await loginFrom(mgr, ADDR_A, 'deepsea-test-nobody-3', WRONG);
    expect(isTooMany(r, 1, 30)).toBeNull();
    expect(r.json.retryAfterSec).toBe(30);
  });
});

// design.md 决策 8："在算 scrypt、记用户名的失败次数之前就返回，所以不计入锁定，也不占 scrypt 的名额"
describe('sub-accounts / 按来源地址限制登录尝试 / 被限制的请求不占 scrypt 的名额', { timeout: LOGIN_HEAVY_TIMEOUT_MS }, () => {
  test('子账号的 scrypt 限流器里只有没被限制的 10 次登录，被 429 的登录和改密码都没有进去', async () => {
    const clock = createFakeClock();
    let held = 0;
    mgr = await startTestManager({
      clock,
      scryptGates: {
        sub: {
          hold: async () => {
            held++;
          },
        },
      },
    });
    await mgr.createSubAccount('alice', PASSWORD);
    const lg = await loginFrom(mgr, ADDR_HOME, 'alice', PASSWORD);
    expect(lg.status).toBe(200);
    const refresh = lg.json.refreshToken as string;

    const start = held;
    await useUpLogins(mgr, ADDR_A, DEFAULT_PER_MINUTE);
    // 对照：hold 确实接在子账号登录的 scrypt 前面
    expect(held - start).toBe(DEFAULT_PER_MINUTE);
    for (let i = 1; i <= 5; i++) expect(isTooMany(await loginFrom(mgr, ADDR_A, 'alice', PASSWORD)), `登录第 ${i} 次`).toBeNull();
    expect(held - start, '被 429 的登录不应进 scrypt').toBe(DEFAULT_PER_MINUTE);

    for (let i = 1; i <= DEFAULT_PER_MINUTE; i++) {
      expect((await postFrom(mgr, ADDR_HOME, '/client/api/password', { oldPassword: PASSWORD, newPassword: 'x' }, refresh)).status).toBe(400);
    }
    const mid = held;
    for (let i = 1; i <= 3; i++) {
      const r = await postFrom(mgr, ADDR_HOME, '/client/api/password', { oldPassword: PASSWORD, newPassword: 'x' }, refresh);
      expect(isTooMany(r), `改密码第 ${i} 次`).toBeNull();
    }
    expect(held - mid, '被 429 的改密码不应进 scrypt').toBe(0);
  });
});
