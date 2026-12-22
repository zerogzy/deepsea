// 场景测试：desktop-client「必须先登录」「登录信息加密保存」（p1c design.md 决策 3、14）。
//
// - 每个用例各自启动后端（test-kit 网关 + 进程内中转端）和应用，finally 里关掉；
// - 只按 ids.ts 找元素；提示文字用 agent-remote.ts 里的规格原文常量；
// - 应用连 be.url（经 appLink 代理），token 是 be.token，CA 文件是 be.caPath，CA 经 stubs.openDialog 选中；
// - 测试网关的 token 每次随机生成、是假凭据：规格里的 `moor-test-token-plain` 用 be.token 代替；
// - "没有保存登录信息"：关掉应用后数据目录下没有 AUTH_FILE，并且递归扫描数据目录的所有文件都不含 token 原文；
// - "不发起连接"：网关日志里没有新增 client_connected，也没有新增 /client 的 auth_failed。
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { Locator } from 'playwright';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import { AUTH_FILE } from '../../../src/main/auth-store.ts';
import { CONNECTION_STATE_TEXT, LOGIN_FAILURE_TEXT } from '../../../src/main/agent-remote.ts';
import { launchMoor, startUiBackend } from '../../ui-kit/index.ts';
import type { LaunchOptions, MoorApp, UiBackend } from '../../ui-kit/index.ts';
import { ids } from '../../ui/ids.ts';

/** 等界面元素出现的期限：要比单个用例的 60 秒短很多，多次启动的用例也放得下。 */
const UI_WAIT_MS = 15_000;
/** 断言"某件事没有发生"之前多等一会儿：若会发生（自动连接、多余的连接），这段时间足够它发生。 */
const SETTLE_MS = 1_500;

function backend(): Promise<UiBackend> {
  return startUiBackend({ claude: loadRecording('single') });
}

async function visible(locator: Locator): Promise<void> {
  await locator.first().waitFor({ state: 'visible', timeout: UI_WAIT_MS });
}

/** 等元素出现后，轮询它的文字直到满足条件。 */
async function expectText(locator: Locator, check: (text: string) => boolean, what: string): Promise<void> {
  await visible(locator);
  await expect
    .poll(async () => {
      const text = (await locator.first().textContent({ timeout: 1_000 })) ?? '';
      return check(text) ? 'ok' : `${what}，实际是：${text}`;
    }, { timeout: UI_WAIT_MS })
    .toBe('ok');
}

async function expectConnected(moor: MoorApp): Promise<void> {
  const w = moor.window;
  await visible(w.getByTestId(ids.main.shell));
  await expectText(w.getByTestId(ids.main.connectionStatus), (t) => t.trim() === CONNECTION_STATE_TEXT.connected, `连接状态应为"${CONNECTION_STATE_TEXT.connected}"`);
}

async function expectLoginError(moor: MoorApp, text: string): Promise<void> {
  await expectText(moor.window.getByTestId(ids.login.error), (t) => t.includes(text), `登录页应提示"${text}"`);
}

/** 停在登录页：登录页可见，主界面不存在，对话列表和输入框不显示。 */
async function expectOnLoginPage(moor: MoorApp): Promise<void> {
  const w = moor.window;
  await visible(w.getByTestId(ids.login.page));
  expect(await w.getByTestId(ids.main.shell).count()).toBe(0);
  expect(await w.getByTestId(ids.conversations.list).isVisible()).toBe(false);
  expect(await w.getByTestId(ids.composer.input).isVisible()).toBe(false);
}

interface LoginInput {
  url: string;
  token: string;
  /** 要选中的 CA 文件；null 表示不选 CA（不点选 CA 的按钮）。 */
  caPath: string | null;
}

/** 在登录页填好并点登录（不等结果）。 */
async function submitLogin(moor: MoorApp, input: LoginInput): Promise<void> {
  const w = moor.window;
  await visible(w.getByTestId(ids.login.page));
  await w.getByTestId(ids.login.url).fill(input.url, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.token).fill(input.token, { timeout: UI_WAIT_MS });
  if (input.caPath !== null) {
    const caPath = input.caPath;
    await w.getByTestId(ids.login.caPick).click({ timeout: UI_WAIT_MS });
    await expectText(w.getByTestId(ids.login.caPath), (t) => t.includes(caPath), `应显示选中的 CA 文件 ${caPath}`);
  }
  await w.getByTestId(ids.login.submit).click({ timeout: UI_WAIT_MS });
}

/** 用正确的地址、token 和 CA 登录，等到主界面显示"已连接"。 */
async function loginOk(moor: MoorApp, be: UiBackend): Promise<void> {
  await submitLogin(moor, { url: be.url, token: be.token, caPath: be.caPath });
  await expectConnected(moor);
}

/** 递归列出目录下的所有普通文件：跳过符号链接（用 lstat，不跟随）。 */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 数据目录里含有 secret 原文的文件（按字节搜 UTF-8 和 UTF-16LE 两种编码：Chromium 的存储有用 UTF-16 的）。 */
function filesContaining(dir: string, secret: string): string[] {
  const needles = [Buffer.from(secret, 'utf8'), Buffer.from(secret, 'utf16le')];
  return listFiles(dir).filter((f) => {
    const bytes = readFileSync(f);
    return needles.some((n) => bytes.includes(n));
  });
}

/** 没有保存登录信息：没有 AUTH_FILE，任何文件里都没有 token 原文。应用要先关掉（文件落盘、不被占用）。 */
function expectNothingSaved(userData: string, token: string): void {
  expect(existsSync(path.join(userData, AUTH_FILE))).toBe(false);
  expect(filesContaining(userData, token)).toEqual([]);
}

function countLogs(be: UiBackend, match: (e: Record<string, unknown>) => boolean): number {
  return be.gateway.logs().filter(match).length;
}
const isClientConnected = (e: Record<string, unknown>): boolean => e.event === 'client_connected';
const isClientAuthFailed = (e: Record<string, unknown>): boolean => e.event === 'auth_failed' && e.path === '/client';

/** 每个用例的应用和后端：finally 里先关应用（若还开着）再关后端。 */
async function scenario(body: (ctx: { be: UiBackend; launch: (o?: LaunchOptions) => Promise<MoorApp>; close: (m: MoorApp) => Promise<void> }) => Promise<void>): Promise<void> {
  const be = await backend();
  let open: MoorApp | undefined;
  try {
    await body({
      be,
      async launch(o) {
        if (open !== undefined) throw new Error('上一个应用还没关');
        open = await launchMoor(o);
        return open;
      },
      async close(m) {
        open = undefined;
        await m.close();
      },
    });
  } finally {
    try {
      if (open !== undefined) await open.close();
    } finally {
      await be.close();
    }
  }
}

// ---------- 必须先登录 ----------

test('必须先登录 / 首次启动', async () => {
  await scenario(async ({ launch }) => {
    const moor = await launch();
    // 数据目录是新建的临时目录，没有保存的登录信息
    expect(existsSync(path.join(moor.userData, AUTH_FILE))).toBe(false);
    await expectOnLoginPage(moor);
  });
});

test('必须先登录 / 登录成功', async () => {
  await scenario(async ({ be, launch }) => {
    const moor = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(moor, be);
    expect(await moor.window.getByTestId(ids.login.page).count()).toBe(0);
  });
});

test('必须先登录 / token 不对', async () => {
  await scenario(async ({ be, launch, close }) => {
    // 错误的 token 也是假凭据
    const wrongToken = `moor-test-wrong-${be.token}`;
    const moor = await launch({ stubs: { openDialog: [be.caPath] } });
    await submitLogin(moor, { url: be.url, token: wrongToken, caPath: be.caPath });
    await expectLoginError(moor, LOGIN_FAILURE_TEXT.auth_failed);
    await expectOnLoginPage(moor);
    await close(moor);
    expectNothingSaved(moor.userData, wrongToken);
    expect(filesContaining(moor.userData, be.token)).toEqual([]);
  });
});

test('必须先登录 / 地址不对', async () => {
  await scenario(async ({ be, launch }) => {
    const moor = await launch({ stubs: { openDialog: [be.caPath] } });
    const connectedBefore = countLogs(be, isClientConnected);
    const authFailedBefore = countLogs(be, isClientAuthFailed);
    const badUrls = [be.url.replace(/^wss:\/\//, 'ws://'), be.url.replace(/^wss:\/\//, 'https://')];
    expect(badUrls.every((u) => !u.startsWith('wss://'))).toBe(true);
    for (const [i, url] of badUrls.entries()) {
      // 第一次填时选 CA；之后 CA 还在，只改地址
      await submitLogin(moor, { url, token: be.token, caPath: i === 0 ? be.caPath : null });
      await expectLoginError(moor, LOGIN_FAILURE_TEXT.bad_url);
      await expectOnLoginPage(moor);
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      expect(countLogs(be, isClientConnected)).toBe(connectedBefore);
      expect(countLogs(be, isClientAuthFailed)).toBe(authFailedBefore);
    }
  });
});

test('必须先登录 / 证书校验失败', async () => {
  await scenario(async ({ be, launch, close }) => {
    // 不给 openDialog 桩、不点选 CA：用系统自带的根证书，测试 CA 签的证书校验不过
    const moor = await launch();
    await submitLogin(moor, { url: be.url, token: be.token, caPath: null });
    await expectLoginError(moor, LOGIN_FAILURE_TEXT.tls);
    await expectOnLoginPage(moor);
    await close(moor);
    expectNothingSaved(moor.userData, be.token);
  });
});

// ---------- 登录信息加密保存 ----------

test('登录信息加密保存 / 保存的文件里没有 token 原文', async () => {
  await scenario(async ({ be, launch, close }) => {
    // 规格里的 moor-test-token-plain 用 be.token 代替（测试网关每次随机生成的假凭据）
    const moor = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(moor, be);
    await close(moor);
    // 登录信息确实保存了（否则"找不到 token"不说明问题）
    expect(existsSync(path.join(moor.userData, AUTH_FILE))).toBe(true);
    expect(listFiles(moor.userData).length).toBeGreaterThan(0);
    expect(filesContaining(moor.userData, be.token)).toEqual([]);
  });
});

test('登录信息加密保存 / 重启后自动连接', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(first, be);
    await close(first);

    const second = await launch({ userData: first.userData });
    await expectConnected(second);
    expect(await second.window.getByTestId(ids.login.page).count()).toBe(0);
  });
});

test('登录信息加密保存 / 退出登录', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(first, be);
    await first.window.getByTestId(ids.main.logout).click({ timeout: UI_WAIT_MS });
    await expectOnLoginPage(first);
    await close(first);

    const second = await launch({ userData: first.userData });
    await expectOnLoginPage(second);
    // 不会过一会儿自动连上进入主界面
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    await expectOnLoginPage(second);
  });
});

test('登录信息加密保存 / 保存的 token 被拒绝', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(first, be);
    await close(first);
    expect(existsSync(path.join(first.userData, AUTH_FILE))).toBe(true);

    // 管理员删了这个使用端的 token：重启后的网关对它的握手回 401
    await be.gateway.restart(0, { revokeClients: ['client-agent-a'] });
    const authFailedBefore = countLogs(be, isClientAuthFailed);
    const second = await launch({ userData: first.userData });
    await expectLoginError(second, LOGIN_FAILURE_TEXT.auth_failed);
    await expectOnLoginPage(second);
    // 应用确实用保存的 token 自动连接过，被网关拒绝
    expect(countLogs(be, isClientAuthFailed)).toBeGreaterThan(authFailedBefore);
    await close(second);

    // 保存的 token 被删掉：再启动时直接显示登录页，不再拿旧 token 去握手
    const authFailedAfterSecond = countLogs(be, isClientAuthFailed);
    const connectedAfterSecond = countLogs(be, isClientConnected);
    const third = await launch({ userData: first.userData });
    await expectOnLoginPage(third);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    await expectOnLoginPage(third);
    expect(countLogs(be, isClientAuthFailed)).toBe(authFailedAfterSecond);
    expect(countLogs(be, isClientConnected)).toBe(connectedAfterSecond);
  });
});

test('登录信息加密保存 / 系统加密存储不可用', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { encryptionAvailable: false, openDialog: [be.caPath] } });
    await loginOk(first, be);
    await close(first);
    // 数据目录里没有保存 token（加密不可用时 encryptString 也不能用，只可能存原文；原文不能出现）
    expect(filesContaining(first.userData, be.token)).toEqual([]);
    // 登录信息照常保存（地址），只是没有 token 字段（auth.json 的格式见 auth-store.ts 文件头：token 只以 tokenEnc 保存）
    const authFile = path.join(first.userData, AUTH_FILE);
    expect(existsSync(authFile), `数据目录下应有 ${AUTH_FILE}（地址和 CA 照常保存）`).toBe(true);
    const saved = JSON.parse(readFileSync(authFile, 'utf8')) as Record<string, unknown>;
    expect(saved.url).toBe(be.url);
    expect(saved, 'auth.json 里不应有保存的 token').not.toHaveProperty('tokenEnc');

    const connectedBefore = countLogs(be, isClientConnected);
    const authFailedBefore = countLogs(be, isClientAuthFailed);
    const second = await launch({ userData: first.userData, stubs: { encryptionAvailable: false } });
    await expectOnLoginPage(second);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    await expectOnLoginPage(second);
    // 没有 token 可用，不会自动连接，也不会拿别的东西去握手
    expect(countLogs(be, isClientConnected)).toBe(connectedBefore);
    expect(countLogs(be, isClientAuthFailed)).toBe(authFailedBefore);
    await close(second);

    // 加密存储恢复可用后再启动，仍然显示登录页、不连接：数据目录里确实没有任何能用的 token（不只是解不开）
    const third = await launch({ userData: first.userData });
    await expectOnLoginPage(third);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    await expectOnLoginPage(third);
    expect(countLogs(be, isClientConnected)).toBe(connectedBefore);
    expect(countLogs(be, isClientAuthFailed)).toBe(authFailedBefore);
  });
});
