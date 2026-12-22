// 场景测试（界面层）：desktop-client「数据目录」的"改到别的目录"（p1c design.md 决策 13、14）。
// "默认的数据目录"是纯函数，在 userdata.test.ts（单元层）。
// 放在界面层：要看的是真实运行的应用登录、对话之后把文件写到了哪里。
//
// 造数据：
// - T 用 makeTempDir 新建（系统临时目录下、moor-test- 前缀），launchMoor 把它设成 MOOR_USERDATA；
// - 后端用 startUiBackend，claude 用回放 single；登录用 loginMoor（token 是测试网关随机生成的假凭据）；
// - "登录信息"：T 下的 AUTH_FILE，里面有这次登录的网关地址；
// - "对话记录"：发出的那条消息的文字出现在 T 下的某个文件里（filesContaining，UTF-8 和 UTF-16LE）；
// - 关掉应用之后再扫描 T：关窗口时同步存盘，文件也不再被占用；
// - "不往别处写"：真实的 %APPDATA% 下应用可能按名字建的目录（同 smoke.ui.test.ts），测试前后存在与否不变。
//   系统临时目录和用户在保存框里选的位置不在检查范围内（规格允许）。
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { CONNECTION_STATE_TEXT } from '../../../src/main/agent-remote.ts';
import { AUTH_FILE } from '../../../src/main/auth-store.ts';
import { launchMoor, loginMoor, startUiBackend, TEST_PRODUCT_NAME } from '../../ui-kit/index.ts';
import type { MoorApp } from '../../ui-kit/index.ts';
import { expectConnectionState, filesContaining, newChat, recording, send, userInputText, waitTurnEnd } from './chat-helpers.ts';

/** 应用可能按名字在 %APPDATA% 下建的目录：正式版的、claude-remote 的、测试应用的（同 smoke.ui.test.ts）。 */
function appDataDirs(): Record<string, boolean> {
  const appData = process.env.APPDATA;
  if (appData === undefined || appData === '') throw new Error('APPDATA is not set');
  const names = ['Moor', 'Claude 远程助手', TEST_PRODUCT_NAME, 'moor-ui-test', '@moor/client'];
  return Object.fromEntries(names.map((n) => [n, existsSync(path.join(appData, n))]));
}

test('数据目录 / 改到别的目录', async () => {
  const script = recording('single');
  const message = userInputText(script);
  const before = appDataDirs();

  const t = makeTempDir('userdata');
  // 前提：T 在系统临时目录下、带 moor-test- 前缀，还没有登录信息和对话记录
  expect(path.relative(os.tmpdir(), t).startsWith('..')).toBe(false);
  expect(path.basename(t).startsWith('moor-test-')).toBe(true);
  expect(existsSync(path.join(t, AUTH_FILE))).toBe(false);
  expect(message.trim().length).toBeGreaterThan(0);
  expect(filesContaining(t, message)).toEqual([]);

  const be = await startUiBackend({ claude: script });
  let moor: MoorApp | undefined;
  try {
    const app = await launchMoor({ userData: t, stubs: { openDialog: [be.caPath] } });
    moor = app;
    // 应用确实用 T 作数据目录
    const userData = await app.app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'));
    expect(path.resolve(userData)).toBe(path.resolve(t));

    await loginMoor(app, be);
    // 前提：已连接
    await expectConnectionState(app.window, CONNECTION_STATE_TEXT.connected);

    await newChat(app.window);
    await send(app.window, message);
    // 前提：这一轮已经结束（回复收完）
    await waitTurnEnd(app.window);

    moor = undefined;
    await app.close();
  } finally {
    try {
      await moor?.close();
    } finally {
      await be.close();
    }
  }

  // 登录信息写在 T 下，是这次登录的
  const authFile = path.join(t, AUTH_FILE);
  expect(existsSync(authFile), `T 下没有 ${AUTH_FILE}`).toBe(true);
  expect(readFileSync(authFile, 'utf8')).toContain(be.url);
  // 对话记录写在 T 下
  expect(filesContaining(t, message).length, `T 下没有文件含发出的消息"${message}"`).toBeGreaterThan(0);
  // 没有往真实的 %APPDATA% 写
  expect(appDataDirs()).toEqual(before);
});
