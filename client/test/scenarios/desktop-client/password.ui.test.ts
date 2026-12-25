// 场景测试（界面层）：desktop-client「改密码」（p2-manager design.md 决策 17，tasks.md 18.4）。
// 改密码后 4003 用新凭据重连的状态处理在集成层（closed-by-manager.int.test.ts「自己改了密码」）；这里看对话框、提示和连接状态。
//
// - 每个用例各自启动后端和应用、登录到"已连接"；
// - 改密码的入口：设置页（main.openSettings）"通用"分页里的 password.open，点开 password.dialog；
// - "保存的凭据是管理端返回的新凭据"：在应用里解开 auth.json 保存的凭据，和改之前的不一样，能换到票据；改之前的那个换票据回 401；
// - "管理端没有收到改密码的请求"：改密码要先查 Bearer 里的凭据（store.refreshTokens.get），测试在管理端的 store 上数这个调用，
//   点确定之后等一会儿仍是 0；管理端也没有 sub_account_password_changed，原密码照样能登录。
//   对照：之后用保存的凭据直接换一次票据，这个计数会增加（说明数的确实是管理端用的那个对象）。
import { expect, test, vi } from 'vitest';
import type { Page } from 'playwright';
import { accountApi } from '../../../../packages/client-core/src/index.ts';
import { CONNECTION_STATE_TEXT, expectConnectionState, expectText, expectToast, ids } from './chat-helpers.ts';
import { changePasswordInUi as changePassword, logCount, loginOk, savedRefreshToken, scenario, SETTLE_MS, sleep, SPEC_TEXT, waitDisconnectedWith } from './login-helpers.ts';

const NEW_PASSWORD = 'deepsea-test-pass-new2';
const WRONG_OLD_PASSWORD = 'deepsea-test-pass-wrong';

async function expectPasswordError(w: Page, text: string): Promise<void> {
  await expectText(w.getByTestId(ids.password.error), (t) => t.includes(text), `改密码应提示"${text}"`);
}

test('改密码 / 改密码成功', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    const before = await savedRefreshToken(deepsea);
    const w = deepsea.window;

    await changePassword(w, be.password, NEW_PASSWORD, NEW_PASSWORD);
    await expectToast(w, SPEC_TEXT.passwordChanged, `应提示"${SPEC_TEXT.passwordChanged}"`);
    // 管理端改了密码，以 4003 断开这个子账号的连接；应用用新凭据重新连上
    expect(logCount(be, 'sub_account_password_changed')).toBe(1);
    await waitDisconnectedWith(be, 4003);
    await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);
    expect(await w.getByTestId(ids.login.page).isVisible()).toBe(false);

    // 保存的凭据是管理端返回的新凭据：和改之前的不一样，能换到票据；改之前的已经作废
    const after = await savedRefreshToken(deepsea);
    expect(after).not.toBe(before);
    const ep = { base: be.manager.clientApiBase, ca: be.ca };
    expect((await accountApi.ticket(ep, after)).ok, '保存的新凭据应能换到票据').toBe(true);
    const old = await accountApi.ticket(ep, before);
    expect(old.ok ? 'ok' : old.status, '改之前的凭据应已作废').toBe(401);
  });
});

test('改密码 / 原密码不对', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    const w = deepsea.window;

    await changePassword(w, WRONG_OLD_PASSWORD, NEW_PASSWORD, NEW_PASSWORD);
    await expectPasswordError(w, SPEC_TEXT.wrongOldPassword);
    // 仍保持登录：没回登录页，连接还在
    expect(logCount(be, 'sub_account_password_changed')).toBe(0);
    await sleep(SETTLE_MS);
    expect(await w.getByTestId(ids.login.page).isVisible()).toBe(false);
    expect(await w.getByTestId(ids.main.shell).count()).toBe(1);
    await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);
  });
});

test('改密码 / 两次新密码不一致', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    const w = deepsea.window;
    const bearerChecks = vi.spyOn(be.manager.store.refreshTokens, 'get');
    try {
      await changePassword(w, be.password, NEW_PASSWORD, `${NEW_PASSWORD}-other`);
      await expectPasswordError(w, SPEC_TEXT.passwordMismatch);
      await sleep(SETTLE_MS);
      // 管理端没有收到改密码的请求：没有查过任何凭据，密码没改，原密码照样能登录
      expect(bearerChecks, '管理端查过记住登录的凭据（收到了带凭据的请求）').not.toHaveBeenCalled();
      expect(logCount(be, 'sub_account_password_changed')).toBe(0);
      const ep = { base: be.manager.clientApiBase, ca: be.ca };
      expect((await accountApi.login(ep, { username: be.username, password: be.password })).ok, '原密码应仍能登录').toBe(true);
      // 对照：用保存的凭据直接换一次票据，计数增加
      const refresh = await savedRefreshToken(deepsea);
      expect((await accountApi.ticket(ep, refresh)).ok).toBe(true);
      expect(bearerChecks).toHaveBeenCalled();
    } finally {
      bearerChecks.mockRestore();
    }
  });
});

test('改密码 / 两次新密码不一致（第 1 轮审查 D4：超长的两次输入只差在末尾，不截断后再比较）', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    const w = deepsea.window;
    const bearerChecks = vi.spyOn(be.manager.store.refreshTokens, 'get');
    try {
      // 主进程的密码参数上限是 1024 个字符：两次输入前 1100 个字符一样，只差最后一个
      const common = 'deepsea-test-'.padEnd(1100, 'z');
      await changePassword(w, be.password, `${common}a`, `${common}b`);
      await expectPasswordError(w, SPEC_TEXT.passwordMismatch);
      await sleep(SETTLE_MS);
      expect(bearerChecks, '管理端查过记住登录的凭据（收到了带凭据的请求）').not.toHaveBeenCalled();
      expect(logCount(be, 'sub_account_password_changed')).toBe(0);
    } finally {
      bearerChecks.mockRestore();
    }
  });
});
