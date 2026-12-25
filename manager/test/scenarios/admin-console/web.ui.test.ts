// 场景测试（界面层）：admin-console / 后台网页；claude-sign-in / 重新授权时的提醒（网页部分）；usage-report / 用量报表（栏目标题）
// 依据：openspec/changes/p2-manager/specs/
//   admin-console/spec.md「后台网页」的"用浏览器登录后台""在网页上建子账号并分配 VM""审计里的 HTML 按原文显示"；
//   claude-sign-in/spec.md「重新授权时的提醒」的"已分配的 VM 重新授权"里"后台网页在链接旁显示这句提示"这一半
//   （接口那一半在 claude-sign-in/start.int.test.ts）；
//   usage-report/spec.md「用量报表」：上报那一栏标"VM 上报，含 exec 里跑的 claude，可能不准"（"两份数字并列"里
//   "后者的栏目名里有'VM 上报'"）。
// design.md 决策 7「网页」（数据一律 textContent / createElement；授权链接校验过才设 href）、决策 18「界面测试」
// （每条有网页的需求只留一两个用例，其余在集成层测 HTTP API）；tasks.md 16.1 的清单（审计正文按纯文本、VM 名等也按纯文本）。
//
// 约定：
// - 元素一律按 manager/test/ui/ids.ts 的 data-testid 找，列表的行按 data-id（VM ID、子账号 ID、审计记录 ID）找；
// - 准备数据（建 VM、markReady、接上模拟中转端、产生审计）直接调测试管理端和 test-kit；规格 WHEN 里管理员的操作
//   （登录、建子账号、分配、开始授权、打开审计）在网页上点；
// - 等待一律用 harness 的 UI_WAIT_MS（页面的默认期限），不另放宽。
import { afterEach, describe, expect, test } from 'vitest';
import type { Locator } from 'playwright';
import { RECORDED_LINK } from '../../../../agent/test/scenarios/claude-sign-in/derived-recordings.ts';
import { call, messagesOf, mgrEvent, openSession, PASSWORD, queryAudit, subOnline, userMessage, waitAudit } from '../audit-log/helpers.ts';
import { answerStart, rawAgentFor } from '../claude-sign-in/helpers.ts';
import { createVmAs, subWithVmAs } from '../helpers.ts';
import type { AdminUi } from '../../ui/harness.ts';
import { openAdminUi, UI_WAIT_MS } from '../../ui/harness.ts';
import { IDS, tid } from '../../ui/ids.ts';
import type { TestId } from '../../ui/ids.ts';

/** 规格「重新授权时的提醒」里的原话。 */
const ASSIGNED_WARNING = '这台 VM 由子账号控制，链接可能被伪造：打开后确认授权页显示的是 Claude Code 再授权';
/** 规格「用量报表」里上报那一栏的标题。 */
const REPORTED_LABEL = 'VM 上报，含 exec 里跑的 claude，可能不准';
/** 子账号发出的那条消息（规格「审计里的 HTML 按原文显示」原文）。 */
const HTML_MESSAGE = `<img src=x onerror="document.title='pwned'">`;
/** 页面标题（index.html 的 <title>）。 */
const PAGE_TITLE = 'DeepSea 管理后台';

let ui: AdminUi | undefined;
afterEach(async () => {
  const u = ui;
  ui = undefined;
  await u?.close();
});

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 等 locator 的文字（去掉首尾空白）正好是 expected；超时报错时带上当时的实际文字。 */
async function waitExactText(loc: Locator, expected: string, what: string): Promise<void> {
  try {
    await loc.filter({ hasText: new RegExp(`^\\s*${escapeRegExp(expected)}\\s*$`) }).first().waitFor({ state: 'visible', timeout: UI_WAIT_MS });
  } catch (err) {
    let actual = '（元素不存在）';
    if ((await loc.count()) > 0) actual = JSON.stringify(await loc.allTextContents());
    throw new Error(`${what}：等不到文字 ${JSON.stringify(expected)}（${UI_WAIT_MS} 毫秒内），实际 ${actual}；${(err as Error).message.split('\n')[0]}`);
  }
}

/** 列表里 data-id 为 id 的一行。 */
const rowById = (ui: AdminUi, rowId: TestId, id: string | number): Locator => ui.page.locator(`${tid(rowId)}[data-id="${String(id)}"]`);

describe('admin-console / 后台网页 / 用浏览器登录后台', () => {
  test('填管理员的用户名和密码点登录：页面显示 VM 列表和子账号列表（已有的 VM、子账号都在列表里，VM 名里的 HTML 按原文显示）', async () => {
    ui = await openAdminUi();
    const { m, page } = ui;
    // 准备：一台 VM（名字带 HTML，顺带查 VM 名按纯文本显示，tasks.md 16.1）和一个子账号
    const s = await m.adminSession();
    const vmName = 'deepsea-test-<b>vm</b>';
    const { vmId } = await createVmAs(m, s, vmName);
    const subRes = await s.post('/admin/api/sub-accounts', { username: 'bob', password: PASSWORD });
    expect(subRes.status, `准备子账号：${String(subRes.body?.error)}`).toBe(201);
    const subId = subRes.body.id as number;

    // WHEN：在登录表单里填管理员的用户名密码，点登录
    await ui.login();

    // THEN：VM 列表和子账号列表都显示出来
    await page.locator(tid(IDS.vmList)).waitFor({ state: 'visible' });
    await page.locator(tid(IDS.subList)).waitFor({ state: 'visible' });
    const vmRow = rowById(ui, IDS.vmRow, vmId);
    await vmRow.waitFor({ state: 'visible' });
    await waitExactText(vmRow.locator(tid(IDS.vmName)), vmName, 'VM 列表里的 VM 名');
    expect(await page.locator(tid(IDS.vmList)).locator('b').count(), 'VM 名里的 <b> 没有被当成 HTML').toBe(0);
    const subRow = rowById(ui, IDS.subRow, subId);
    await subRow.waitFor({ state: 'visible' });
    await waitExactText(subRow.locator(tid(IDS.subUsername)), 'bob', '子账号列表里的用户名');
  });
});

describe('admin-console / 后台网页 / 在网页上建子账号并分配 VM', () => {
  test('在网页上新建子账号 alice，再把一台就绪的 VM 分配给她：子账号列表里出现 alice；这台 VM 的状态显示"已分配"，分配对象是 alice', async () => {
    ui = await openAdminUi();
    const { m, page } = ui;
    // 准备：一台就绪的 VM
    const s = await m.adminSession();
    const { vmId } = await createVmAs(m, s, 'vm-a');
    m.markReady(vmId);

    await ui.login();

    // WHEN 1：在子账号页的表单里新建 alice
    await page.locator(tid(IDS.navSubs)).click();
    await page.locator(tid(IDS.subCreateForm)).waitFor({ state: 'visible' });
    await page.locator(tid(IDS.subCreateUsername)).fill('alice');
    await page.locator(tid(IDS.subCreatePassword)).fill(PASSWORD);
    await page.locator(tid(IDS.subCreateSubmit)).click();

    // THEN 1：子账号列表里出现 alice
    const aliceRow = page.locator(tid(IDS.subList)).locator(tid(IDS.subRow)).filter({ has: page.locator(tid(IDS.subUsername), { hasText: /^\s*alice\s*$/ }) });
    await aliceRow.first().waitFor({ state: 'visible' });
    expect(await aliceRow.count(), '列表里正好一行 alice').toBe(1);
    // 网页上建的子账号确实建在了管理端（不只是页面上多了一行）
    const subs = await s.get('/admin/api/sub-accounts');
    expect(subs.status).toBe(200);
    const aliceId = (subs.body.subAccounts as Array<{ id: number; username: string }>).find((x) => x.username === 'alice')?.id;
    expect(aliceId, `管理端里有 alice（GET sub-accounts：${JSON.stringify(subs.body).slice(0, 300)}）`).toBeDefined();
    expect(await aliceRow.first().getAttribute('data-id')).toBe(String(aliceId));

    // WHEN 2：在 VM 页这台 VM 的行里，下拉框选 alice，点"分配"
    await page.locator(tid(IDS.navVms)).click();
    const vmRow = rowById(ui, IDS.vmRow, vmId);
    await vmRow.waitFor({ state: 'visible' });
    await waitExactText(vmRow.locator(tid(IDS.vmState)), '就绪', '分配前 VM 的状态');
    await vmRow.locator(tid(IDS.vmAssignSelect)).selectOption({ label: 'alice' });
    expect(await vmRow.locator(tid(IDS.vmAssignSelect)).inputValue(), '下拉框选项的 value 是子账号 ID').toBe(String(aliceId));
    await vmRow.locator(tid(IDS.vmAssignSubmit)).click();

    // THEN 2：状态显示"已分配"，分配对象是 alice
    await waitExactText(vmRow.locator(tid(IDS.vmState)), '已分配', '分配后 VM 的状态');
    await waitExactText(vmRow.locator(tid(IDS.vmAssignee)), 'alice', '分配对象');
    // 管理端里确实分配了
    const vm = await s.get(`/admin/api/vms/${vmId}`);
    expect(vm.status).toBe(200);
    expect(vm.body.state).toBe('assigned');
  });
});

describe('admin-console / 后台网页 / 审计里的 HTML 按原文显示', () => {
  test('子账号发出的消息是 <img src=x onerror=...>，在后台打开这段对话的审计：显示原文，页面里没有多出 img，标题不变', async () => {
    ui = await openAdminUi();
    const { m, page } = ui;
    // 准备：alice 和分给她的 VM，原始中转端在线，alice 开一个会话 s1 并发出这条消息
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    const { res } = await call(ctx.c, ctx.A, 'send-html', 'session.send', { sid: 's1', message: userMessage(HTML_MESSAGE) }, { result: {} });
    expect(res.error, `session.send：${JSON.stringify(res.error)}`).toBeUndefined();
    // claude 把用户消息回放进事件流，审计订阅收到它，记成一条消息记录
    mgrEvent(ctx.A, 's1', 1, userMessage(HTML_MESSAGE));
    await waitAudit(m, (r) => messagesOf(r, 's1').some((x) => x.seq === 1), 's1 的用户消息（序号 1）');
    const { records } = await queryAudit(s, { vmId: ctx.vmId });
    const msgRec = records.find((r) => r.kind === 'message' && r.sid === 's1' && r.seq === 1);
    expect(msgRec, `审计接口里有这条消息记录（${JSON.stringify(records.map((r) => `${r.cat}/${r.kind}#${r.id}`))}）`).toBeDefined();

    await ui.login();
    const imgBefore = await page.locator('img').count();
    expect(await page.title()).toBe(PAGE_TITLE);

    // WHEN：在审计页找到这条消息的行，点"查看对话"
    await page.locator(tid(IDS.navAudit)).click();
    const row = rowById(ui, IDS.auditRow, msgRec!.id as number);
    await row.waitFor({ state: 'visible' });
    await row.locator(tid(IDS.auditOpenSession)).click();

    // THEN：对话视图里显示这段文字的原文
    const session = page.locator(tid(IDS.auditSession));
    await session.waitFor({ state: 'visible' });
    const texts = session.locator(tid(IDS.auditSessionText));
    const raw = texts.filter({ hasText: HTML_MESSAGE });
    try {
      await raw.first().waitFor({ state: 'visible' });
    } catch {
      throw new Error(`对话视图里没有显示原文 ${HTML_MESSAGE}；各条正文：${JSON.stringify(await texts.allTextContents())}`);
    }
    // 页面里没有因此多出 img 元素，标题没有变
    expect(await session.locator('img').count(), '对话视图里没有 img').toBe(0);
    expect(await page.locator('img').count(), '整个页面的 img 个数和打开审计前一样').toBe(imgBefore);
    expect(await page.title(), '页面标题没有被改成 pwned').toBe(PAGE_TITLE);
  });
});

describe('claude-sign-in / 重新授权时的提醒 / 已分配的 VM 重新授权（网页部分）', () => {
  test('管理员在网页上对 assigned 的 VM 开始授权：授权面板里显示链接，链接旁显示规格里的那句提示', async () => {
    ui = await openAdminUi();
    const { m, page } = ui;
    // 准备：alice 和分给她的 VM，原始中转端在线
    const s = await m.adminSession();
    const { vmId, agentToken } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const A = await rawAgentFor(m, vmId, agentToken);

    await ui.login();
    await page.locator(tid(IDS.navVms)).click();
    const vmRow = rowById(ui, IDS.vmRow, vmId);
    await vmRow.waitFor({ state: 'visible' });
    await waitExactText(vmRow.locator(tid(IDS.vmState)), '已分配', '开始授权前 VM 的状态');

    // WHEN：点这台 VM 的"开始授权"，模拟中转端交回授权链接
    await vmRow.locator(tid(IDS.vmSignInStart)).click();
    await answerStart(A, RECORDED_LINK);

    // THEN：授权面板里有链接（校验通过，带 href），链接旁有提示
    const panel = page.locator(tid(IDS.signInPanel));
    await panel.waitFor({ state: 'visible' });
    const link = panel.locator(tid(IDS.signInLink));
    await link.waitFor({ state: 'visible' });
    expect(await link.getAttribute('href')).toBe(RECORDED_LINK);
    await waitExactText(panel.locator(tid(IDS.signInWarning)), ASSIGNED_WARNING, '链接旁的提示');
  });

  test('反例：对 ready 的 VM 开始授权，授权面板里有链接，但没有这句提示', async () => {
    ui = await openAdminUi();
    const { m, page } = ui;
    const s = await m.adminSession();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-ready');
    m.markReady(vmId);
    const A = await rawAgentFor(m, vmId, agentToken);

    await ui.login();
    await page.locator(tid(IDS.navVms)).click();
    const vmRow = rowById(ui, IDS.vmRow, vmId);
    await vmRow.waitFor({ state: 'visible' });
    await vmRow.locator(tid(IDS.vmSignInStart)).click();
    await answerStart(A, RECORDED_LINK);

    const panel = page.locator(tid(IDS.signInPanel));
    await panel.waitFor({ state: 'visible' });
    const link = panel.locator(tid(IDS.signInLink));
    await link.waitFor({ state: 'visible' });
    expect(await link.getAttribute('href')).toBe(RECORDED_LINK);
    // 链接已经显示出来（同一次响应里的 warning 已经处理过），这时提示不可见
    expect(await panel.locator(tid(IDS.signInWarning)).isVisible(), '不是已分配的 VM 不显示提示').toBe(false);
    expect(await page.getByText(ASSIGNED_WARNING).count(), '页面上没有这句提示').toBe(0);
  });
});

describe('usage-report / 用量报表 / 上报那一栏的标题', () => {
  test('用量页的表头：上报那一栏的标题是"VM 上报，含 exec 里跑的 claude，可能不准"，另一栏是管理端统计', async () => {
    ui = await openAdminUi();
    const { page } = ui;
    await ui.login();

    await page.locator(tid(IDS.navUsage)).click();
    await page.locator(tid(IDS.usageTable)).waitFor({ state: 'visible' });
    const reported = page.locator(tid(IDS.usageTable)).locator(tid(IDS.usageColReported));
    await reported.waitFor({ state: 'visible' });
    const reportedText = (await reported.textContent()) ?? '';
    expect(reportedText, '栏目名里有"VM 上报"').toContain('VM 上报');
    expect(reportedText, '栏目名是规格里的整句').toContain(REPORTED_LABEL);
    const managerCol = page.locator(tid(IDS.usageTable)).locator(tid(IDS.usageColManager));
    await managerCol.waitFor({ state: 'visible' });
    expect((await managerCol.textContent()) ?? '').toContain('管理端统计');
  });
});
