// 冒烟测试（p1c design.md 决策 14）：启动应用，主窗口出现，没有页面错误，没有写真实的 %APPDATA%。
// 每个删除模块的提交都跑它。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { launchDeepSea, TEST_PRODUCT_NAME } from '../ui-kit/index.ts';
import { ids } from './ids.ts';

/** 应用可能按名字在 %APPDATA% 下建的目录：正式版的、claude-remote 的、测试应用的。 */
function appDataDirs(): Record<string, boolean> {
  const appData = process.env.APPDATA;
  if (appData === undefined || appData === '') throw new Error('APPDATA is not set');
  const names = ['DeepSea', 'Claude 远程助手', TEST_PRODUCT_NAME, 'deepsea-ui-test', '@deepsea/client'];
  return Object.fromEntries(names.map((n) => [n, existsSync(path.join(appData, n))]));
}

test('启动后主窗口出现，没有页面错误，没有写真实的 %APPDATA%', async () => {
  const before = appDataDirs();
  const deepsea = await launchDeepSea();
  try {
    await expect.poll(() => deepsea.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length)).toBeGreaterThanOrEqual(1);
    await deepsea.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    await deepsea.window.waitForLoadState('load');
    const userData = await deepsea.app.evaluate(({ app }) => app.getPath('userData'));
    expect(path.resolve(userData)).toBe(path.resolve(deepsea.userData));
    expect(deepsea.errors).toEqual([]);
  } finally {
    await deepsea.close();
  }
  expect(appDataDirs()).toEqual(before);
});
