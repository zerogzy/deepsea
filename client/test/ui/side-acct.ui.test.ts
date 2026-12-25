// 雾灰主题侧栏底部显示「VM」，不显示「未配置服务器」（p1c 审查意见 R2）。
// 默认主题启动时就切到雾灰（app.js），这里不登录，只看侧栏底部渲染出来的文字。
import { expect, test } from 'vitest';
import { launchDeepSea } from '../ui-kit/index.ts';

test('侧栏底部的连接名是 VM', async () => {
  const deepsea = await launchDeepSea();
  try {
    const main = deepsea.window.getByTestId('main-menu-button');
    await main.waitFor({ state: 'attached' });
    await expect.poll(() => main.locator('.sa-name').textContent()).toBe('VM');
    expect(await main.textContent()).not.toContain('未配置');
    expect(deepsea.errors).toEqual([]);
  } finally {
    await deepsea.close();
  }
});
