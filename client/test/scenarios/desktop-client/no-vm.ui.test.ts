// 场景测试（界面层）：desktop-client「没有分配 VM」（p2-manager design.md 决策 17，tasks.md 18.4）。
// 换票据、no_vm 的状态处理在集成层（ticket-reconnect.int.test.ts）；这里看页面上的文字、按钮和点重试之后进主界面。
//
// - 后端 withVm: false：子账号没有 VM、也不起中转端；"分到 VM 后"用 be.assignReadyVm()（后台建 VM、markReady、分配、起中转端）；
// - 只按 ids.ts 找元素；提示按规格原文（SPEC_TEXT）断言。
import { expect, test } from 'vitest';
import { CONNECTION_STATE_TEXT, expectConnectionState, expectText, ids, UI_WAIT_MS, visible } from './chat-helpers.ts';
import type { DeepSeaApp } from '../../ui-kit/index.ts';
import { scenario, SPEC_TEXT, submitBackendLogin } from './login-helpers.ts';

/** 显示没有分配 VM 的页面：提示和"重试"按钮，不显示输入框和主界面。 */
async function expectNoVmPage(deepsea: DeepSeaApp): Promise<void> {
  const w = deepsea.window;
  await visible(w.getByTestId(ids.noVm.page));
  await expectText(w.getByTestId(ids.noVm.message), (t) => t.includes(SPEC_TEXT.noVm), `应提示"${SPEC_TEXT.noVm}"`);
  await expectText(w.getByTestId(ids.noVm.retry), (t) => t.includes(SPEC_TEXT.retry), `应有"${SPEC_TEXT.retry}"按钮`);
  expect(await w.getByTestId(ids.composer.input).isVisible(), '不应显示输入框').toBe(false);
  expect(await w.getByTestId(ids.main.shell).count(), '不应显示主界面').toBe(0);
  expect(await w.getByTestId(ids.login.page).isVisible(), '不应停在登录页').toBe(false);
}

test('没有分配 VM / 还没有 VM', async () => {
  await scenario(
    async ({ be, launch }) => {
      expect(be.vmId).toBeNull();
      const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
      await submitBackendLogin(deepsea, be);
      await expectNoVmPage(deepsea);
      // 不是因为收回：没有"VM 已被收回"
      expect(await deepsea.window.getByTestId(ids.noVm.reclaimed).isVisible()).toBe(false);
    },
    { withVm: false },
  );
});

test('没有分配 VM / 分到 VM 后重试', async () => {
  await scenario(
    async ({ be, launch }) => {
      const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
      await submitBackendLogin(deepsea, be);
      await expectNoVmPage(deepsea);

      // 管理员给这个子账号分配了 VM（中转端已在线），用户点重试
      await be.assignReadyVm();
      await deepsea.window.getByTestId(ids.noVm.retry).click({ timeout: UI_WAIT_MS });
      await visible(deepsea.window.getByTestId(ids.main.shell));
      await expectConnectionState(deepsea.window, CONNECTION_STATE_TEXT.connected);
      expect(await deepsea.window.getByTestId(ids.noVm.page).isVisible()).toBe(false);
    },
    { withVm: false },
  );
});
