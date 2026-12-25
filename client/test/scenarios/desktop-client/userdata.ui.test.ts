// 场景测试（界面层）：desktop-client「数据目录」的"改到别的目录"（p1c design.md 决策 13、14）。
// "默认的数据目录"是纯函数，在 userdata.test.ts（单元层）。
// 放在界面层：要看的是真实运行的应用登录、对话之后把文件写到了哪里。
//
// 造数据：
// - T 用 makeTempDir 新建（系统临时目录下、deepsea-test- 前缀），launchDeepSea 把它设成 DEEPSEA_USERDATA；
// - 后端用 startUiBackend，claude 用回放 single；登录用 loginDeepSea（token 是测试网关随机生成的假凭据）；
// - "登录信息"：T 下的 AUTH_FILE，里面有这次登录的网关地址；
// - "对话记录"：发出的那条消息的文字出现在 T 下的某个文件里（filesContaining，UTF-8 和 UTF-16LE）；
// - 关掉应用之后再扫描 T：关窗口时同步存盘，文件也不再被占用；
// - "不往别处写"：真实的 %APPDATA% 下应用可能按名字建的目录（同 smoke.ui.test.ts），测试前后的递归文件列表（路径、类型、大小、修改时间）不变。
//   系统临时目录和用户在保存框里选的位置不在检查范围内（规格允许）。
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { canonicalTmpdir, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { CONNECTION_STATE_TEXT } from '../../../src/main/agent-remote.ts';
import { AUTH_FILE } from '../../../src/main/auth-store.ts';
import { launchDeepSea, loginDeepSea, startUiBackend, TEST_PRODUCT_NAME } from '../../ui-kit/index.ts';
import type { DeepSeaApp } from '../../ui-kit/index.ts';
import { expectConnectionState, filesContaining, newChat, recording, send, userInputText, waitTurnEnd } from './chat-helpers.ts';

/**
 * 应用可能按名字在 %APPDATA% 下建的目录（正式版的、claude-remote 的、测试应用的，同 smoke.ui.test.ts）的快照：
 * 递归列出每个目录下的所有条目，记类型、大小和修改时间（第 1 轮审查 T5：只比目录在不在，目录原本就在时查不出写入）。
 * 用 lstat，不跟随符号链接、不进链接指向的目录；读不了的条目记下错误码，不吞掉。只读，不改动这些目录。
 */
function appDataSnapshot(): Record<string, string> {
  const appData = process.env.APPDATA;
  if (appData === undefined || appData === '') throw new Error('APPDATA is not set');
  const names = ['DeepSea', 'Claude 远程助手', TEST_PRODUCT_NAME, 'deepsea-ui-test', '@deepsea/client'];
  const out: Record<string, string> = {};
  const walk = (abs: string, rel: string): void => {
    let st: Stats;
    try {
      st = lstatSync(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      out[rel] = code === 'ENOENT' ? 'absent' : `error:${code}`;
      return;
    }
    if (st.isSymbolicLink()) {
      out[rel] = `link:${st.mtimeMs}`;
      return;
    }
    if (!st.isDirectory()) {
      out[rel] = `file:${st.size}:${st.mtimeMs}`;
      return;
    }
    out[rel] = `dir:${st.mtimeMs}`;
    for (const name of readdirSync(abs)) walk(path.join(abs, name), `${rel}/${name}`);
  };
  for (const n of names) walk(path.join(appData, n), n);
  return out;
}

test('数据目录 / 改到别的目录', async () => {
  const script = recording('single');
  const message = userInputText(script);
  const before = appDataSnapshot();

  const t = makeTempDir('userdata');
  // 前提：T 在系统临时目录下、带 deepsea-test- 前缀，还没有登录信息和对话记录
  expect(path.relative(canonicalTmpdir(), t).startsWith('..')).toBe(false);
  expect(path.basename(t).startsWith('deepsea-test-')).toBe(true);
  expect(existsSync(path.join(t, AUTH_FILE))).toBe(false);
  expect(message.trim().length).toBeGreaterThan(0);
  expect(filesContaining(t, message)).toEqual([]);

  const be = await startUiBackend({ claude: script });
  let deepsea: DeepSeaApp | undefined;
  try {
    const app = await launchDeepSea({ userData: t, stubs: { openDialog: [be.caPath] } });
    deepsea = app;
    // 应用确实用 T 作数据目录
    const userData = await app.app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'));
    expect(path.resolve(userData)).toBe(path.resolve(t));

    await loginDeepSea(app, be);
    // 前提：已连接
    await expectConnectionState(app.window, CONNECTION_STATE_TEXT.connected);

    await newChat(app.window);
    await send(app.window, message);
    // 前提：这一轮已经结束（回复收完）
    await waitTurnEnd(app.window);

    deepsea = undefined;
    await app.close();
  } finally {
    try {
      await deepsea?.close();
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
  expect(appDataSnapshot()).toEqual(before);
});
