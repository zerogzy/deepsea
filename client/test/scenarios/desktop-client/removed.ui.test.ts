// 场景测试（界面层）：desktop-client「删掉的功能」（p1c design.md 决策 11、14，tasks 14.1）。
// 只查界面和接口：设置页、主菜单、斜杠命令列表、主界面上没有删掉的功能的入口，window.api 上没有对应的函数，
// 主进程没有为它们注册 IPC 通道。
//
// 造数据和约定：
// - 整个文件共用一套后端和一个已登录的应用（startSharedUi）；用例都不和 claude 对话，只看界面；
// - 只按 ids.ts 找元素；"入口"按规格里的功能名对应的界面文字查：元素的 textContent（含隐藏的子元素）
//   加上 title、placeholder、aria-label、alt 属性。词表 REMOVED_WORDS 只收不会出现在保留功能里的词
//   （例如"代理"会撞上"子代理"，只查"代理地址"）；
// - window.api 的函数名和 IPC 通道名取自 claude-remote 9a6ab65 原样导入时的 preload.js 和 main.js（提交 0e696fa），
//   按决策 11 的表挑出属于删掉的功能的；
// - 主菜单、设置页、斜杠命令列表都按 Esc 或关闭按钮收起，不影响下一个用例。
import type { Page } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startSharedUi } from '../../ui-kit/index.ts';
import type { SharedUi } from '../../ui-kit/index.ts';
import { ATTRS, expectCommandsNotSent, hidden, ids, newChat, recording, UI_WAIT_MS, userInputText, visible } from './chat-helpers.ts';

let ui: SharedUi | undefined;

beforeAll(async () => {
  // 回放不会被用到：用例都不和 claude 对话
  ui = await startSharedUi({ claude: recording('single') });
});

afterAll(async () => {
  await ui?.close();
});

function shared(): SharedUi {
  if (ui === undefined) throw new Error('共用的应用没有启动');
  return ui;
}

/** 规格「删掉的功能」里的功能名，以及它们在界面上会露出来的词（不区分大小写）。 */
const REMOVED_WORDS: ReadonlyArray<readonly [feature: string, words: readonly string[]]> = [
  // 连接
  ['SSH 服务器列表', ['SSH', '添加服务器', '管理服务器', '切换服务器']],
  ['配置向导', ['配置向导']],
  ['VPN', ['VPN']],
  ['代理', ['代理地址', '绕过本机代理', 'socks5']],
  ['本机模式', ['本机模式']],
  // SSH 连接设置留下的「测试连接」按钮（审查第 1 轮 R3）：连接状态看侧栏
  ['SSH 连接设置的测试连接', ['测试连接']],
  // Claude 本身
  ['在 VM 里登录 Claude', ['登录 Claude', '/login', '/logout']],
  ['更新 claude', ['更新 Claude', '/upgrade']],
  ['读 OAuth token 的模型版本列表', ['模型版本列表', 'OAuth']],
  ['额度探测', ['额度']],
  // 界面
  ['tmux 和终端视图', ['tmux', '终端视图']],
  ['手机遥控', ['远程控制', '手机', '中转服务器']],
  ['快速输入窗口', ['快速输入']],
  ['Webhook', ['Webhook', '飞书']],
  ['预览插件和插件商店', ['拓展功能', '拓展商店', '插件商店']],
  ['软件更新', ['检查更新', '软件更新', '自动更新', '更新说明']],
  ['汇率', ['汇率', '人民币']],
  ['防休眠', ['睡眠', '休眠']],
  ['新手引导', ['新手引导']],
  ['开机自启', ['开机']],
];

/** 文字里出现的删掉的功能的词，每条是"功能：词"。 */
function removedHits(text: string): string[] {
  const lower = text.toLowerCase();
  return REMOVED_WORDS.flatMap(([feature, words]) => words.filter((w) => lower.includes(w.toLowerCase())).map((w) => `${feature}：${w}`));
}

// 测试代码按 Node 类型检查（没有 DOM 的 lib），在页面里用到的 DOM 按最小的形状声明
interface DomEl {
  readonly textContent: string | null;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ArrayLike<DomEl>;
}

/**
 * 带这个 testid 的元素（可能有好几个）里的全部文字：textContent（含隐藏的子元素）加上
 * 自身和子元素的 title、placeholder、aria-label、alt 属性。一个都没有时报错。
 */
async function entryText(w: Page, testId: string): Promise<string> {
  return w.evaluate((id) => {
    const doc = (globalThis as unknown as { document: { querySelectorAll(selector: string): ArrayLike<DomEl> } }).document;
    const roots = Array.from(doc.querySelectorAll(`[data-testid="${id}"]`));
    if (roots.length === 0) throw new Error(`页面上没有 data-testid="${id}" 的元素`);
    const parts: string[] = [];
    for (const root of roots) {
      parts.push(root.textContent ?? '');
      for (const e of [root, ...Array.from(root.querySelectorAll('*'))]) {
        for (const a of ['title', 'placeholder', 'aria-label', 'alt']) {
          const v = e.getAttribute(a);
          if (v !== null && v !== '') parts.push(v);
        }
      }
    }
    return parts.join('\n');
  }, testId);
}

/** 同一个 testid 的各元素的 data-name，按顺序。 */
async function dataNames(w: Page, testId: string): Promise<Array<string | null>> {
  const items = w.getByTestId(testId);
  const n = await items.count();
  const out: Array<string | null> = [];
  for (let i = 0; i < n; i++) out.push(await items.nth(i).getAttribute(ATTRS.name, { timeout: UI_WAIT_MS }));
  return out;
}

// ---------- 设置页和菜单 ----------

// 放在最前面：后面的用例打开过斜杠命令列表、设置页后，它们的内容可能留在主界面的 DOM 里
test('删掉的功能 / 设置页和菜单：主界面上也没有入口', async () => {
  const { w } = shared();
  await visible(w.getByTestId(ids.main.shell));
  // 前提：读到的是登录后的主界面（有新建对话、连接状态）
  await visible(w.getByTestId(ids.conversations.newButton));
  const text = await entryText(w, ids.main.shell);
  expect(text).toContain('新对话');
  expect(removedHits(text), '主界面上不应有删掉的功能的入口').toEqual([]);
});

test('删掉的功能 / 设置页和菜单：设置页', async () => {
  const { w } = shared();
  await w.getByTestId(ids.main.openSettings).click({ timeout: UI_WAIT_MS });
  const page = w.getByTestId(ids.settings.page);
  await visible(page);

  // 逐个点开设置页的分页：有的分页点开时才渲染内容
  const tabs = w.getByTestId(ids.settings.tab);
  const names = await dataNames(w, ids.settings.tab);
  // 前提：读到的是真的设置页（有常规和 MCP 分页，见 ids.ts 的 settings.tab）
  expect(names).toContain('general');
  expect(names).toContain('mcp');
  const texts: string[] = [];
  for (let i = 0; i < names.length; i++) {
    await tabs.nth(i).click({ timeout: UI_WAIT_MS });
    texts.push(await entryText(w, ids.settings.page));
  }
  const hits = [...new Set(texts.flatMap(removedHits))];
  expect(hits, `设置页（分页 ${JSON.stringify(names)}）不应有删掉的功能的入口`).toEqual([]);

  await w.getByTestId(ids.settings.close).click({ timeout: UI_WAIT_MS });
  await hidden(page);
});

test('删掉的功能 / 设置页和菜单：主菜单', async () => {
  const { w } = shared();
  await w.getByTestId(ids.main.menuButton).click({ timeout: UI_WAIT_MS });
  const menu = w.getByTestId(ids.main.menu);
  await visible(menu);
  const text = await entryText(w, ids.main.menu);
  // 前提：菜单里有东西
  expect(text.trim()).not.toBe('');
  expect(removedHits(text), '主菜单不应有删掉的功能的入口').toEqual([]);

  await w.keyboard.press('Escape');
  await hidden(menu);
});

test('删掉的功能 / 设置页和菜单：斜杠命令列表', async () => {
  const { w } = shared();
  await newChat(w);
  const input = w.getByTestId(ids.composer.input);
  const menu = w.getByTestId(ids.composer.slashMenu);

  // 只输入 /：列出全部命令
  await input.fill('/', { timeout: UI_WAIT_MS });
  await visible(menu);
  await visible(w.getByTestId(ids.composer.slashItem));
  const all = await dataNames(w, ids.composer.slashItem);
  // 前提：列表是全的（保留的 /context、/status 在里面）
  expect(all).toContain('/context');
  expect(all).toContain('/status');
  for (const cmd of ['/login', '/logout', '/upgrade']) expect(all, `斜杠命令列表里不应有 ${cmd}`).not.toContain(cmd);
  expect(removedHits(await entryText(w, ids.composer.slashMenu)), '斜杠命令列表不应有删掉的功能的命令').toEqual([]);

  // 直接打出命令名也找不到
  for (const cmd of ['/login', '/logout', '/upgrade']) {
    await input.fill(cmd, { timeout: UI_WAIT_MS });
    const names = await dataNames(w, ids.composer.slashItem);
    expect(names, `输入 ${cmd} 时斜杠命令列表里不应有 ${cmd}`).not.toContain(cmd);
  }

  await w.keyboard.press('Escape');
  await input.fill('', { timeout: UI_WAIT_MS });
  await hidden(menu);
});

test('删掉的功能 / 设置页和菜单：/usage 打开统计页，没有额度面板', async () => {
  const s = shared();
  const { w } = s;
  const script = recording('single');
  s.beginCase(script);
  await newChat(w);
  await w.getByTestId(ids.composer.input).fill('/usage', { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.composer.send).click({ timeout: UI_WAIT_MS });

  const stats = w.getByTestId(ids.stats.page);
  await visible(stats);
  const text = await entryText(w, ids.stats.page);
  expect(removedHits(text), '统计页不应有额度等删掉的功能').toEqual([]);
  expect(text).not.toContain('重置');
  // /usage 不发给 claude
  expect(s.rpcs('session.send')).toEqual([]);

  await w.keyboard.press('Escape');
  await hidden(stats);
  // 同步点：再发一条普通消息、等这一轮结束，之后确认 /usage 没有发出去（也没有为它开会话）
  await expectCommandsNotSent(w, (m) => s.rpcs(m), userInputText(script), ['/usage']);
});

// ---------- 渲染进程拿不到这些接口 ----------

/** window.api 上不应有的函数（按删掉的功能分组），名字取自原样导入的 preload.js。 */
const REMOVED_API: ReadonlyArray<readonly [feature: string, names: readonly string[]]> = [
  ['服务器列表、配置向导和本机模式', ['setupRun', 'setupCancel', 'onSetupLog', 'pickKey', 'localProbe', 'setupLocal', 'localUser']],
  ['VPN', ['vpnAvailable', 'vpnEncrypt', 'vpnProbe', 'vpnTest', 'vpnAnswer', 'vpnDisconnect', 'vpnList', 'onVpn']],
  ['在 VM 里登录 Claude', ['setupAuthStart', 'setupAuthCode', 'setupApiKey', 'localOpenLogin', 'localAuthCheck']],
  ['更新 claude', ['claudeUpdate']],
  ['模型版本列表', ['claudeModelVersions']],
  ['额度', ['account', 'usageRefresh']],
  ['tmux 和终端视图', ['tmuxAttach', 'tmuxSend', 'tmuxAnswer', 'tmuxTermOpen', 'tmuxTermInput', 'tmuxTermResize', 'tmuxTermClose', 'onTmuxTerm', 'tmuxKey', 'tmuxSnapshot', 'tmuxDetach']],
  ['手机遥控', ['relayPairPut']],
  ['快速输入', ['quickConfig', 'quickGrant', 'quickCtx', 'onQuickSubmit', 'onQuickStatus']],
  ['Webhook', ['notifySend']],
  ['预览插件和插件商店', ['pluginsList', 'pluginsStore', 'pluginsSetSource', 'pluginsInstall', 'pluginsUninstall', 'onPluginProgress']],
  ['软件更新和更新说明', ['checkUpdate', 'installUpdate', 'onUpdate', 'changelog', 'releaseNotes']],
  ['汇率', ['fxUsdCny']],
  ['防休眠', ['keepAwake']],
  ['开机自启', ['autoStart']],
];

/** 一看名字就属于删掉的功能的 window.api 函数（以后新加的也不许）。 */
const REMOVED_API_PATTERN = /^(vpn|tmux|quick|setup|local|fx|plugins)|proxy|webhook|update|autostart|keepawake|relay|usage/i;

test('删掉的功能 / 渲染进程拿不到这些接口', async () => {
  const { w } = shared();
  const keys = await w.evaluate(() => {
    const api = (globalThis as { api?: Record<string, unknown> }).api;
    if (api === undefined || api === null) throw new Error('window.api 不存在');
    return Object.keys(api);
  });
  // 前提：读到的是真的 window.api（有登录和对话用的函数）
  expect(keys).toContain('authLogin');
  expect(keys).toContain('authLogout');

  const present = REMOVED_API.flatMap(([feature, names]) => names.filter((n) => keys.includes(n)).map((n) => `${feature}：${n}`));
  expect(present, 'window.api 上不应有删掉的功能的函数').toEqual([]);
  expect(keys.filter((k) => REMOVED_API_PATTERN.test(k)), 'window.api 上不应有名字属于删掉的功能的函数').toEqual([]);
});

/** 主进程不应注册的 IPC 通道：整个前缀，和单个的通道（名字取自原样导入的 main.js）。 */
const REMOVED_IPC_PREFIXES = ['vpn:', 'setup:', 'local:', 'tmux:', 'quick:', 'update:', 'plugins:', 'fx:', 'usage:', 'relay:'];
const REMOVED_IPC_CHANNELS = [
  'claude:update',
  'claude:modelVersions',
  'claude:account',
  'notify:send',
  'app:auto-start',
  'power:keep-awake',
  'app:changelog',
  'app:releaseNotes',
  'app:localUser',
  'files:pickKey',
];

test('删掉的功能 / 渲染进程拿不到这些接口：主进程没有注册对应的 IPC 通道', async () => {
  const { moor } = shared();
  const channels = await moor.app.evaluate(({ ipcMain }) => {
    // _invokeHandlers 是 ipcMain 上未写进 electron.d.ts 的字段（ipcMain.handle 登记在这里）；
    // 先确认它在，不在就让用例失败而不是读到空表
    const invoke = (ipcMain as unknown as { _invokeHandlers?: unknown })._invokeHandlers;
    if (!(invoke instanceof Map)) throw new Error('ipcMain._invokeHandlers is not available');
    return { handle: [...(invoke as Map<string, unknown>).keys()], on: ipcMain.eventNames().map(String) };
  });
  // 前提：_invokeHandlers 读到的是真的表（有保留的登录通道）；ipcMain.on 的通道用公开的 eventNames() 读
  expect(channels.handle).toContain('auth:login');

  const all = [...new Set([...channels.handle, ...channels.on])];
  const removed = all.filter((c) => REMOVED_IPC_PREFIXES.some((p) => c.startsWith(p)) || REMOVED_IPC_CHANNELS.includes(c));
  expect(removed.sort(), '主进程不应为删掉的功能注册 IPC 通道').toEqual([]);
});
