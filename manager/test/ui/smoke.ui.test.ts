// 冒烟测试（p2-manager 任务 16.2，脚手架，不对应规格场景）：用 Edge 打开后台首页，出现登录表单，没有页面错误和 CSP 违规。
import { afterEach, expect, test } from 'vitest';
import type { AdminUi } from './harness.ts';
import { openAdminUi } from './harness.ts';
import { IDS, tid } from './ids.ts';

let ui: AdminUi | undefined;
afterEach(async () => {
  const u = ui;
  ui = undefined;
  await u?.close();
});

test('打开后台首页：出现登录表单，登录后的框架是隐藏的；没有页面错误和 CSP 违规', async () => {
  ui = await openAdminUi();
  await ui.page.locator(tid(IDS.loginForm)).waitFor({ state: 'visible' });
  expect(await ui.page.locator(tid(IDS.loginUsername)).isVisible()).toBe(true);
  expect(await ui.page.locator(tid(IDS.loginPassword)).getAttribute('type')).toBe('password');
  expect(await ui.page.locator(tid(IDS.app)).isVisible()).toBe(false);
  expect(await ui.page.title()).toBe('DeepSea 管理后台');
  // 脚本确实跑起来了（登录表单是 app.js 查过没有会话之后才显示的）
  expect(await ui.page.locator(tid(IDS.loginForm)).isVisible()).toBe(true);
});
