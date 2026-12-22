// 场景测试（界面层）：desktop-client「凭据不进日志和数据文件」，以及 tasks 15.0 的安全项 T1、T2（p1c design.md 决策 3、12、14）。
// 放在界面层：要看的是真实运行的应用写下的数据目录、error.log 和主进程的 stdout/stderr；脱敏层的判定本身在 log-redact.test.ts（单元层）。
// 一个文件只启动一次应用：登录失败一次、登录、对话、添加 MCP、退出，然后扫描。
// 耗时超过界面层 10 秒的预算：一次启动里要走完登录失败、登录、一轮对话和添加 MCP 四段，都在这一个用例里。
//
// 造数据：
// - 后端用 startUiBackend，claude 用回放 single；沙箱的 bin/claude 换成 useCapsFixtures 的（mcp add-json 之后改沙箱里 claude 的配置）；
// - 测试网关的 token 每次随机生成、是假凭据：规格里的 `moor-test-token-plain` 用 be.token 代替（同 login.ui.test.ts）；
// - 错的 token 是假凭据 WRONG_TOKEN（规格外，T1：错 token 也是凭据，连接错误的文字也要走脱敏层）；
// - MCP 的 env 值是 caps-fixtures 的 MCP_SECRET（moor-mcp-secret），env 名 ENV_NAME（API_KEY）；
// - "应用的日志"：数据目录下的 error.log（主进程写的）和主进程的 stdout/stderr（launchMoor 的 output()）；
//   数据目录整个递归扫描，error.log 也在里面；按 UTF-8 和 UTF-16LE 两种编码找（filesContaining）。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { CONNECTION_STATE_TEXT, LOGIN_FAILURE_TEXT } from '../../../src/main/agent-remote.ts';
import { assertSandboxPython, launchMoor, loginMoor, startUiBackend } from '../../ui-kit/index.ts';
import type { MoorApp, UiBackend } from '../../ui-kit/index.ts';
import { ENV_NAME, MCP_NAME, MCP_SECRET, useCapsFixtures } from './caps-fixtures.ts';
import { ATTRS, byAttr, expectConnectionState, expectText, filesContaining, ids, listFiles, newChat, recording, send, UI_WAIT_MS, userInputText, visible, waitTurnEnd } from './chat-helpers.ts';
import { callsFrom } from './exec-fixtures.ts';
import { closeSettings, openSettings } from './files-ui-helpers.ts';

const WRONG_TOKEN = 'moor-test-token-wrong';

/** 在登录页用错的 token 登录，等到提示"token 不对"。 */
async function loginWithWrongToken(moor: MoorApp, be: UiBackend): Promise<void> {
  const w = moor.window;
  await visible(w.getByTestId(ids.login.page));
  await w.getByTestId(ids.login.url).fill(be.url, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.token).fill(WRONG_TOKEN, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.caPick).click({ timeout: UI_WAIT_MS });
  await expectText(w.getByTestId(ids.login.caPath), (t) => t.includes(be.caPath), `应显示选中的 CA 文件 ${be.caPath}`);
  await w.getByTestId(ids.login.submit).click({ timeout: UI_WAIT_MS });
  await expectText(w.getByTestId(ids.login.error), (t) => t.includes(LOGIN_FAILURE_TEXT.auth_failed), `登录页应提示"${LOGIN_FAILURE_TEXT.auth_failed}"`);
}

/** 字节里有没有 needle（UTF-8 或 UTF-16LE）。 */
function bytesContain(bytes: Buffer, needle: string): boolean {
  return [Buffer.from(needle, 'utf8'), Buffer.from(needle, 'utf16le')].some((n) => bytes.includes(n));
}

test('凭据不进日志和数据文件 / 登录并添加 MCP 后', async () => {
  const script = recording('single');
  const be = await startUiBackend({ claude: script });
  let moor: MoorApp | undefined;
  try {
    assertSandboxPython(be.sandbox);
    useCapsFixtures(be.sandbox);
    const calls = callsFrom(be.claudeCalls);
    moor = await launchMoor({ stubs: { openDialog: [be.caPath] } });
    const app = moor;
    const w = app.window;

    // 错的 token 登录失败一次（网关确实拒绝了它）
    await loginWithWrongToken(app, be);
    // 用正确的 token 登录
    await loginMoor(app, be);
    await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);

    // 对话一轮
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurnEnd(w);

    // 添加 env 为 API_KEY=moor-mcp-secret 的 MCP 服务器
    await openSettings(w, 'mcp');
    await w.getByTestId(ids.settings.mcpAdd).click({ timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddName).fill(MCP_NAME, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddCommand).fill('node server.js', { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddEnv).fill(`${ENV_NAME}=${MCP_SECRET}`, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddSubmit).click({ timeout: UI_WAIT_MS });
    await visible(byAttr(w.getByTestId(ids.settings.mcpList), ids.settings.mcpItem, ATTRS.name, MCP_NAME));
    // 前提：这个值确实经过了应用（交给了 VM 上的 claude mcp add-json）
    const adds = calls().filter((c) => c.args[0] === 'mcp' && c.args[1] === 'add-json');
    expect(adds.length).toBe(1);
    expect(adds[0]!.stdin).toContain(MCP_SECRET);
    await closeSettings(w);

    // 退出应用（文件落盘、不被占用；stdout/stderr 收完）
    moor = undefined;
    await app.close();

    const userData = app.userData;
    // 前提：扫描确实读到了应用写的文件（保存的登录信息里有网关地址）
    expect(listFiles(userData).length).toBeGreaterThan(0);
    expect(filesContaining(userData, be.url).length).toBeGreaterThan(0);

    const secrets = [be.token, WRONG_TOKEN, MCP_SECRET];
    const output = app.output();    const errorLog = path.join(userData, 'error.log');
    const errorLogText = existsSync(errorLog) ? readFileSync(errorLog) : Buffer.alloc(0);
    for (const secret of secrets) {
      // 数据目录下的所有文件（含 error.log）
      expect(filesContaining(userData, secret), `数据目录里有 ${secret === be.token ? '正确的 token' : secret}`).toEqual([]);
      expect(bytesContain(errorLogText, secret), `error.log 里有 ${secret === be.token ? '正确的 token' : secret}`).toBe(false);
      // 主进程的 stdout/stderr
      expect(bytesContain(output, secret), `应用的输出里有 ${secret === be.token ? '正确的 token' : secret}`).toBe(false);
    }
  } finally {
    try {
      await moor?.close();
    } finally {
      await be.close();
    }
  }
});
