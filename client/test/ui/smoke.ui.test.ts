// 冒烟测试（p1c design.md 决策 14）：启动应用，主窗口出现，没有页面错误，没有写真实的 %APPDATA%。
// 每个删除模块的提交都跑它。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { launchMoor, TEST_PRODUCT_NAME } from '../ui-kit/index.ts';
import { ids } from './ids.ts';

/** 应用可能按名字在 %APPDATA% 下建的目录：正式版的、claude-remote 的、测试应用的。 */
function appDataDirs(): Record<string, boolean> {
  const appData = process.env.APPDATA;
  if (appData === undefined || appData === '') throw new Error('APPDATA is not set');
  const names = ['Moor', 'Claude 远程助手', TEST_PRODUCT_NAME, 'moor-ui-test', '@moor/client'];
  return Object.fromEntries(names.map((n) => [n, existsSync(path.join(appData, n))]));
}

test('启动后主窗口出现，没有页面错误，没有写真实的 %APPDATA%', async () => {
  const before = appDataDirs();
  const moor = await launchMoor();
  try {
    await expect.poll(() => moor.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length)).toBeGreaterThanOrEqual(1);
    await moor.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    await moor.window.waitForLoadState('load');
    const userData = await moor.app.evaluate(({ app }) => app.getPath('userData'));
    expect(path.resolve(userData)).toBe(path.resolve(moor.userData));
    expect(moor.errors).toEqual([]);
  } finally {
    await moor.close();
  }
  expect(appDataDirs()).toEqual(before);
});
