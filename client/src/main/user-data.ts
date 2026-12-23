// 使用端的数据目录（design.md 决策 13）。
//
// 有 MOOR_USERDATA 时用它（测试每次都设，绝不写真实的 %APPDATA%）；
// 没有时用 <appData>/Moor，不跟随 Electron 按 productName 推出的默认目录。
import path from 'node:path';

export function userDataDir(env: Record<string, string | undefined>, appData: string): string {
  const override = env.MOOR_USERDATA;
  if (override !== undefined && override !== '') return path.resolve(override);
  return path.join(appData, 'Moor');
}
