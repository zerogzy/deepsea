// 登录、没有分配 VM、改密码、被管理端断开、标题的界面测试（login.ui、no-vm.ui、password.ui、closed-by-manager.ui、title.ui，
// p2-manager tasks.md 18.4）共用的步骤和断言。
//
// - 每个用例各自启动后端（startUiBackend：测试管理端 + 子账号，默认分到 vm-a）和应用，finally 里先关应用再关后端（scenario）；
// - 只按 ids.ts 找元素；界面上的提示按规格原文断言（SPEC_TEXT），连接状态用 CONNECTION_STATE_TEXT；
// - 应用连 be.url（经 be.appLink），CA 经 stubs.openDialog 选 be.caPath；
// - 保存的登录信息在数据目录的 AUTH_FILE（字段见 auth-store.ts 文件头）；记住登录的凭据加密成 refreshEnc，
//   测试要拿原文时在应用主进程里用 safeStorage 解开（savedRefreshToken），原文只留在测试进程内存里。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { Page } from 'playwright';
import { AUTH_FILE } from '../../../src/main/auth-store.ts';
import { launchDeepSea, startUiBackend } from '../../ui-kit/index.ts';
import type { LaunchOptions, DeepSeaApp, UiBackend, UiBackendOptions } from '../../ui-kit/index.ts';
import { CONNECTION_STATE_TEXT, expectConnectionState, expectText, ids, recording, UI_WAIT_MS, visible } from './chat-helpers.ts';
import { openSettings } from './files-ui-helpers.ts';

/** 规格 desktop-client 里界面上要出现的原文。 */
export const SPEC_TEXT = {
  recordNotice: '会话内容会被记录',
  badPassword: '用户名或密码不对',
  /** retryAfterSec 为 600 时。 */
  locked600: '尝试次数过多，请 10 分钟后再试',
  disabled: '账号已停用',
  badUrl: '地址必须以 wss:// 开头',
  tls: '证书校验失败',
  loginExpired: '登录已失效，请重新登录',
  noVm: '管理员还没有给你分配 VM',
  retry: '重试',
  reclaimed: 'VM 已被收回',
  passwordChanged: '密码已修改',
  wrongOldPassword: '原密码不对',
  passwordMismatch: '两次输入的新密码不一样',
} as const;

/** 断言"某件事没有发生"之前多等一会儿：若会发生（自动连接、多余的连接），这段时间足够它发生。 */
export const SETTLE_MS = 1_500;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function expectConnected(deepsea: DeepSeaApp): Promise<void> {
  await visible(deepsea.window.getByTestId(ids.main.shell));
  await expectConnectionState(deepsea.window, CONNECTION_STATE_TEXT.connected);
}

export async function expectLoginError(deepsea: DeepSeaApp, text: string): Promise<void> {
  await expectText(deepsea.window.getByTestId(ids.login.error), (t) => t.includes(text), `登录页应提示"${text}"`);
}

/** 停在登录页：登录页可见，主界面不存在，对话列表和输入框不显示。 */
export async function expectOnLoginPage(deepsea: DeepSeaApp): Promise<void> {
  const w = deepsea.window;
  await visible(w.getByTestId(ids.login.page));
  expect(await w.getByTestId(ids.main.shell).count(), '登录页上不应有主界面').toBe(0);
  expect(await w.getByTestId(ids.conversations.list).isVisible(), '登录页上不应显示对话列表').toBe(false);
  expect(await w.getByTestId(ids.composer.input).isVisible(), '登录页上不应显示输入框').toBe(false);
}

export interface LoginInput {
  url: string;
  username: string;
  password: string;
  /** 要选中的 CA 文件；null 表示不选 CA（不点选 CA 的按钮）。 */
  caPath: string | null;
}

/** 在登录页填好并点登录（不等结果）。 */
export async function submitLogin(deepsea: DeepSeaApp, input: LoginInput): Promise<void> {
  const w = deepsea.window;
  await visible(w.getByTestId(ids.login.page));
  await w.getByTestId(ids.login.url).fill(input.url, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.username).fill(input.username, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.password).fill(input.password, { timeout: UI_WAIT_MS });
  if (input.caPath !== null) {
    const caPath = input.caPath;
    await w.getByTestId(ids.login.caPick).click({ timeout: UI_WAIT_MS });
    await expectText(w.getByTestId(ids.login.caPath), (t) => t.includes(caPath), `应显示选中的 CA 文件 ${caPath}`);
  }
  await w.getByTestId(ids.login.submit).click({ timeout: UI_WAIT_MS });
}

/** 用 be 的地址、子账号和 CA 登录（不等结果）。 */
export function submitBackendLogin(deepsea: DeepSeaApp, be: UiBackend, override: Partial<LoginInput> = {}): Promise<void> {
  return submitLogin(deepsea, { url: be.url, username: be.username, password: be.password, caPath: be.caPath, ...override });
}

/** 用正确的地址、子账号和 CA 登录，等到主界面显示"已连接"。 */
export async function loginOk(deepsea: DeepSeaApp, be: UiBackend): Promise<void> {
  await submitBackendLogin(deepsea, be);
  await expectConnected(deepsea);
}

/** 输入框里的值（登录页预先填好的地址、用户名，密码框是否为空）。 */
export function inputValue(w: Page, testId: string): Promise<string> {
  return w.getByTestId(testId).inputValue({ timeout: UI_WAIT_MS });
}

/** 保存的 auth.json 的内容；没有这个文件时为 null。 */
export function savedAuth(userData: string): Record<string, unknown> | null {
  const file = path.join(userData, AUTH_FILE);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

/** 在应用主进程里用 safeStorage 解开 auth.json 里保存的记住登录的凭据（应用要还开着，或换一个同一数据目录的应用）。 */
export async function savedRefreshToken(deepsea: DeepSeaApp): Promise<string> {
  const saved = savedAuth(deepsea.userData);
  expect(saved, `数据目录下应有 ${AUTH_FILE}`).not.toBeNull();
  const enc = saved!.refreshEnc;
  expect(typeof enc === 'string' && enc !== '', `${AUTH_FILE} 里应有加密保存的凭据 refreshEnc`).toBe(true);
  const token = await deepsea.app.evaluate(({ safeStorage }, e) => safeStorage.decryptString(Buffer.from(e, 'base64')), enc as string);
  expect(token, '解开的应是管理端发的记住登录的凭据').toMatch(/^deepsea_rt_/);
  return token;
}

/** 管理端数据库里这个子账号的记住登录凭据：每一条是否已作废。 */
export function refreshRows(be: UiBackend): Array<{ revoked: boolean }> {
  const rows = be.manager.store.db.prepare('SELECT revoked_at FROM refresh_tokens WHERE sub_account_id = ? ORDER BY issued_at').all(be.subAccountId) as Array<{ revoked_at: unknown }>;
  return rows.map((r) => ({ revoked: r.revoked_at !== null }));
}

/** 管理端日志里某个事件（满足条件的）的条数。 */
export function logCount(be: UiBackend, event: string, match: (e: Record<string, unknown>) => boolean = () => true): number {
  return be.manager.logs().filter((e) => e.event === event && match(e)).length;
}

/** 等管理端以 code 断开过这个子账号（或这台 VM）的使用端连接（日志 clients_disconnected）。 */
export async function waitDisconnectedWith(be: UiBackend, code: number): Promise<void> {
  await expect.poll(() => (logCount(be, 'clients_disconnected', (e) => e.code === code) > 0 ? 'ok' : `管理端还没有以 ${code} 断开`), { timeout: UI_WAIT_MS }).toBe('ok');
}

/** 打开改密码的对话框（设置页"通用"分页里的入口），填三项，点确定（不等结果）。 */
export async function changePasswordInUi(w: Page, oldPassword: string, newPassword: string, confirm: string): Promise<void> {
  await openSettings(w, 'general');
  await w.getByTestId(ids.password.open).click({ timeout: UI_WAIT_MS });
  await visible(w.getByTestId(ids.password.dialog));
  await w.getByTestId(ids.password.old).fill(oldPassword, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.password.new).fill(newPassword, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.password.confirm).fill(confirm, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.password.submit).click({ timeout: UI_WAIT_MS });
}

/** 主窗口的标题（主进程里读 BrowserWindow.getTitle）。 */
export function windowTitle(deepsea: DeepSeaApp): Promise<string> {
  return deepsea.app.evaluate(({ BrowserWindow }) => {
    const wins = BrowserWindow.getAllWindows();
    if (wins.length !== 1) throw new Error(`expected exactly 1 window, got ${wins.length}`);
    return wins[0]!.getTitle();
  });
}

export interface ScenarioCtx {
  be: UiBackend;
  /** 启动应用；上一个还开着时报错。 */
  launch(o?: LaunchOptions): Promise<DeepSeaApp>;
  /** 关掉应用（之后 finally 不再关）。 */
  close(m: DeepSeaApp): Promise<void>;
}

/** 每个用例的后端和应用：finally 里先关应用（若还开着）再关后端。backend 是 startUiBackend 的其他选项。 */
export async function scenario(body: (ctx: ScenarioCtx) => Promise<void>, backend: Omit<UiBackendOptions, 'claude'> = {}): Promise<void> {
  const be = await startUiBackend({ ...backend, claude: recording('single') });
  let open: DeepSeaApp | undefined;
  try {
    await body({
      be,
      async launch(o) {
        if (open !== undefined) throw new Error('上一个应用还没关');
        open = await launchDeepSea(o);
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
