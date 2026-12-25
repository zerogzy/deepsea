// 场景测试（界面层）：desktop-client「标题栏显示 VM 名」（p2-manager design.md 决策 17，tasks.md 18.4）。
// 子账号分到的 VM 显示名是 DEFAULT_VM_NAME（vm-a）；标题在主进程里读 BrowserWindow.getTitle()。
import { expect, test } from 'vitest';
import { DEFAULT_VM_NAME } from '../../ui-kit/backend.ts';
import { UI_WAIT_MS } from './chat-helpers.ts';
import { loginOk, scenario, windowTitle } from './login-helpers.ts';

test('标题栏显示 VM 名 / 标题', async () => {
  await scenario(async ({ be, launch }) => {
    expect(DEFAULT_VM_NAME).toBe('vm-a');
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    await expect.poll(() => windowTitle(deepsea), { timeout: UI_WAIT_MS }).toBe('DeepSea - vm-a');
  });
});
