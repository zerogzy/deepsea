// 场景测试（界面层）：desktop-client「必须用子账号登录」MODIFIED 里新加的「登录尝试太频繁」「管理端忙」
// 依据：openspec/changes/p3b-vm-access/specs/desktop-client/spec.md「必须用子账号登录」；design.md 决策 8（使用端收到 429 时提示
// "尝试太频繁，请稍后再试"，停在原页面；登录页回 503 时提示"管理端忙，请稍后再试"，和改密码对话框一致）。
//
// - "登录尝试太频繁"：管理端用假时钟（startUiBackend 的 managerClock）。应用经 appLink（test-kit 的 TCP 代理）连管理端，代理从
//   127.0.0.1 发起连接，和测试直接连 localhost 的来源地址相同：测试先用 10 个不存在的用户名把 127.0.0.1 的登录次数用完，
//   再把时钟拨 1 秒，先断言管理端对登录确实回 429、retryAfterSec 为 5；
// - "管理端忙"：startUiBackend 不能传 scryptGates，这里自己起测试管理端（子账号的 scrypt 限流器同时 1 个、不排队，hold 由测试控制），
//   第一个登录请求挂在 hold 里占住名额，先断言新的登录确实回 503 busy；应用直连这个管理端的使用端入口，CA 写到临时目录。
//   用例结束前放行 hold。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { accountApi } from '../../../../packages/client-core/src/index.ts';
import { createFakeClock, makeTempDir, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { launchDeepSea } from '../../ui-kit/index.ts';
import type { DeepSeaApp } from '../../ui-kit/index.ts';
import { expectLoginError, expectOnLoginPage, savedAuth, scenario, submitBackendLogin, submitLogin } from './login-helpers.ts';

/** 规格「登录尝试太频繁」「管理端忙」的提示原文。 */
const TOO_MANY_TEXT = '尝试太频繁，请稍后再试';
const BUSY_TEXT = '管理端忙，请稍后再试';
/** 规格「登录尝试太频繁」的 retryAfterSec。 */
const RETRY_AFTER_SEC = 5;
/** 管理端默认每个地址每分钟 10 次（规格 sub-accounts「按来源地址限制登录尝试」）。 */
const PER_MINUTE = 10;
/** 默认每 6 秒补 1 个令牌。 */
const REFILL_MS = 6_000;
/** 等第一个登录请求进到 hold 的期限。 */
const ENTER_WAIT_MS = 5_000;
const PASSWORD = 'deepsea-test-pass-1';

test('必须用子账号登录 / 登录尝试太频繁', async () => {
  const clock = createFakeClock();
  await scenario(
    async ({ be, launch, close }) => {
      const ep = { base: be.manager.clientApiBase, ca: be.ca };
      for (let i = 1; i <= PER_MINUTE; i++) {
        const r = await accountApi.login(ep, { username: `deepsea-test-nobody-${i}`, password: 'deepsea-test-wrong-pass' });
        expect(r, `用掉次数的第 ${i} 次`).toMatchObject({ ok: false, status: 401 });
      }
      await clock.advanceAsync(REFILL_MS - RETRY_AFTER_SEC * 1000);
      // 前提：管理端对登录（密码对也一样）回 429、retryAfterSec 为 5
      expect(await accountApi.login(ep, { username: be.username, password: be.password })).toMatchObject({
        ok: false,
        status: 429,
        error: 'too_many_attempts',
        retryAfterSec: RETRY_AFTER_SEC,
      });

      const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
      await submitBackendLogin(deepsea, be);
      await expectLoginError(deepsea, TOO_MANY_TEXT);
      await expectOnLoginPage(deepsea);
      await close(deepsea);
      expect(savedAuth(deepsea.userData), '数据目录里不应保存登录信息').toBeNull();
    },
    { withVm: false, managerClock: clock },
  );
});

test('必须用子账号登录 / 管理端忙', async () => {
  let armed = false;
  let onEnter!: () => void;
  const entered = new Promise<void>((r) => (onEnter = r));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const hold = (): Promise<void> => {
    if (!armed) return Promise.resolve();
    onEnter();
    return gate;
  };

  let m: TestManager | undefined;
  let deepsea: DeepSeaApp | undefined;
  let first: Promise<unknown> | undefined;
  try {
    m = await startTestManager({ scryptGates: { sub: { maxConcurrent: 1, maxQueue: 0, hold } } });
    await m.createSubAccount('deepsea-test-alice', PASSWORD);
    const caPath = path.join(makeTempDir('uica'), 'deepsea-test-ca.pem');
    writeFileSync(caPath, m.ca);
    const ep = { base: m.clientApiBase, ca: m.ca };

    armed = true;
    first = accountApi.login(ep, { username: 'deepsea-test-alice', password: PASSWORD }).catch((err: unknown) => err);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      entered,
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`第一个登录请求 ${ENTER_WAIT_MS} 毫秒内没进到 hold`)), ENTER_WAIT_MS))),
    ]).finally(() => clearTimeout(timer));
    // 前提：管理端对新的登录回 503 busy
    expect(await accountApi.login(ep, { username: 'deepsea-test-alice', password: PASSWORD })).toMatchObject({ ok: false, status: 503, error: 'busy' });

    deepsea = await launchDeepSea({ stubs: { openDialog: [caPath] } });
    await submitLogin(deepsea, { url: m.clientUrl, username: 'deepsea-test-alice', password: PASSWORD, caPath });
    await expectLoginError(deepsea, BUSY_TEXT);
    await expectOnLoginPage(deepsea);
    const userData = deepsea.userData;
    const app = deepsea;
    deepsea = undefined;
    await app.close();
    expect(savedAuth(userData), '数据目录里不应保存登录信息').toBeNull();

    release();
    // 对照：放行后第一个请求登录成功（hold 确实只是占住了名额）
    expect(await first).toMatchObject({ ok: true });
  } finally {
    release();
    try {
      if (deepsea !== undefined) await deepsea.close();
    } finally {
      await first;
      await m?.stop();
    }
  }
});
