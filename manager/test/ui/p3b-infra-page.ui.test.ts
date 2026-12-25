// 场景测试（界面层）：admin-console / 后台的基础设施页
//   只在界面层的三个：「在页面上配公网入口」「未连通的原因按原文显示」「重新安装网络要确认」；
//   集成层场景在页面上的显示各一个简单检查：「打开基础设施页」「构建中显示进度」（接口数据在
//   manager/test/scenarios/admin-console/p3b-infra-page.int.test.ts）。
// 依据：openspec/changes/p3b-vm-access/specs/admin-console/spec.md「后台的基础设施页」；design.md 决策 13（"基础设施"页五块；
// 会让 VM 断网的操作先让管理员确认；frpc 日志的文字按纯文本显示，数据一律 textContent）、决策 7（公网入口的表单：token
// 只写不读，GET 只给 tokenSet）。
//
// 约定：
// - 元素按 ./ids.ts 的 data-testid 找；等待用 harness 的 UI_WAIT_MS，不另放宽。
// - 镜像和网络用 host-infra 的 startInfraEnv（假的 Hyper-V、假的构建），把它的测试管理端交给 openAdminUi。
// - 公网入口的两个用例不起 Hyper-V（GET infra 没有这条路由，页面其余几块照样要能用）；frpc 指到空目录
//   （publicEntry.binaryDir），启用后状态是 invalid_binary，不启动任何 frpc 进程。
// - 「未连通的原因按原文显示」：规格写"测试里让 frpc 的日志带这一行"，但 frpc 是校验过哈希的固定版本、没有注入日志的口子，
//   真的 frpc 也没法让它把任意文字记进日志；"日志行 → reason"已由 public-entry 的场景测试覆盖。这里用 Playwright 的
//   page.route 让 GET /admin/api/public-entry 回 status=disconnected、reason 为那段 HTML，只测页面怎么显示它。
import { afterEach, describe, expect, test } from 'vitest';
import type { Locator, Request } from 'playwright';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { startInfraEnv, waitNetworkReady, waitReady } from '../scenarios/host-infra/helpers.ts';
import type { InfraEnv } from '../scenarios/host-infra/helpers.ts';
import type { AdminUi } from './harness.ts';
import { openAdminUi, UI_WAIT_MS } from './harness.ts';
import { IDS, tid } from './ids.ts';

/** 页面标题（index.html 的 <title>）。 */
const PAGE_TITLE = 'DeepSea 管理后台';
/** 规格「未连通的原因按原文显示」里的原因原文。 */
const HTML_REASON = `<img src=x onerror="document.title='pwned'">`;
/** 假的 frp token（deepsea-test- 开头）。 */
const FRP_TOKEN = 'deepsea-test-frp-ui-token-7f3a';
const REINSTALL_PATH = '/admin/api/infra/network/reinstall';

let ui: AdminUi | undefined;
let env: InfraEnv | undefined;
afterEach(async () => {
  const u = ui;
  const e = env;
  ui = undefined;
  env = undefined;
  try {
    await u?.close();
  } finally {
    await e?.stop();
  }
});


/** 等 locator 的文字（去掉首尾空白）正好是 expected；超时报错时带上当时的实际文字。 */
async function waitExactText(loc: Locator, expected: string, what: string): Promise<void> {
  // 不用 hasText 的正则：Playwright 把正则序列化进选择器，文字里有引号（如「未连通的原因按原文显示」的那段 HTML）时选择器解析出错。
  // 改成等元素可见后轮询 textContent，去掉首尾空白后和期望逐字相等；期限仍是 UI_WAIT_MS
  const deadline = Date.now() + UI_WAIT_MS;
  const first = loc.first();
  await first.waitFor({ state: 'visible', timeout: UI_WAIT_MS });
  let actual: string | null = null;
  while (Date.now() < deadline) {
    actual = await first.textContent();
    if (actual !== null && actual.trim() === expected) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what}：文字正好是 ${JSON.stringify(expected)}，实际是 ${JSON.stringify(actual)}`);
}

/** 等 locator 的文字满足 re；超时报错时带上当时的实际文字。 */
async function waitTextMatching(loc: Locator, re: RegExp, what: string): Promise<void> {
  try {
    await loc.filter({ hasText: re }).first().waitFor({ state: 'visible', timeout: UI_WAIT_MS });
  } catch (err) {
    let actual = '（元素不存在）';
    if ((await loc.count()) > 0) actual = JSON.stringify(await loc.allTextContents());
    throw new Error(`${what}：${UI_WAIT_MS} 毫秒内没等到，实际 ${actual}；${(err as Error).message.split('\n')[0]}`);
  }
}

/** 等输入框的值是 expected（页面读完接口才填进去）。 */
async function waitInputValue(loc: Locator, expected: string, what: string): Promise<void> {
  const deadline = Date.now() + UI_WAIT_MS;
  let last = '';
  for (;;) {
    last = await loc.inputValue();
    if (last === expected) return;
    if (Date.now() > deadline) throw new Error(`${what}：${UI_WAIT_MS} 毫秒内输入框的值没有变成 ${JSON.stringify(expected)}，实际 ${JSON.stringify(last)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** 登录后点导航里的"基础设施"。 */
async function openInfraPage(u: AdminUi): Promise<void> {
  await u.login();
  await u.page.locator(tid(IDS.navInfra)).click();
}

describe('admin-console / 后台的基础设施页 / 打开基础设施页', () => {
  test('镜像和网络都已就绪：页面上镜像"就绪"和它的 claude 版本、网络"就绪"，有公网入口的表单、使用端安装包和备份两块', async () => {
    env = await startInfraEnv({ mode: 'succeed' });
    await waitReady(env.s);
    await waitNetworkReady(env.s);
    ui = await openAdminUi({ manager: env.m });
    const { page } = ui;
    await openInfraPage(ui);

    await waitExactText(page.locator(tid(IDS.infraImageState)), '就绪', '镜像状态');
    // claude 版本按接口原文显示（假构建报的是 2.1.999 (Claude Code)）
    await waitTextMatching(page.locator(tid(IDS.infraImageClaudeVersion)), /2\.1\.999/, '镜像的 claude 版本');
    await waitExactText(page.locator(tid(IDS.infraNetworkState)), '就绪', '网络状态');
    await page.locator(tid(IDS.publicEntryForm)).waitFor({ state: 'visible' });
    await page.locator(tid(IDS.infraClientPackage)).waitFor({ state: 'visible' });
    await page.locator(tid(IDS.infraBackup)).waitFor({ state: 'visible' });
  });
});

describe('admin-console / 后台的基础设施页 / 构建中显示进度', () => {
  test('镜像正在构建第二阶段：页面上显示"构建中"和当前的阶段，"重新构建"按钮不可点', async () => {
    env = await startInfraEnv();
    (await env.stages.stage(1)).succeed();
    await env.stages.stage(2);
    ui = await openAdminUi({ manager: env.m });
    const { page } = ui;
    await openInfraPage(ui);

    await waitExactText(page.locator(tid(IDS.infraImageState)), '构建中', '镜像状态');
    await waitTextMatching(page.locator(tid(IDS.infraImagePhase)), /\S/, '当前的阶段（不为空）');
    const rebuild = page.locator(tid(IDS.infraImageRebuild));
    await rebuild.waitFor({ state: 'visible' });
    expect(await rebuild.isDisabled(), '构建中时"重新构建"不可点').toBe(true);
  });
});

describe('admin-console / 后台的基础设施页 / 在页面上配公网入口', () => {
  test('填 frps 的地址、端口、token 和对外端口，勾上启用，保存后刷新：地址和端口是填的值，token 输入框是空的、旁边"已设置"，页面 HTML 里没有 token', async () => {
    const binaryDir = makeTempDir('ui-frpbin');
    ui = await openAdminUi({ managerOptions: { publicEntry: { binaryDir } } });
    const { page } = ui;
    await openInfraPage(ui);

    const form = page.locator(tid(IDS.publicEntryForm));
    await form.waitFor({ state: 'visible' });
    // 还没设过 token：不显示"已设置"
    expect(await page.locator(tid(IDS.publicEntryTokenSet)).filter({ hasText: '已设置' }).count(), '保存之前不显示"已设置"').toBe(0);
    expect(await page.locator(tid(IDS.publicEntryToken)).getAttribute('type')).toBe('password');

    await page.locator(tid(IDS.publicEntryServerAddr)).fill('203.0.113.7');
    await page.locator(tid(IDS.publicEntryServerPort)).fill('7000');
    await page.locator(tid(IDS.publicEntryToken)).fill(FRP_TOKEN);
    await page.locator(tid(IDS.publicEntryRemotePort)).fill('9443');
    await page.locator(tid(IDS.publicEntryEnabled)).check();
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/admin/api/public-entry');
    await page.locator(tid(IDS.publicEntrySave)).click();
    expect((await saved).status(), 'PUT public-entry').toBe(200);
    // 保存后 token 输入框清空，旁边"已设置"
    await waitInputValue(page.locator(tid(IDS.publicEntryToken)), '', '保存后 token 输入框');
    await waitTextMatching(page.locator(tid(IDS.publicEntryTokenSet)), /已设置/, '保存后 token 旁');

    // 刷新页面
    await page.reload();
    await page.locator(tid(IDS.app)).waitFor();
    await form.waitFor({ state: 'visible' });
    await waitInputValue(page.locator(tid(IDS.publicEntryServerAddr)), '203.0.113.7', '刷新后的地址');
    await waitInputValue(page.locator(tid(IDS.publicEntryServerPort)), '7000', '刷新后的端口');
    await waitInputValue(page.locator(tid(IDS.publicEntryRemotePort)), '9443', '刷新后的对外端口');
    expect(await page.locator(tid(IDS.publicEntryEnabled)).isChecked(), '刷新后启用是勾上的').toBe(true);
    expect(await page.locator(tid(IDS.publicEntryToken)).inputValue(), '刷新后 token 输入框是空的').toBe('');
    await waitTextMatching(page.locator(tid(IDS.publicEntryTokenSet)), /已设置/, '刷新后 token 旁');
    expect(await page.content(), '页面的 HTML 里没有填过的 token').not.toContain(FRP_TOKEN);
  });
});

describe('admin-console / 后台的基础设施页 / 未连通的原因按原文显示', () => {
  test('公网入口未连通、原因是一段 HTML：页面上显示原文，没有因此多出 img 元素，页面标题不变', async () => {
    const binaryDir = makeTempDir('ui-frpbin');
    ui = await openAdminUi({ managerOptions: { publicEntry: { binaryDir } } });
    const { page } = ui;
    await page.route('**/admin/api/public-entry', async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          enabled: true,
          serverAddr: '203.0.113.7',
          serverPort: 7000,
          remotePort: 9443,
          tokenSet: true,
          status: 'disconnected',
          reason: HTML_REASON,
          publicUrl: 'wss://203.0.113.7:9443/client',
        }),
      });
    });
    await openInfraPage(ui);

    await waitExactText(page.locator(tid(IDS.publicEntryReason)), HTML_REASON, '未连通的原因');
    expect(await page.locator('img[src="x"]').count(), '原因里的 <img> 没有被当成 HTML').toBe(0);
    expect(await page.locator(tid(IDS.publicEntryReason)).locator('img').count()).toBe(0);
    expect(await page.title(), '页面标题没有变').toBe(PAGE_TITLE);
  });
});

describe('admin-console / 后台的基础设施页 / 重新安装网络要确认', () => {
  test('点"重新安装网络"、在确认框里点取消：没有发出重新安装的请求；对照：再点一次并确认才发出', async () => {
    env = await startInfraEnv({ mode: 'succeed' });
    await waitReady(env.s);
    await waitNetworkReady(env.s);
    ui = await openAdminUi({ manager: env.m });
    const { page } = ui;
    const reinstalls: Request[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && new URL(r.url()).pathname === REINSTALL_PATH) reinstalls.push(r);
    });
    await openInfraPage(ui);
    await waitExactText(page.locator(tid(IDS.infraNetworkState)), '就绪', '网络状态');

    // WHEN：点"重新安装网络"，在确认框里点取消
    await page.locator(tid(IDS.infraNetworkReinstall)).click();
    await page.locator(tid(IDS.infraNetworkReinstallPrompt)).waitFor({ state: 'visible' });
    await page.locator(tid(IDS.infraNetworkReinstallCancel)).click();
    await page.locator(tid(IDS.infraNetworkReinstallPrompt)).waitFor({ state: 'hidden' });
    await page.locator(tid(IDS.infraNetworkReinstall)).waitFor({ state: 'visible' });
    // 页面上再走一次接口往返（同源 fetch 按顺序发出），之前要是发过重新安装的请求，这时已经记下了
    await page.evaluate(async () => {
      await fetch('/admin/api/infra', { headers: { 'X-DeepSea-Admin': '1' }, credentials: 'same-origin' });
    });
    // THEN：没有发出重新安装的请求
    expect(reinstalls, '取消之后没有发出 POST infra/network/reinstall').toHaveLength(0);

    // 对照：再点一次并确认，才发出请求（确认框是能用的，上面的"没有发出"不是因为按钮没接上）
    await page.locator(tid(IDS.infraNetworkReinstall)).click();
    const resp = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === REINSTALL_PATH);
    await page.locator(tid(IDS.infraNetworkReinstallConfirm)).click();
    expect((await resp).status(), 'POST infra/network/reinstall').toBe(202);
    expect(reinstalls, '整个过程只发出确认后的那一次').toHaveLength(1);
  });
});
