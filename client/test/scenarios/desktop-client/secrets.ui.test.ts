// 场景测试（界面层）：desktop-client「凭据不进日志和数据文件」，以及 tasks 15.0 的安全项 T1、T2（p1c design.md 决策 3、12、14）。
// 放在界面层：要看的是真实运行的应用写下的数据目录、error.log 和主进程的 stdout/stderr；脱敏层的判定本身在 log-redact.test.ts（单元层）。
//
// 一个文件只启动一次应用（beforeAll），三个用例按顺序接着用它（vitest 在一个文件里按顺序跑用例；后一个依赖前一个的状态）：
//   1. 错的 token 登录失败一次，主进程往 stdout/stderr 写带错 token 的文字；
//   2. 用正确的 token 登录，主进程往 stdout/stderr 写带 token 的文字（含 token 跨两次 write 的一行），
//      再 emit 一个带 token 的 uncaughtException（写进 error.log）；
//   3. 对话一轮、添加 MCP、退出应用，然后扫描数据目录、error.log 和应用的全部输出；
//   4. 在同一个数据目录重启（第二次启动），不登录、等自动连接，主进程往 stdout/stderr 写带 token 的文字。
// 第 1、2、4 个用例守住主进程的脱敏层接线：stdout/stderr 的 write 和 error.log 都经过脱敏层，登录时（错 token 也）登记 token，
// 自动连接读出保存的 token 时也登记（第 4 个：新进程里没有走过登录，token 只能从这里登记）。
// 只看界面行为的第 3 个用例在实现之前就能通过（应用本来就不往日志里写 token），守不住这条接线。
// 耗时超过界面层 10 秒的预算：一次启动里要走完登录失败、登录、一轮对话和添加 MCP。
//
// 造数据：
// - 后端用 startUiBackend，claude 用回放 single；沙箱的 bin/claude 换成 useCapsFixtures 的（mcp add-json 之后改沙箱里 claude 的配置）；
// - 测试网关的 token 每次随机生成、是假凭据：规格里的 `moor-test-token-plain` 用 be.token 代替（同 login.ui.test.ts）；
// - 错的 token 是假凭据 WRONG_TOKEN（规格外，T1：错 token 也是凭据，连接错误的文字也要走脱敏层）；
// - MCP 的 env 值是 caps-fixtures 的 MCP_SECRET（moor-mcp-secret），env 名 ENV_NAME（API_KEY）；
// - "应用的日志"：数据目录下的 error.log（主进程写的）和主进程的 stdout/stderr（launchMoor 的 output()）；
//   数据目录整个递归扫描，error.log 也在里面；按 UTF-8 和 UTF-16LE 两种编码找（filesContaining）；
// - 主进程里写的文字前后带本用例独有的标记（moor-test-...-before/after）：输出里有标记，说明确实捕获到了这一行（前提）；
// - uncaughtException 的文字以 "write after end" 开头：main.js 的 BENIGN_ERR 认它是收尾小错，只记 error.log、不弹错误框
//   （stubs 让错误框直接退出应用）。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { CONNECTION_STATE_TEXT, LOGIN_FAILURE_TEXT } from '../../../src/main/agent-remote.ts';
import { AUTH_FILE } from '../../../src/main/auth-store.ts';
import { assertSandboxPython, launchMoor, loginMoor, startUiBackend } from '../../ui-kit/index.ts';
import type { MoorApp, UiBackend } from '../../ui-kit/index.ts';
import { ENV_NAME, MCP_NAME, MCP_SECRET, useCapsFixtures } from './caps-fixtures.ts';
import { ATTRS, byAttr, expectConnectionState, expectText, filesContaining, ids, listFiles, newChat, recording, send, UI_WAIT_MS, userInputText, visible, waitTurnEnd } from './chat-helpers.ts';
import { callsFrom } from './exec-fixtures.ts';
import { closeSettings, openSettings } from './files-ui-helpers.ts';

const WRONG_TOKEN = 'moor-test-token-wrong';
/** 脱敏层替换成的文字（tasks 15.0 定的接口）。 */
const REDACTED = '[REDACTED]';

const script = recording('single');
let be: UiBackend | undefined;
let moor: MoorApp | undefined;
/** 关掉之后的应用（第 3 个用例关掉，扫描用）。 */
let closed: MoorApp | undefined;

beforeAll(async () => {
  be = await startUiBackend({ claude: script });
  assertSandboxPython(be.sandbox);
  useCapsFixtures(be.sandbox);
  moor = await launchMoor({ stubs: { openDialog: [be.caPath] } });
});

afterAll(async () => {
  try {
    await moor?.close();
  } finally {
    await be?.close();
  }
});

function started(): { be: UiBackend; moor: MoorApp } {
  if (be === undefined || moor === undefined) throw new Error('应用没有启动，或者已经关掉');
  return { be, moor };
}

/** 字节里有没有 needle（UTF-8 或 UTF-16LE）。 */
function bytesContain(bytes: Buffer, needle: string): boolean {
  return [Buffer.from(needle, 'utf8'), Buffer.from(needle, 'utf16le')].some((n) => bytes.includes(n));
}

/** 在登录页用错的 token 登录，等到提示"token 不对"。 */
async function loginWithWrongToken(app: MoorApp, backend: UiBackend): Promise<void> {
  const w = app.window;
  await visible(w.getByTestId(ids.login.page));
  await w.getByTestId(ids.login.url).fill(backend.url, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.token).fill(WRONG_TOKEN, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.caPick).click({ timeout: UI_WAIT_MS });
  await expectText(w.getByTestId(ids.login.caPath), (t) => t.includes(backend.caPath), `应显示选中的 CA 文件 ${backend.caPath}`);
  await w.getByTestId(ids.login.submit).click({ timeout: UI_WAIT_MS });
  await expectText(w.getByTestId(ids.login.error), (t) => t.includes(LOGIN_FAILURE_TEXT.auth_failed), `登录页应提示"${LOGIN_FAILURE_TEXT.auth_failed}"`);
}

/**
 * 在主进程里往 stdout、stderr 各写一行带 secret 的文字，再往 stdout 写一行 secret 跨在两次 write 之间的文字。
 * 每行前后带 `<tag>-<位置>-before`、`-after` 标记。等三行的标记都出现在应用的输出里，断言：
 * 每行都是"标记 [REDACTED] 标记"，输出里没有 secret，也没有被切开的前半截。
 */
async function writeSecretLines(app: MoorApp, secret: string, tag: string): Promise<void> {
  // 切在 token 靠后的地方：前半截够长，不会碰巧出现在标记或别的输出里
  const cut = secret.length - 4;
  expect(cut).toBeGreaterThan(8);
  const lines = {
    out: `${tag}-stdout-before ${secret} ${tag}-stdout-after\n`,
    err: `${tag}-stderr-before ${secret} ${tag}-stderr-after\n`,
    split1: `${tag}-split-before ${secret.slice(0, cut)}`,
    split2: `${secret.slice(cut)} ${tag}-split-after\n`,
  };
  // 前提：标记里没有 token 的前半截（否则"输出里没有前半截"不成立）
  expect(`${tag}-stdout-before ${tag}-split-after`).not.toContain(secret.slice(0, cut));
  await app.app.evaluate((_electron, l) => {
    process.stdout.write(l.out);
    process.stderr.write(l.err);
    process.stdout.write(l.split1);
    process.stdout.write(l.split2);
  }, lines);
  // 每行按它写进的流去看（两个管道之间的先后不保证，合在一起看会被另一个流的数据插进来）
  const where: Array<{ name: string; stream: () => Buffer }> = [
    { name: 'stdout', stream: () => app.stdout() },
    { name: 'stderr', stream: () => app.stderr() },
    { name: 'split', stream: () => app.stdout() },
  ];
  // 前提：这几行确实被捕获了（结尾的标记都在对应的流里）
  await expect
    .poll(
      () => {
        const missing = where.filter((x) => !x.stream().toString('utf8').includes(`${tag}-${x.name}-after`)).map((x) => x.name);
        return missing.length === 0 ? 'ok' : `应用的输出里还没有 ${missing.join('、')} 这几行`;
      },
      { timeout: UI_WAIT_MS },
    )
    .toBe('ok');
  for (const x of where) {
    const line = `${tag}-${x.name}-before ${REDACTED} ${tag}-${x.name}-after`;
    expect(x.stream().toString('utf8'), `${x.name} 里应有"${line}"`).toContain(line);
  }
  const output = app.output();
  expect(bytesContain(output, secret), '应用的输出里有 token 原文').toBe(false);
  expect(bytesContain(output, secret.slice(0, cut)), '应用的输出里有切开的 token 前半截').toBe(false);
}

test('凭据不进日志和数据文件 / 登录失败的 token 写进主进程输出时被替换', async () => {
  const { be: backend, moor: app } = started();
  // 错的 token 登录失败一次（网关确实拒绝了它）
  await loginWithWrongToken(app, backend);
  await writeSecretLines(app, WRONG_TOKEN, 'moor-test-wrong');
});

test('凭据不进日志和数据文件 / 登录后 token 写进主进程输出和 error.log 时被替换', async () => {
  const { be: backend, moor: app } = started();
  await loginMoor(app, backend);
  await expectConnectionState(app.window, CONNECTION_STATE_TEXT.connected);
  await writeSecretLines(app, backend.token, 'moor-test-token');

  // error.log：主进程收到一个带 token 的 uncaughtException（BENIGN 的文字，只记日志）
  const message = `write after end moor-test-errlog-before ${backend.token} moor-test-errlog-after`;
  await app.app.evaluate((_electron, m) => {
    (process.emit as (event: string, ...args: unknown[]) => boolean)('uncaughtException', new Error(m));
  }, message);
  const errorLog = path.join(app.userData, 'error.log');
  // 前提：这一条确实写进了 error.log
  await expect
    .poll(() => (existsSync(errorLog) && readFileSync(errorLog, 'utf8').includes('moor-test-errlog-after') ? 'ok' : 'error.log 里还没有这一条'), { timeout: UI_WAIT_MS })
    .toBe('ok');
  const log = readFileSync(errorLog);
  expect(log.toString('utf8')).toContain(`moor-test-errlog-before ${REDACTED} moor-test-errlog-after`);
  expect(bytesContain(log, backend.token), 'error.log 里有 token 原文').toBe(false);
});

test('凭据不进日志和数据文件 / 登录并添加 MCP 后', async () => {
  const { be: backend, moor: app } = started();
  const w = app.window;
  const calls = callsFrom(backend.claudeCalls);
  // 前两个用例已经登录失败一次、用正确的 token 登录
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
  closed = app;
  await app.close();

  const userData = closed.userData;
  // 前提：扫描确实读到了应用写的文件（保存的登录信息里有网关地址）
  expect(listFiles(userData).length).toBeGreaterThan(0);
  expect(filesContaining(userData, backend.url).length).toBeGreaterThan(0);

  const secrets = [backend.token, WRONG_TOKEN, MCP_SECRET];
  const output = closed.output();
  const errorLog = path.join(userData, 'error.log');
  const errorLogText = existsSync(errorLog) ? readFileSync(errorLog) : Buffer.alloc(0);
  for (const secret of secrets) {
    const what = secret === backend.token ? '正确的 token' : secret;
    // 数据目录下的所有文件（含 error.log）
    expect(filesContaining(userData, secret), `数据目录里有 ${what}`).toEqual([]);
    expect(bytesContain(errorLogText, secret), `error.log 里有 ${what}`).toBe(false);
    // 主进程的 stdout/stderr（整个运行期间的）
    expect(bytesContain(output, secret), `应用的输出里有 ${what}`).toBe(false);
  }
});

test('凭据不进日志和数据文件 / 重启后自动连接，保存的 token 写进主进程输出时被替换', async () => {
  const backend = be;
  if (backend === undefined) throw new Error('后端没有启动');
  if (closed === undefined || moor !== undefined) throw new Error('上一个用例没有关掉应用');
  const userData = closed.userData;
  // 前提：上一次已经登录成功，token 加密保存在 auth.json 里
  const saved = JSON.parse(readFileSync(path.join(userData, AUTH_FILE), 'utf8')) as { tokenEnc?: unknown };
  expect(typeof saved.tokenEnc === 'string' && saved.tokenEnc !== '', 'auth.json 里没有保存的 token').toBe(true);

  // 同一个数据目录重启：不登录，等自动连接（判定同 login.ui「重启后自动连接」）
  const app = await launchMoor({ userData, stubs: { openDialog: [backend.caPath] } });
  moor = app;
  await visible(app.window.getByTestId(ids.main.shell));
  await expectConnectionState(app.window, CONNECTION_STATE_TEXT.connected);
  expect(await app.window.getByTestId(ids.login.page).count()).toBe(0);

  // 这个进程里没有登录过（没走 auth:login）：token 只可能是自动连接读出保存的 token 时登记的
  await writeSecretLines(app, backend.token, 'moor-test-relaunch');
});
