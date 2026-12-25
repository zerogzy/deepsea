// 后台网页界面测试的脚手架（p2-manager design.md 决策 18「界面测试」）：起测试管理端，用系统自带的 Edge 打开后台。
//
//   const ui = await openAdminUi();              // 起测试管理端（或传入已有的）和浏览器，打开后台首页
//   await ui.login();                            // 用测试管理端的管理员登录
//   await ui.page.locator(tid(IDS.vmList)).waitFor();
//   await ui.close();                            // 有页面错误、console.error 或 CSP 违规时在这里报错
//
// - 浏览器用系统自带的 Edge（channel: 'msedge'），不下载浏览器；无头模式。用 launchServer 起、再 connect 上去，
//   这样拿得到浏览器进程，按 PID 登记（test-kit 的 trackChild），测试文件结束时没关掉的由 test-kit 结束。
// - 收集 pageerror、console.error 和 securitypolicyviolation（页面加载前注入监听），close() 时有就判失败。
import type { Browser, BrowserServer, Page } from 'playwright';
import { chromium } from 'playwright';
import { startTestManager, trackChild } from '../../../packages/test-kit/src/index.ts';
import type { TestManagerOptions, TestManager } from '../../../packages/test-kit/src/index.ts';
import { IDS, tid } from './ids.ts';

/** 界面里等一个元素出现、一个动作生效的期限（毫秒）。 */
export const UI_WAIT_MS = 10_000;

export interface AdminUi {
  readonly m: TestManager;
  readonly browser: Browser;
  readonly page: Page;
  /** 收集到的页面错误、console.error 和 CSP 违规。 */
  readonly errors: string[];
  /** 打开后台的某一页（hash 路由，如 '#/vms'）。 */
  goto(hash?: string): Promise<void>;
  /** 在登录表单里填用户名密码并登录，等到登录后的框架出现。不给时用测试管理端的管理员。 */
  login(creds?: { username: string; password: string }): Promise<void>;
  /** 关浏览器；ownManager 时也停管理端。有收集到的错误时抛错（先关再抛）。 */
  close(): Promise<void>;
}

export interface OpenAdminUiOptions {
  /** 用已有的测试管理端；不给时新起一个，close() 时停掉。 */
  manager?: TestManager;
  managerOptions?: TestManagerOptions;
}

/** CSP 违规的监听：页面脚本运行前注入（Playwright 的 init script 不受页面 CSP 限制）。 */
const CSP_LISTENER = `
  window.__deepseaCspViolations = [];
  document.addEventListener('securitypolicyviolation', (e) => {
    window.__deepseaCspViolations.push(e.violatedDirective + ' ' + (e.blockedURI || 'inline'));
  });
`;

export async function openAdminUi(options: OpenAdminUiOptions = {}): Promise<AdminUi> {
  const ownManager = options.manager === undefined;
  const m = options.manager ?? (await startTestManager(options.managerOptions));
  let server: BrowserServer | undefined;
  let browser: Browser | undefined;
  try {
    // launchServer 拿得到浏览器进程（Browser 没有 process()），按 PID 登记后再连上去
    server = await chromium.launchServer({ channel: 'msedge', headless: true });
    trackChild(server.process());
    browser = await chromium.connect(server.wsEndpoint());
    const context = await browser.newContext();
    await context.addInitScript(CSP_LISTENER);
    const page = await context.newPage();
    page.setDefaultTimeout(UI_WAIT_MS);
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      // 浏览器把回 4xx 的请求记成 "Failed to load resource"：没登录时查 me 回 401、提交不合规回 400 都是正常的，
      // 由各测试自己断言接口结果；这里只收页面脚本自己的 console.error
      if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource:')) errors.push(`console.error: ${msg.text()}`);
    });
    const b = browser;
    const s = server;
    const ui: AdminUi = {
      m,
      browser: b,
      page,
      errors,
      async goto(hash = '') {
        await page.goto(`${m.adminUrl}/${hash}`);
      },
      async login(creds = m.admin) {
        await page.locator(tid(IDS.loginForm)).waitFor();
        await page.locator(tid(IDS.loginUsername)).fill(creds.username);
        await page.locator(tid(IDS.loginPassword)).fill(creds.password);
        await page.locator(tid(IDS.loginSubmit)).click();
        await page.locator(tid(IDS.app)).waitFor();
      },
      async close() {
        let violations: string[] = [];
        try {
          if (!page.isClosed()) violations = await page.evaluate(() => (globalThis as { __deepseaCspViolations?: string[] }).__deepseaCspViolations ?? []);
        } catch {
          // 页面已经不在，没法再读
        }
        await b.close();
        await s.close();
        if (ownManager) await m.stop();
        const all = [...errors, ...violations.map((v) => `csp: ${v}`)];
        if (all.length > 0) throw new Error(`后台网页有错误：\n${all.join('\n')}`);
      },
    };
    await ui.goto();
    return ui;
  } catch (err) {
    await browser?.close();
    await server?.close();
    if (ownManager) await m.stop();
    throw err;
  }
}
