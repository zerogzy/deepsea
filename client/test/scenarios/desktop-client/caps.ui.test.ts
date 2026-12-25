// 场景测试（界面层）：desktop-client「Skill、MCP 和插件管理」「MCP 凭据不经命令行、不回传」「按对话禁用 Skill 和 MCP 服务器」
// 「附加说明」，以及 13.0 的安全项 S2（Skill 添加用主进程自己的选择框）、S7 的界面层部分（传给渲染进程的数据、MCP 详情、
// 主进程日志里没有值）（tasks 13.1，p1c design.md 决策 9、12、14）。
// 命令行参数、stdin、名字检查、注入在 caps-cli.int.test.ts；VM 上的列表脚本在 client/test/vm-scripts/caps.linux.test.ts。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例新建对话；
// - 沙箱的 bin/claude 换成 useCapsFixtures 的（多一个插件；add-json、remove 之后改沙箱里 claude 的配置，和真实 claude 一样），
//   第一个用例里装上，整个文件共用；
// - VM 上的 MCP 配置、Skill 直接写进沙箱（placeMcpServers、placeSkill）；读列表要 python，先 assertSandboxPython；
// - 文件选择框在主进程里换掉（setDialogs），调用记进 deepsea.stubCalls()；
// - 主进程推给渲染进程的数据用 watchPushes 记下凭据出现的地方；渲染层拿到的列表数据经 window.api.capsGlobal、
//   capsMcpStatus 取（和设置页用的是同一个接口）；
// - 凭据都是假的（deepsea-mcp-secret、deepsea-mcp-header）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import { assertSandboxPython } from '../../ui-kit/index.ts';
import type { UiBackend } from '../../ui-kit/index.ts';
import {
  ATTRS,
  byAttr,
  expectText,
  filesContaining,
  hidden,
  ids,
  newChat,
  norm,
  recording,
  send,
  sessionSid,
  sharedChat,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';
import {
  ENV_NAME,
  HEADER_NAME,
  localSkillDir,
  MCP_HEADER_SECRET,
  MCP_NAME,
  MCP_SECRET,
  deepseaMcpConfig,
  placeMcpServers,
  placeSkill,
  PLUGINS,
  readMcpServers,
  secretsIn,
  useCapsFixtures,
} from './caps-fixtures.ts';
import { callsFrom } from './exec-fixtures.ts';
import { callApi, closeSettings, openSettings, setAppendPrompt, setDialogs, watchPushes } from './files-ui-helpers.ts';
import { sessionInfo, waitSessionState } from './resume-bridge.ts';

/**
 * 中转端 resume 前查会话记录（findConversation）用假实现，只认用例登记过的对话（Claude 对话 ID 和工作目录都要对上）：
 * 测试里中转端跑在宿主机的测试进程里，默认实现（SDK 的 getSessionInfo）读的是测试进程的 CLAUDE_CONFIG_DIR，
 * 也就是宿主机真实的 ~/.claude，不是沙箱，放进沙箱的会话记录它看不到。
 */
const knownConversations = new Map<string, string>();
const chat = sharedChat({
  findConversation: async (claudeSessionId, cwd) => {
    const known = knownConversations.get(claudeSessionId);
    return known !== undefined && path.resolve(known) === path.resolve(cwd);
  },
});

let prepared = false;
/** 第一次用到时把沙箱的 bin/claude 换成 useCapsFixtures 的，并确认 python 的 ~ 在沙箱里。 */
function prepare(be: UiBackend): void {
  assertSandboxPython(be.sandbox);
  if (prepared) return;
  useCapsFixtures(be.sandbox);
  prepared = true;
}

/** 设置页 MCP 列表里的一项。 */
function mcpItem(w: Page, name: string) {
  return byAttr(w.getByTestId(ids.settings.mcpList), ids.settings.mcpItem, ATTRS.name, name);
}

/** 等 n 个 turnCost（第 n 轮结束），停止按钮消失。 */
async function waitTurns(w: Page, n: number): Promise<void> {
  await expect.poll(async () => w.getByTestId(ids.messages.turnCost).count(), { timeout: UI_WAIT_MS }).toBe(n);
  await hidden(w.getByTestId(ids.composer.stop));
}

// ---------- Skill、MCP 和插件管理 ----------

test('Skill、MCP 和插件管理 / 添加一个 Skill', async () => {
  await chat([recording('single')], async ({ be, deepsea, w }) => {
    prepare(be);
    const src = localSkillDir('deepsea-skill');
    await setDialogs(deepsea, { open: [src] });
    const stubsFrom = (await deepsea.stubCalls()).length;
    await openSettings(w, 'skills');
    await w.getByTestId(ids.settings.skillAdd).click({ timeout: UI_WAIT_MS });

    await visible(byAttr(w.getByTestId(ids.settings.skillList), ids.settings.skillItem, ATTRS.name, 'deepsea-skill'));
    const dest = path.join(be.sandbox.claudeConfigDir, 'skills', 'deepsea-skill', 'SKILL.md');
    expect(readFileSync(dest, 'utf8')).toBe(readFileSync(path.join(src, 'SKILL.md'), 'utf8'));
    // 文件夹来自主进程自己的选择框（13.0 的 S2）
    expect((await deepsea.stubCalls()).slice(stubsFrom).filter((c) => c.name === 'dialog.showOpenDialog').length).toBe(1);
    await closeSettings(w);
  });
});

test('MCP 凭据不经命令行、不回传 / 添加带 env 的 MCP 服务器', async () => {
  await chat([recording('single')], async ({ be, deepsea, userData, w }) => {
    prepare(be);
    const calls = callsFrom(be.claudeCalls);
    const pushes = await watchPushes(deepsea, [MCP_SECRET, MCP_HEADER_SECRET]);
    await openSettings(w, 'mcp');
    await w.getByTestId(ids.settings.mcpAdd).click({ timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddName).fill(MCP_NAME, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddCommand).fill('node server.js', { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddEnv).fill(`${ENV_NAME}=${MCP_SECRET}`, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.mcpAddSubmit).click({ timeout: UI_WAIT_MS });

    // 加上之后列表里有它（沙箱里 claude 的配置被改了）
    await visible(mcpItem(w, MCP_NAME));
    const adds = calls().filter((c) => c.args[1] === 'add-json');
    expect(adds.length).toBe(1);
    expect(adds[0]!.code).toBe(0);
    expect(adds[0]!.args[0]).toBe('mcp');
    expect(adds[0]!.args).toContain(MCP_NAME);
    expect(secretsIn(adds[0]!.args.join('\n'))).toEqual([]);
    const sent = JSON.parse(adds[0]!.stdin) as Record<string, unknown>;
    expect(sent.env).toEqual({ [ENV_NAME]: MCP_SECRET });
    expect(sent.command).toBe('node');
    expect(sent.args).toEqual(['server.js']);
    // 前提：VM 上的配置里有这个值
    expect(JSON.stringify(readMcpServers(be.sandbox)[MCP_NAME])).toContain(MCP_SECRET);
    // 列表里只有名字；推给渲染进程的数据、主进程的日志和数据目录里都没有值
    expect(secretsIn(await w.getByTestId(ids.settings.mcpList).innerHTML({ timeout: UI_WAIT_MS }))).toEqual([]);
    expect(await pushes()).toEqual([]);
    expect(filesContaining(userData, MCP_SECRET)).toEqual([]);
    await closeSettings(w);
  });
});

test('MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置', async () => {
  await chat([recording('single')], async ({ be, deepsea, userData, w }) => {
    prepare(be);
    placeMcpServers(be.sandbox, { [MCP_NAME]: deepseaMcpConfig() });
    // 前提：VM 上的配置里有这两个值
    const stored = JSON.stringify(readMcpServers(be.sandbox)[MCP_NAME]);
    expect(stored).toContain(MCP_SECRET);
    expect(stored).toContain(MCP_HEADER_SECRET);
    const pushes = await watchPushes(deepsea, [MCP_SECRET, MCP_HEADER_SECRET]);
    await openSettings(w, 'mcp');

    // 列表里显示 deepsea-mcp 和 env 名、header 名
    const item = mcpItem(w, MCP_NAME).first();
    await visible(item);
    await expectText(item.getByTestId(ids.settings.mcpEnvName), (t) => norm(t).includes(ENV_NAME), `应显示 env 名 ${ENV_NAME}`);
    await expectText(item.getByTestId(ids.settings.mcpHeaderName), (t) => norm(t).includes(HEADER_NAME), `应显示 header 名 ${HEADER_NAME}`);
    expect(secretsIn(await item.innerHTML({ timeout: UI_WAIT_MS }))).toEqual([]);
    // MCP 详情里也只有名字
    await item.click({ timeout: UI_WAIT_MS });
    const detail = w.getByTestId(ids.settings.mcpDetail);
    await expectText(detail, (t) => t.includes(ENV_NAME) && t.includes(HEADER_NAME), `详情应显示 ${ENV_NAME} 和 ${HEADER_NAME}`);
    expect(secretsIn(await detail.innerHTML({ timeout: UI_WAIT_MS }))).toEqual([]);
    await w.keyboard.press('Escape');
    await hidden(detail);
    expect(secretsIn(await w.getByTestId(ids.settings.page).innerHTML({ timeout: UI_WAIT_MS }))).toEqual([]);
    // 渲染层经接口拿到的列表数据里没有值（确实拿到了 deepsea-mcp）
    const data = JSON.stringify([await callApi(w, 'capsGlobal'), await callApi(w, 'capsMcpStatus')]);
    expect(data).toContain(MCP_NAME);
    expect(secretsIn(data)).toEqual([]);
    // 主进程推给渲染进程的数据、主进程日志和数据目录里都没有值
    expect(await pushes()).toEqual([]);
    expect(filesContaining(userData, MCP_SECRET)).toEqual([]);
    expect(filesContaining(userData, MCP_HEADER_SECRET)).toEqual([]);
    await closeSettings(w);
  });
});

test('Skill、MCP 和插件管理 / 删除一个 MCP 服务器', async () => {
  await chat([recording('single')], async ({ be, w }) => {
    prepare(be);
    placeMcpServers(be.sandbox, { [MCP_NAME]: deepseaMcpConfig() });
    const calls = callsFrom(be.claudeCalls);
    await openSettings(w, 'mcp');
    const item = mcpItem(w, MCP_NAME).first();
    await visible(item);
    await item.hover({ timeout: UI_WAIT_MS });
    await item.getByTestId(ids.settings.mcpRemove).click({ timeout: UI_WAIT_MS });
    await w.getByTestId(ids.settings.removeConfirm).click({ timeout: UI_WAIT_MS });

    // MCP 列表里没有它
    await expect.poll(async () => mcpItem(w, MCP_NAME).count(), { timeout: UI_WAIT_MS }).toBe(0);
    // VM 上的 claude 命令行以 mcp remove 和 deepsea-mcp 被调用
    const removes = calls().filter((c) => c.args[0] === 'mcp' && c.args[1] === 'remove');
    expect(removes.length).toBe(1);
    expect(removes[0]!.args).toContain(MCP_NAME);
    expect(removes[0]!.code).toBe(0);
    expect(readMcpServers(be.sandbox)[MCP_NAME]).toBeUndefined();
    await closeSettings(w);
  });
});

test('Skill、MCP 和插件管理 / 列出插件', async () => {
  await chat([recording('single')], async ({ be, w }) => {
    prepare(be);
    const calls = callsFrom(be.claudeCalls);
    await openSettings(w, 'plugins');

    const list = w.getByTestId(ids.settings.pluginList);
    for (const p of PLUGINS) await visible(byAttr(list, ids.settings.pluginItem, ATTRS.name, String(p.id)));
    await expect.poll(async () => list.getByTestId(ids.settings.pluginItem).count(), { timeout: UI_WAIT_MS }).toBe(PLUGINS.length);
    expect(calls().filter((c) => c.args.join(' ') === 'plugin list --json').length).toBeGreaterThanOrEqual(1);
    await closeSettings(w);
  });
});

// ---------- 按对话禁用 Skill 和 MCP 服务器 ----------

test('按对话禁用 Skill 和 MCP 服务器 / 禁用后开对话', async () => {
  const script = recording('single');
  await chat([script], async ({ be, rpcs, w }) => {
    prepare(be);
    placeSkill(be.sandbox, 'pdf');
    placeMcpServers(be.sandbox, { [MCP_NAME]: deepseaMcpConfig() });
    await newChat(w);
    await w.getByTestId(ids.newChat.capsToggle).click({ timeout: UI_WAIT_MS });
    const skill = byAttr(w, ids.newChat.skillCheckbox, ATTRS.name, 'pdf').first();
    const mcp = byAttr(w, ids.newChat.mcpCheckbox, ATTRS.name, MCP_NAME).first();
    await visible(skill);
    await visible(mcp);
    // 前提：默认都勾着（用）
    expect(await skill.isChecked()).toBe(true);
    expect(await mcp.isChecked()).toBe(true);
    await skill.setChecked(false, { timeout: UI_WAIT_MS });
    await mcp.setChecked(false, { timeout: UI_WAIT_MS });
    await send(w, userInputText(script));

    const open = await waitRpc(rpcs, 'session.open');
    expect(open.disabledSkills).toEqual(['pdf']);
    expect(open.disabledMcpServers).toEqual([MCP_NAME]);
    await waitTurnEnd(w);
  });
});

test('按对话禁用 Skill 和 MCP 服务器 / 对话开始后不能改', async () => {
  const script = recording('single');
  await chat([script], async ({ be, w }) => {
    prepare(be);
    placeSkill(be.sandbox, 'pdf');
    placeMcpServers(be.sandbox, { [MCP_NAME]: deepseaMcpConfig() });
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurnEnd(w);

    await w.getByTestId(ids.newChat.capsToggle).click({ timeout: UI_WAIT_MS });
    await visible(byAttr(w, ids.newChat.skillCheckbox, ATTRS.name, 'pdf'));
    await visible(byAttr(w, ids.newChat.mcpCheckbox, ATTRS.name, MCP_NAME));
    for (const id of [ids.newChat.skillCheckbox, ids.newChat.mcpCheckbox]) {
      const boxes = w.getByTestId(id);
      const n = await boxes.count();
      expect(n).toBeGreaterThan(0);
      for (let i = 0; i < n; i++) expect(await boxes.nth(i).isDisabled(), `${id} 第 ${i + 1} 个仍可改`).toBe(true);
    }
    await w.keyboard.press('Escape');
  });
});

// ---------- 附加说明 ----------

test('附加说明 / 设置页的提示', async () => {
  await chat([recording('single')], async ({ w }) => {
    await openSettings(w, 'general');
    await visible(w.getByTestId(ids.settings.appendSystemPrompt));
    await expectText(w.getByTestId(ids.settings.appendSystemPromptHint), (t) => t.includes('只对新对话生效'), '额外说明旁边应有"只对新对话生效"');
    await closeSettings(w);
  });
});

test('附加说明 / 新对话带上额外说明', async () => {
  const script = recording('single');
  await chat([script], async ({ rpcs, w }) => {
    await setAppendPrompt(w, '请用中文回答');
    try {
      await newChat(w);
      await send(w, userInputText(script));
      const open = await waitRpc(rpcs, 'session.open');
      expect(open.appendSystemPrompt).toBe('请用中文回答');
      await waitTurnEnd(w);
    } finally {
      await setAppendPrompt(w, '');
    }
  });
});

test('附加说明 / 改了说明不影响已有对话', async () => {
  const first = recording('resume-1');
  const second = recording('resume-2');
  await chat([first, second], async (ctx) => {
    const { rpcs, w } = ctx;
    await setAppendPrompt(w, '说明一');
    try {
      // 对话 A 以"说明一"开始
      await newChat(w);
      await send(w, userInputText(first));
      await waitTurns(w, 1);
      const sid = await sessionSid(rpcs);
      const open1 = await waitRpc(rpcs, 'session.open');
      expect(open1.appendSystemPrompt).toBe('说明一');
      expect(open1.resume).toBeUndefined();
      const other = await ctx.other();
      const info = await sessionInfo(other, sid);
      expect(info?.claudeSessionId).toBeTruthy();
      // VM 上 claude 留下了 A 的会话记录（见 knownConversations 的说明）
      knownConversations.set(info!.claudeSessionId, info!.cwd);
      const item = byAttr(w, ids.conversations.item, ATTRS.sid, sid).first();
      await visible(item);
      const convId = await item.getAttribute(ATTRS.conversationId, { timeout: UI_WAIT_MS });
      expect(convId).toBeTruthy();

      // 设置改成"说明二"；A 的会话在中转端关闭
      await setAppendPrompt(w, '说明二');
      await other.call('session.close', { sid });
      await waitSessionState(other, sid, 'gone', UI_WAIT_MS);

      // 再在 A 里发一条消息
      await byAttr(w, ids.conversations.item, ATTRS.conversationId, convId!).first().click({ timeout: UI_WAIT_MS });
      await send(w, userInputText(second));
      const open2 = await waitRpc(rpcs, 'session.open', (p) => p.resume !== undefined, '带 resume 的 session.open');
      expect(open2.resume).toBe(info!.claudeSessionId);
      expect(open2.appendSystemPrompt).toBe('说明一');
      await waitTurns(w, 2);
    } finally {
      await setAppendPrompt(w, '');
    }
  });
});
