// 场景测试：desktop-client「数据目录」的"默认的数据目录"（p1c design.md 决策 13）。
// 测纯函数 userDataDir；"改到别的目录"要登录，在第 9 组之后写成界面测试。
import path from 'node:path';
import { expect, test } from 'vitest';
import { userDataDir } from '../../../src/main/user-data.ts';

test('数据目录 / 默认的数据目录', () => {
  // 用假的 AppData\Roaming 路径，不碰真实目录
  const appData = path.resolve('deepsea-test-appdata', 'AppData', 'Roaming');
  // 没有设 DEEPSEA_USERDATA（其他无关变量照常存在）
  const env = { PATH: process.env.PATH, APPDATA: appData };
  expect(userDataDir(env, appData)).toBe(path.join(appData, 'DeepSea'));
});
