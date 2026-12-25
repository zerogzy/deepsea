// 场景测试（界面层）：desktop-client「被管理端断开」，每种关闭码一个用例（p2-manager design.md 决策 16、17，tasks.md 18.4）。
// 四个场景的状态处理（凭据删没删、之后还连不连、自己改密码不回登录页）在集成层 closed-by-manager.int.test.ts；
// 这里看界面上回到哪一页、显示什么。
//
// 造数据同集成层：关闭码都在测试管理端上真实触发，并先等管理端日志 clients_disconnected 里有这个码：
// - 4001：经后台 API 停用子账号；
// - 4002：经后台 API 以 confirmName vm-a 收回（销毁）vm-a，之后换票据 vm 为 null；
// - 4003（别处改了密码）：同一个子账号另登录一次（另一台电脑的凭据），经 account-api 改密码，这台应用保存的凭据换票据回 401。
import { expect, test } from 'vitest';
import { accountApi } from '../../../../packages/client-core/src/index.ts';
import { DEFAULT_VM_NAME } from '../../ui-kit/backend.ts';
import { expectText, ids, visible } from './chat-helpers.ts';
import { expectLoginError, expectOnLoginPage, loginOk, savedAuth, scenario, SPEC_TEXT, waitDisconnectedWith } from './login-helpers.ts';

const NEW_PASSWORD = 'deepsea-test-pass-2';

test('被管理端断开 / 账号被停用（4001）：回到登录页，提示"账号已停用"，保存的凭据被删掉', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    const s = await be.manager.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${be.subAccountId}/disable`)).status).toBe(204);
    await waitDisconnectedWith(be, 4001);

    await expectLoginError(deepsea, SPEC_TEXT.disabled);
    await expectOnLoginPage(deepsea);
    expect(savedAuth(deepsea.userData), '保存的凭据应被删掉').not.toHaveProperty('refreshEnc');
  });
});

test('被管理端断开 / VM 被收回（4002）：显示"VM 已被收回"和"管理员还没有给你分配 VM"', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    const s = await be.manager.adminSession();
    const res = await s.post(`/admin/api/vms/${be.vmId!}/destroy`, { confirmName: DEFAULT_VM_NAME });
    expect(res.status, `收回：${String(res.body?.error)}`).toBe(200);
    await waitDisconnectedWith(be, 4002);

    const w = deepsea.window;
    await visible(w.getByTestId(ids.noVm.page));
    await expectText(w.getByTestId(ids.noVm.reclaimed), (t) => t.includes(SPEC_TEXT.reclaimed), `应提示"${SPEC_TEXT.reclaimed}"`);
    await expectText(w.getByTestId(ids.noVm.message), (t) => t.includes(SPEC_TEXT.noVm), `应提示"${SPEC_TEXT.noVm}"`);
    expect(await w.getByTestId(ids.composer.input).isVisible(), '不应显示输入框').toBe(false);
    expect(await w.getByTestId(ids.login.page).isVisible(), '不应回登录页').toBe(false);
  });
});

test('被管理端断开 / 别处改了密码（4003）：回到登录页，提示"登录已失效，请重新登录"，保存的凭据被删掉', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    // 另一台电脑：同一个子账号另登录一次，用它的凭据改密码
    const ep = { base: be.manager.clientApiBase, ca: be.ca };
    const elsewhere = await be.manager.login(be.username, be.password);
    expect((await accountApi.changePassword(ep, elsewhere, { oldPassword: be.password, newPassword: NEW_PASSWORD })).ok).toBe(true);
    await waitDisconnectedWith(be, 4003);

    await expectLoginError(deepsea, SPEC_TEXT.loginExpired);
    await expectOnLoginPage(deepsea);
    expect(savedAuth(deepsea.userData), '保存的凭据应被删掉').not.toHaveProperty('refreshEnc');
  });
});
