// 场景测试（界面层，简单检查）：admin-console / 后台的基础设施页 的「VM 页显示版本」「子账号页显示最近登录」在页面上的显示。
// 接口返回的数据在 manager/test/scenarios/admin-console/p3b-infra-page.int.test.ts 断言，这里只看页面照着显示了。
// 依据：openspec/changes/p3b-vm-access/specs/admin-console/spec.md「后台的基础设施页」；design.md 决策 13（VM 页加中转端版本、
// 是否最新、最近一次升级的结果、"立即升级"；子账号页加最近登录的时间和地址；数据一律 textContent）、决策 9。
//
// 准备数据直接调测试管理端：VM 的版本经健康检查（测试连接扮演中转端、假时钟推 60 秒），最近一次升级失败直接写进 store.vms
// （形状是 upgrade/upgrader.ts 的 UpgradeRecord）；子账号经使用端的登录接口登录一次。
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, test } from 'vitest';
import type { Locator } from 'playwright';
import { createFakeClock } from '../../../packages/test-kit/src/index.ts';
import type { VmPatch } from '../../src/store/index.ts';
import type { UpgradeRecord } from '../../src/upgrade/upgrader.ts';
import { createVmAs, mustConnectAgent } from '../scenarios/helpers.ts';
import { healthWith, POLL_MS, waitVm } from '../scenarios/vm-health/helpers.ts';
import type { AdminUi } from './harness.ts';
import { openAdminUi, UI_WAIT_MS } from './harness.ts';
import { IDS, tid } from './ids.ts';
import type { TestId } from './ids.ts';

const OLD_VERSION = '0123456789abcdef';
const PASSWORD = 'deepsea-test-pass-1';

let ui: AdminUi | undefined;
afterEach(async () => {
  const u = ui;
  ui = undefined;
  await u?.close();
});

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function waitTextMatching(loc: Locator, re: RegExp, what: string): Promise<void> {
  try {
    await loc.filter({ hasText: re }).first().waitFor({ state: 'visible', timeout: UI_WAIT_MS });
  } catch (err) {
    let actual = '（元素不存在）';
    if ((await loc.count()) > 0) actual = JSON.stringify(await loc.allTextContents());
    throw new Error(`${what}：${UI_WAIT_MS} 毫秒内没等到，实际 ${actual}；${(err as Error).message.split('\n')[0]}`);
  }
}

const exact = (s: string): RegExp => new RegExp(`^\\s*${escapeRegExp(s)}\\s*$`);

/** 列表里 data-id 为 id 的一行。 */
const rowById = (u: AdminUi, rowId: TestId, id: string | number): Locator => u.page.locator(`${tid(rowId)}[data-id="${String(id)}"]`);

describe('admin-console / 后台的基础设施页 / VM 页显示版本', () => {
  test('VM 报的中转端版本和管理端的不同、最近一次升级失败（no_connect）：VM 页这一行显示版本、"有新版本"、"失败：no_connect"和"立即升级"按钮', async () => {
    const clock = createFakeClock();
    const tar = randomBytes(64 * 1024);
    const pkg = { version: createHash('sha256').update(tar).digest('hex').slice(0, 16), tar };
    ui = await openAdminUi({ managerOptions: { clock, upgradePackage: async () => pkg, settings: { 'upgrade.auto': false } } });
    const { m, page } = ui;

    // 准备：一台 VM，中转端报旧版本；最近一次升级失败
    const s = await m.adminSession();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
    await mustConnectAgent(m, agentToken, { answerHealth: healthWith({ agentVersion: OLD_VERSION }) });
    await online;
    await clock.advanceAsync(POLL_MS);
    await waitVm(s, vmId, (vm) => vm.agentVersion === OLD_VERSION, 'agentVersion stored');
    const rec: UpgradeRecord = { target: pkg.version, phase: 'done', startedAt: clock.now() - 200_000, finishedAt: clock.now() - 10_000, ok: false, reason: 'no_connect', failures: 1 };
    m.store.vms.update(vmId, { upgrade: rec } as unknown as VmPatch);

    await ui.login();
    await ui.goto('#/vms');
    const row = rowById(ui, IDS.vmRow, vmId);
    await row.waitFor({ state: 'visible' });
    await waitTextMatching(row.locator(tid(IDS.vmAgentVersion)), new RegExp(OLD_VERSION), '中转端版本');
    await waitTextMatching(row.locator(tid(IDS.vmUpToDate)), exact('有新版本'), '是否最新');
    await waitTextMatching(row.locator(tid(IDS.vmUpgradeResult)), /失败：no_connect/, '最近一次升级');
    await row.locator(tid(IDS.vmUpgrade)).waitFor({ state: 'visible' });
  });

  test('最近一次升级因中转端正忙没开始（ok 为 null，审查意见 F3）：VM 页这一行显示"没开始：中转端正忙，稍后再试"', async () => {
    ui = await openAdminUi({ managerOptions: { settings: { 'upgrade.auto': false } } });
    const { m } = ui;
    const s = await m.adminSession();
    const { vmId } = await createVmAs(m, s, 'vm-b');
    const now = Date.now();
    const rec = { target: 'a'.repeat(16), phase: 'done', startedAt: now - 2_000, finishedAt: now - 1_000, ok: null, reason: 'busy', failures: 0 };
    m.store.vms.update(vmId, { upgrade: rec } as unknown as VmPatch);

    await ui.login();
    await ui.goto('#/vms');
    const row = rowById(ui, IDS.vmRow, vmId);
    await row.waitFor({ state: 'visible' });
    await waitTextMatching(row.locator(tid(IDS.vmUpgradeResult)), exact('没开始：中转端正忙，稍后再试'), '最近一次升级');
  });
});

describe('admin-console / 后台的基础设施页 / 子账号页显示最近登录', () => {
  test('alice 从 127.0.0.1 登录过：子账号页 alice 这一行显示最近登录的时间和 127.0.0.1', async () => {
    ui = await openAdminUi();
    const { m } = ui;
    const aliceId = await m.createSubAccount('alice', PASSWORD);
    await m.login('alice', PASSWORD);

    await ui.login();
    await ui.goto('#/subs');
    const row = rowById(ui, IDS.subRow, aliceId);
    await row.waitFor({ state: 'visible' });
    await waitTextMatching(row.locator(tid(IDS.subLastLoginIp)), exact('127.0.0.1'), '最近登录的地址');
    await waitTextMatching(row.locator(tid(IDS.subLastLoginAt)), /\d/, '最近登录的时间（不为空）');
  });
});
