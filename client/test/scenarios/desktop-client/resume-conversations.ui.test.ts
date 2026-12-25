// 场景测试（界面层）：desktop-client「历史对话」「分叉」「删除对话」（p1c design.md 决策 5、14，tasks 11.1），
// 以及第 1 轮审查补的「回退和编辑」（R1）、「额外说明沿用开对话时的那一份」（R5）。
// 只测界面上看得到的：历史对话列表的标题和时间、继续一个历史对话后先显示历史消息、"从这里分叉"新建的对话显示到哪里、
// 删除的确认、本机记录文件和 VM 上的会话记录。分叉和删除发给中转端的参数另在 resume-conversations.int.test.ts 里测；
// 列表和读取脚本本身（只列这个文件夹、标题回退、mtime、读出消息）在 client/test/vm-scripts/history.linux.test.ts。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例换回放、新建对话；
// - 中转端查会话记录（findConversation、findMessage）用假实现，总是找得到：宿主机上的中转端没有 claude 的会话记录，
//   默认实现会去读真实的 ~/.claude；
// - VM 上的会话记录：录制时保存的 fixtures/transcripts/，按 claude 的布局放进沙箱的 CLAUDE_CONFIG_DIR（placeTranscript），
//   条目里的 cwd 换成用例的工作目录 D；"没有标题"的对话去掉 ai-title 条目；
// - 读会话记录要 python：先断言沙箱里的 python3 跑得起来、~ 落在沙箱里（assertSandboxPython），否则用例无效；
// - 工作目录 D 用沙箱里建好的目录（测试里中转端跑在宿主机上，VM 上的绝对路径就是宿主机的绝对路径）；
//   打开 D 的历史对话列表：新建对话、填工作目录 D，再点 ids.history.open；
// - 本机的对话记录文件：数据目录下 sessions/<对话 ID>.json（claude-remote 的布局），对话 ID 取列表项的 data-conversation-id。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { Locator, Page } from 'playwright';
import { assertSandboxPython } from '../../ui-kit/index.ts';
import {
  assistantBlocks,
  ATTRS,
  byAttr,
  CONNECTION_STATE_TEXT,
  expectConnectionState,
  expectShownContaining,
  expectShownTexts,
  hidden,
  ids,
  isResult,
  messageText,
  newChat,
  norm,
  outs,
  recording,
  send,
  sessionSid,
  sharedChat,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitEmittedNth,
  waitRpc,
} from './chat-helpers.ts';
import type { Json, UiCtx } from './chat-helpers.ts';
import { setAppendPrompt } from './files-ui-helpers.ts';
import { sessionInfo, waitSessionState } from './resume-bridge.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import {
  placeTranscript,
  transcriptAssistantTexts,
  transcriptEntries,
  transcriptTitle,
  transcriptUserTexts,
  withoutTitles,
} from './resume-transcripts.ts';

const chat = sharedChat({ findConversation: async () => true, findMessage: async () => true });

let dirs = 0;
/** 沙箱里新建一个工作目录。 */
function workDir(home: string, name: string): string {
  const d = path.join(home, `deepsea-test-${name}-${++dirs}`);
  mkdirSync(d, { recursive: true });
  return d;
}

/** 打开工作目录 d 的历史对话列表，返回列表。 */
async function openHistory(w: Page, d: string): Promise<Locator> {
  await newChat(w, { cwd: d });
  await w.getByTestId(ids.history.open).click({ timeout: UI_WAIT_MS });
  const list = w.getByTestId(ids.history.list);
  await visible(list);
  return list;
}

/** 等这一轮结束：停止按钮消失，并且已经有 n 个花费显示。 */
async function waitTurns(w: Page, n: number): Promise<void> {
  await expect.poll(async () => w.getByTestId(ids.messages.turnCost).count(), { timeout: UI_WAIT_MS }).toBe(n);
  await hidden(w.getByTestId(ids.composer.stop));
}

// ---------- 历史对话 ----------

test('历史对话 / 列出历史对话', async () => {
  // 一个有标题（thinking），一个没有标题（fork-1 去掉 ai-title），另一个文件夹里还有一个（fork-2）
  const titled = transcriptEntries('thinking');
  const title = transcriptTitle(titled);
  expect(title).toBeDefined();
  const untitled = withoutTitles(transcriptEntries('fork-1'));
  expect(transcriptTitle(untitled)).toBeUndefined();
  const firstUser = transcriptUserTexts(untitled)[0]!;
  const elsewhere = transcriptEntries('fork-2');
  // 每个用例用各自的对话 ID：同一个沙箱里共用的 CLAUDE_CONFIG_DIR 下不能有两个同名的会话记录（真实 VM 上一个 ID 只在一个目录里）
  const [idTitled, idUntitled, idElsewhere] = [randomUUID(), randomUUID(), randomUUID()];

  await chat([recording('single')], async ({ be, w }) => {
    assertSandboxPython(be.sandbox);
    const d = workDir(be.sandbox.home, 'hist-list');
    const e = workDir(be.sandbox.home, 'hist-other');
    const configDir = be.sandbox.claudeConfigDir;
    placeTranscript(titled, { configDir, cwd: d, sessionId: idTitled, mtimeMs: Date.UTC(2026, 2, 4, 10, 0, 0) });
    placeTranscript(untitled, { configDir, cwd: d, sessionId: idUntitled, mtimeMs: Date.UTC(2026, 4, 6, 10, 0, 0) });
    placeTranscript(elsewhere, { configDir, cwd: e, sessionId: idElsewhere, mtimeMs: Date.UTC(2026, 5, 7, 10, 0, 0) });

    const list = await openHistory(w, d);
    const itemTitled = byAttr(list, ids.history.item, ATTRS.conversationId, idTitled!);
    const itemUntitled = byAttr(list, ids.history.item, ATTRS.conversationId, idUntitled!);
    await visible(itemTitled);
    await visible(itemUntitled);
    // 只有 D 的两个对话
    await expect.poll(async () => list.getByTestId(ids.history.item).count(), { timeout: UI_WAIT_MS }).toBe(2);
    expect(await byAttr(list, ids.history.item, ATTRS.conversationId, idElsewhere!).count()).toBe(0);

    // 标题：有标题的显示标题；没有标题的显示第一条用户消息的开头
    expect(norm((await itemTitled.getByTestId(ids.history.title).textContent({ timeout: UI_WAIT_MS })) ?? '')).toBe(norm(title!));
    const shown = norm((await itemUntitled.getByTestId(ids.history.title).textContent({ timeout: UI_WAIT_MS })) ?? '').replace(/(\.\.\.|…)$/, '');
    expect(shown.length).toBeGreaterThanOrEqual(Math.min(10, norm(firstUser).length));
    expect(norm(firstUser).startsWith(shown)).toBe(true);

    // 最后修改时间：各自显示，两个文件的时间不同，显示也不同
    const mtimeTitled = norm((await itemTitled.getByTestId(ids.history.mtime).textContent({ timeout: UI_WAIT_MS })) ?? '');
    const mtimeUntitled = norm((await itemUntitled.getByTestId(ids.history.mtime).textContent({ timeout: UI_WAIT_MS })) ?? '');
    expect(mtimeTitled).not.toBe('');
    expect(mtimeUntitled).not.toBe('');
    expect(mtimeTitled).not.toBe(mtimeUntitled);
  });
});

test('历史对话 / 继续一个历史对话', async () => {
  const entries = transcriptEntries('fork-1');
  // 用例自己的对话 ID（见「列出历史对话」里的说明），条目里的 sessionId 由 placeTranscript 一起换
  const id = randomUUID();
  const histUsers = transcriptUserTexts(entries);
  const histReplies = transcriptAssistantTexts(entries);
  expect(histUsers.length).toBe(2);
  expect(histReplies.length).toBe(2);
  // 继续时 claude 以 resume 启动：用录制 resume-2（接上之前的对话再跑一轮）
  const script = recording('resume-2');
  const text = userInputText(script);
  const reply = assistantBlocks(script, 'text')
    .map((b) => String(b.text))
    .join('');
  expect(reply).not.toBe('');

  await chat([script], async ({ be, rpcs, w }) => {
    assertSandboxPython(be.sandbox);
    const d = workDir(be.sandbox.home, 'hist-resume');
    placeTranscript(entries, { configDir: be.sandbox.claudeConfigDir, cwd: d, sessionId: id });
    const list = await openHistory(w, d);
    const item = byAttr(list, ids.history.item, ATTRS.conversationId, id);
    await visible(item);
    await item.getByTestId(ids.history.resume).click({ timeout: UI_WAIT_MS });

    // 先显示会话记录里的历史消息
    await expectShownContaining(w, ids.messages.user, histUsers, '历史的用户消息');
    await expectShownTexts(w, ids.messages.assistant, histReplies, '历史的回复');

    await send(w, text);
    const open = await waitRpc(rpcs, 'session.open');
    expect(open.resume).toBe(id);
    expect(open.cwd).toBe(d);
    expect(open.forkAt).toBeUndefined();
    // 历史消息在前，新的回复在后
    await expectShownTexts(w, ids.messages.assistant, [...histReplies, reply], '继续后的回复');
    await expectShownContaining(w, ids.messages.user, [...histUsers, text], '继续后的用户消息');
    expect(rpcs('session.open').length).toBe(1);
  });
});

// ---------- 分叉 ----------

/** assistant 消息上的"从这里分叉"：在带 data-message-uuid 的消息里，或者按钮自己带这个属性。 */
function forkButton(w: Page, uuid: string): Locator {
  const attr = `${ATTRS.messageUuid}=${JSON.stringify(uuid)}`;
  return w.locator(`[${attr}] [data-testid="${ids.messages.fork}"], [data-testid="${ids.messages.fork}"][${attr}]`);
}

// 耗时可能超出 10 秒预算：原对话要跑两轮，每轮按 3 秒安静期结束。
test('分叉 / 从一条回复分叉', async () => {
  const f1 = recording('fork-1');
  const f2 = recording('fork-2');
  // 录制形态：fork-1 两轮；fork-2 从 fork-1 第一轮的回复分出来
  const assistants = outs(f1).filter((l) => l.obj.type === 'assistant');
  expect(assistants.length).toBe(2);
  const at = String(assistants[0]!.obj.uuid);
  expect(f2.args).toContain(`--resume-session-at=${at}`);
  const users = [userInputText(f1, 0), userInputText(f1, 1)];
  const replies = assistantBlocks(f1, 'text').map((b) => String(b.text));
  expect(replies.length).toBe(2);
  const forkReply = assistantBlocks(f2, 'text')
    .map((b) => String(b.text))
    .join('');

  await chat([f1, f2], async (ctx) => {
    const { rpcs, w } = ctx;
    await newChat(w);
    await send(w, users[0]!);
    await waitTurns(w, 1);
    await send(w, users[1]!);
    await waitTurns(w, 2);
    const sid = await sessionSid(rpcs);
    const original = await sessionInfo(await ctx.other(), sid);
    expect(original).toBeDefined();
    const convs = await w.getByTestId(ids.conversations.item).count();

    // 在第一轮的回复上选"从这里分叉"
    const msg = byAttr(w, ids.messages.assistant, ATTRS.messageUuid, at);
    await visible(msg);
    await msg.first().hover({ timeout: UI_WAIT_MS });
    await forkButton(w, at).first().click({ timeout: UI_WAIT_MS });

    // 新建了一个对话，显示到这条回复为止
    await expect.poll(async () => w.getByTestId(ids.conversations.item).count(), { timeout: UI_WAIT_MS }).toBe(convs + 1);
    await expectShownContaining(w, ids.messages.user, [users[0]!], '分叉出的对话的用户消息');
    await expectShownTexts(w, ids.messages.assistant, [replies[0]!], '分叉出的对话的回复');

    await send(w, userInputText(f2));
    const open = await waitRpc(rpcs, 'session.open', (p) => p.forkAt !== undefined, '分叉的 session.open');
    expect(open.resume).toBe(original!.claudeSessionId);
    expect(open.forkAt).toBe(at);
    await expectShownTexts(w, ids.messages.assistant, [replies[0]!, forkReply], '分叉出的对话发消息后的回复');

    // 原对话仍显示两轮
    await byAttr(w, ids.conversations.item, ATTRS.sid, sid).first().click({ timeout: UI_WAIT_MS });
    await expectShownContaining(w, ids.messages.user, users, '原对话的用户消息');
    await expectShownTexts(w, ids.messages.assistant, replies, '原对话的回复');
    expect(rpcs('session.interrupt')).toEqual([]);
    expect(rpcs('session.close')).toEqual([]);
  });
});

// ---------- 回退和编辑（审查第 1 轮 R1） ----------
//
// 回退、编辑之后，原来的会话要先关掉（session.close 原来的 sid），下一条消息开新会话：回退到第二条用户消息时从第一轮的回复
// 分叉（session.open 带 resume 和 forkAt），编辑第一条用户消息时开一个全新的会话；都不能再 session.send 到原来的 sid。
// 没连上、关不掉原来的会话时照样回退（第 2 轮 F5）：应用先忘掉这个对话和原会话的绑定，session.close 发不出去也不提示，
// 旧会话留在 VM 上等空闲回收；连上后下一条消息照样开新会话，不发进原来的 sid。
// 用户消息上的「回退到这里」「编辑」和确认框、编辑框的按钮在 ids.ts 里没有 testid：在 message-user 元素里按按钮文字找。

/**
 * 当前对话里第 i 条用户消息上的操作按钮（按文字）。不切换对话、不重画消息区：一轮结束时这些按钮就该补画出来（632dcbb）。
 */
async function userMessageAction(w: Page, i: number, label: string): Promise<Locator> {
  const msg = w.getByTestId(ids.messages.user).nth(i);
  await visible(msg);
  await msg.hover({ timeout: UI_WAIT_MS });
  return msg.getByRole('button', { name: label, exact: true });
}

// 耗时超过 10 秒预算（本机约 10.5 秒）：原对话两轮加分叉后一轮，每轮按 3 秒安静期结束。
test('回退和编辑 / 回退后下一条消息从分叉点开新会话，不再发进原会话', async () => {
  const f1 = recording('fork-1');
  const f2 = recording('fork-2');
  const assistants = outs(f1).filter((l) => l.obj.type === 'assistant');
  expect(assistants.length).toBe(2);
  const at = String(assistants[0]!.obj.uuid);
  expect(f2.args).toContain(`--resume-session-at=${at}`);
  const users = [userInputText(f1, 0), userInputText(f1, 1)];

  await chat([f1, f2], async (ctx) => {
    const { replay, rpcs, w } = ctx;
    await newChat(w);
    await send(w, users[0]!);
    await waitTurns(w, 1);
    await send(w, users[1]!);
    await waitTurns(w, 2);
    // 一轮结束后不切换对话：刚结束这一轮的用户消息下就有可用的「回退到这里」（632dcbb 的回归测试）
    const rewindButton = await userMessageAction(w, 1, '回退到这里');
    await visible(rewindButton);
    expect(await rewindButton.isEnabled()).toBe(true);
    const sid = await sessionSid(rpcs);
    const original = await sessionInfo(await ctx.other(), sid);
    expect(original).toBeDefined();
    const sendsBefore = rpcs('session.send').length;

    // 回退到第二条用户消息，确认
    await rewindButton.click({ timeout: UI_WAIT_MS });
    await w.getByRole('button', { name: '回退', exact: true }).click({ timeout: UI_WAIT_MS });
    // 原来的会话被关掉；那条消息放回输入框
    const close = await waitRpc(rpcs, 'session.close');
    expect(close.sid).toBe(sid);
    await expect.poll(() => w.getByTestId(ids.composer.input).inputValue(), { timeout: UI_WAIT_MS }).toBe(users[1]);

    // 改一下再发：开新会话，带 resume 和 forkAt（第一轮回复的 uuid）
    await send(w, userInputText(f2));
    const open = await waitRpc(rpcs, 'session.open', (p) => p.forkAt !== undefined, '回退后带 forkAt 的 session.open');
    expect(open.resume).toBe(original!.claudeSessionId);
    expect(open.forkAt).toBe(at);
    await waitRpc(rpcs, 'session.send', (p) => p.sid !== sid, '回退后发到新会话的 session.send');
    // 回退之后没有任何消息发进原会话
    expect(rpcs('session.send').slice(sendsBefore).filter((r) => r.params.sid === sid)).toEqual([]);
    expect(rpcs('session.open').length).toBe(2);
    // 分叉出的这一轮按录制走完
    await waitEmittedNth(replay, 3, isResult, ' result');
    await hidden(w.getByTestId(ids.composer.stop));
  });
});

test('回退和编辑 / 编辑第一条消息后开全新的会话，不再发进原会话', async () => {
  const script = recording('single');
  const edited = `${userInputText(script)} deepsea-test-edited`;
  await chat([script, recording('single')], async (ctx) => {
    const { replay, rpcs, w } = ctx;
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurns(w, 1);
    const sid = await sessionSid(rpcs);
    const original = await sessionInfo(await ctx.other(), sid);
    expect(original).toBeDefined();

    // 编辑第一条用户消息，保存并重新发送
    await (await userMessageAction(w, 0, '编辑')).click({ timeout: UI_WAIT_MS });
    const box = w.getByTestId(ids.messages.user).first().getByRole('textbox');
    await box.fill(edited, { timeout: UI_WAIT_MS });
    await w.getByRole('button', { name: '保存并重新发送', exact: true }).click({ timeout: UI_WAIT_MS });

    const close = await waitRpc(rpcs, 'session.close');
    expect(close.sid).toBe(sid);
    // 第一条消息之前没有回复可以分叉：开一个全新的会话（不带 resume、forkAt），不是接上原来的对话
    await expect.poll(() => rpcs('session.open').length, { timeout: UI_WAIT_MS }).toBe(2);
    const reopen = rpcs('session.open')[1]!.params;
    expect(reopen.resume).toBeUndefined();
    expect(reopen.forkAt).toBeUndefined();
    const resent = await waitRpc(rpcs, 'session.send', (p) => p.sid !== sid, '编辑后发到新会话的 session.send');
    expect(messageText(resent.message)).toBe(edited);
    expect(rpcs('session.send').filter((r) => r.params.sid === sid).length, '原会话只收到编辑前的那一条').toBe(1);
    await waitEmittedNth(replay, 2, isResult, ' result');
    await hidden(w.getByTestId(ids.composer.stop));
  });
});

// 回退到第一条用户消息：之前没有回复可以分叉，连上后开的是全新的会话（同「编辑第一条消息」）。
test('回退和编辑 / 没连上时照样回退，连上后下一条消息开新会话', async () => {
  const script = recording('single');
  const text = userInputText(script);
  await chat([script, script], async ({ be, replay, rpcs, w }) => {
    await newChat(w);
    await send(w, text);
    await waitTurns(w, 1);
    const sid = await sessionSid(rpcs);
    const convs = await w.getByTestId(ids.conversations.item).count();

    // 断开应用和网关：关会话的请求发不出去
    be.appLink.blackhole();
    be.appLink.dropAll();
    try {
      await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);
      await (await userMessageAction(w, 0, '回退到这里')).click({ timeout: UI_WAIT_MS });
      await w.getByRole('button', { name: '回退', exact: true }).click({ timeout: UI_WAIT_MS });
      // 照样回退：消息撤回到回退点，原文放回输入框，原来的完整对话另存了一份
      await expect.poll(() => w.getByTestId(ids.composer.input).inputValue(), { timeout: UI_WAIT_MS }).toBe(text);
      await expect.poll(() => w.getByTestId(ids.messages.user).count(), { timeout: UI_WAIT_MS }).toBe(0);
      expect(await w.getByTestId(ids.messages.assistant).count()).toBe(0);
      await expect.poll(() => w.getByTestId(ids.conversations.item).count(), { timeout: UI_WAIT_MS }).toBe(convs + 1);
      // session.close 没发出去，也没有「现在不能回退」的提示
      expect(rpcs('session.close')).toEqual([]);
      expect((await w.getByTestId(ids.main.toast).allTextContents()).filter((t) => t.includes('现在不能回退'))).toEqual([]);
    } finally {
      be.appLink.restore();
      be.appLink.dropAll();
    }
    await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);

    // 连上后发这条消息：开新会话（全新的，不带 resume、forkAt），不发进原来的 sid
    await w.getByTestId(ids.composer.send).click({ timeout: UI_WAIT_MS });
    await expect.poll(() => rpcs('session.open').length, { timeout: UI_WAIT_MS }).toBe(2);
    const reopen = rpcs('session.open')[1]!.params;
    expect(reopen.resume).toBeUndefined();
    expect(reopen.forkAt).toBeUndefined();
    const resent = await waitRpc(rpcs, 'session.send', (p) => p.sid !== sid, '回退后发到新会话的 session.send');
    expect(messageText(resent.message)).toBe(text);
    await waitEmittedNth(replay, 2, isResult, ' result');
    expect(rpcs('session.send').filter((r) => r.params.sid === sid).length, '原会话只收到回退前的那一条').toBe(1);
    expect((await w.getByTestId(ids.main.toast).allTextContents()).filter((t) => t.includes('现在不能回退'))).toEqual([]);
    await hidden(w.getByTestId(ids.composer.stop));
  });
});

// ---------- 额外说明沿用开对话时的那一份（审查第 1 轮 R5） ----------
//
// 设置里的额外说明只对新对话生效：对话开始时记下一份，之后改设置不影响它。分支、/fork、/subtask 建的对话沿用原对话记下的
// 那一份；导入的对话用导入时的设置；没记过的旧对话第一次开会话时记下当时的设置。看的是 session.open 的 appendSystemPrompt。
// 造数据：
// - 原对话用回放 single 真跑一轮（分叉点要有真实的回复）；分支、/fork、/subtask 各开一次会话，用第二份 single；
// - 导入的对话：会话记录放进沙箱（同「继续一个历史对话」），在历史对话列表里点继续，claude 用 resume-2；
// - 没记过的旧对话：直接构造。导入一个对话后，在渲染进程的对话数据里删掉它的 appendPrompt 字段——和升级前写下、
//   启动时从数据文件读进来的对话一样（数据文件里的对话就是这份数据原样存盘）。不改数据文件再重启应用：一样的状态，省一次重启。
// 每个用例结束时把设置改回空。

/** 设置里的额外说明先改成 first，跑 body，最后改回空。 */
async function withAppendPrompt(w: Page, first: string, body: () => Promise<void>): Promise<void> {
  await setAppendPrompt(w, first);
  try {
    await body();
  } finally {
    await setAppendPrompt(w, '');
  }
}

/** 新对话里发 single 的消息、等这一轮结束，返回 sid（这时额外说明是 expected）。 */
async function originalConversation(ctx: UiCtx, script: ReplayScript, expected: string): Promise<string> {
  const { rpcs, w } = ctx;
  await newChat(w);
  await send(w, userInputText(script));
  await waitTurns(w, 1);
  expect((await waitRpc(rpcs, 'session.open')).appendSystemPrompt).toBe(expected);
  return sessionSid(rpcs);
}

/** 第 2 次 session.open（新建出来的对话开会话）。 */
async function secondOpen(ctx: UiCtx): Promise<Json> {
  await expect.poll(() => ctx.rpcs('session.open').length, { timeout: UI_WAIT_MS }).toBe(2);
  return ctx.rpcs('session.open')[1]!.params;
}

test('额外说明 / 从回复分支：沿用原对话记下的那一份', async () => {
  const script = recording('single');
  const assistants = outs(script).filter((l) => l.obj.type === 'assistant');
  expect(assistants.length).toBe(1);
  const at = String(assistants[0]!.obj.uuid);
  await chat([script, script], async (ctx) => {
    const { replay, w } = ctx;
    await withAppendPrompt(w, '说明一', async () => {
      const sid = await originalConversation(ctx, script, '说明一');
      await setAppendPrompt(w, '说明二');
      await byAttr(w, ids.conversations.item, ATTRS.sid, sid).first().click({ timeout: UI_WAIT_MS });
      const msg = byAttr(w, ids.messages.assistant, ATTRS.messageUuid, at);
      await visible(msg);
      await msg.first().hover({ timeout: UI_WAIT_MS });
      await forkButton(w, at).first().click({ timeout: UI_WAIT_MS });
      await send(w, userInputText(script));
      const open = await secondOpen(ctx);
      expect(open.forkAt).toBe(at);
      expect(open.appendSystemPrompt).toBe('说明一');
      await waitEmittedNth(replay, 2, isResult, '分支这一轮的 result');
    });
  });
});

for (const cmd of ['fork', 'subtask'] as const) {
  test(`额外说明 / /${cmd}：沿用原对话记下的那一份`, async () => {
    const script = recording('single');
    await chat([script, script], async (ctx) => {
      const { replay, w } = ctx;
      await withAppendPrompt(w, '说明一', async () => {
        const sid = await originalConversation(ctx, script, '说明一');
        await setAppendPrompt(w, '说明二');
        await byAttr(w, ids.conversations.item, ATTRS.sid, sid).first().click({ timeout: UI_WAIT_MS });
        await send(w, `/${cmd} deepsea-test-${cmd}-task`);
        const open = await secondOpen(ctx);
        expect(open.forkAt).toBeDefined();
        expect(open.appendSystemPrompt).toBe('说明一');
        await waitEmittedNth(replay, 2, isResult, `/${cmd} 这一轮的 result`);
      });
    });
  });
}

/** 把会话记录放进沙箱、在历史对话列表里点继续（导入），等历史消息显示出来。返回 Claude 对话 ID。 */
async function importConversation(ctx: UiCtx, name: string): Promise<string> {
  const { be, w } = ctx;
  assertSandboxPython(be.sandbox);
  const entries = transcriptEntries('fork-1');
  const id = randomUUID();
  const d = workDir(be.sandbox.home, name);
  placeTranscript(entries, { configDir: be.sandbox.claudeConfigDir, cwd: d, sessionId: id });
  const list = await openHistory(w, d);
  const item = byAttr(list, ids.history.item, ATTRS.conversationId, id);
  await visible(item);
  await item.getByTestId(ids.history.resume).click({ timeout: UI_WAIT_MS });
  await expectShownContaining(w, ids.messages.user, transcriptUserTexts(entries), '导入的对话的历史消息');
  return id;
}

/** 回到本机对话 ID 为 convId 的导入对话（关掉设置页后），等它的用户消息显示出来：历史的，再加上之后发过的 sent。 */
async function backTo(w: Page, convId: string, sent: string[] = []): Promise<void> {
  await byAttr(w, ids.conversations.item, ATTRS.conversationId, convId).first().click({ timeout: UI_WAIT_MS });
  await expectShownContaining(w, ids.messages.user, [...transcriptUserTexts(transcriptEntries('fork-1')), ...sent], '导入的对话的用户消息');
}

/**
 * 导入的对话（Claude 对话 ID 为 claudeId）在本机的对话 ID。列表项上只有本机对话 ID，没有 Claude 对话 ID：
 * 到渲染进程的对话数据里查（data 是页面脚本顶层的 let，只能用字符串表达式在页面的全局作用域里取）。
 */
async function importedConversationId(w: Page, claudeId: string): Promise<string> {
  const id = (await w.evaluate(`(data.sessions.find((s) => s.claudeId === ${JSON.stringify(claudeId)}) || {}).id`)) as string | undefined;
  expect(id, `导入的对话 ${claudeId}`).toBeTruthy();
  return id!;
}

test('额外说明 / 导入的对话：用导入时的设置', async () => {
  const script = recording('resume-2');
  await chat([script], async (ctx) => {
    const { rpcs, replay, w } = ctx;
    await withAppendPrompt(w, '说明一', async () => {
      const id = await importConversation(ctx, 'append-import');
      const convId = await importedConversationId(w, id);
      await setAppendPrompt(w, '说明二');
      await backTo(w, convId);
      await send(w, userInputText(script));
      const open = await waitRpc(rpcs, 'session.open');
      expect(open.resume).toBe(id);
      expect(open.appendSystemPrompt).toBe('说明一');
      await waitEmittedNth(replay, 1, isResult, ' result');
    });
  });
});

test('额外说明 / 没记过的旧对话：第一次开会话时记下，之后改设置不影响', async () => {
  const script = recording('resume-2');
  await chat([script, script], async (ctx) => {
    const { replay, rpcs, w } = ctx;
    await withAppendPrompt(w, '说明一', async () => {
      const claudeId = await importConversation(ctx, 'append-legacy');
      const convId = await importedConversationId(w, claudeId);
      // 构造升级前的对话：删掉它记下的额外说明并存盘
      const cid = JSON.stringify(convId);
      const had = await w.evaluate(`(() => { const s = findSession(${cid}); const before = s.appendPrompt; delete s.appendPrompt; save(${cid}); return before; })()`);
      expect(had).toBe('说明一');
      expect(await w.evaluate(`'appendPrompt' in findSession(${cid})`)).toBe(false);

      // 第一次开会话：用当时设置里的「说明二」
      await setAppendPrompt(w, '说明二');
      await backTo(w, convId);
      await send(w, userInputText(script));
      const open1 = await waitRpc(rpcs, 'session.open');
      expect(open1.appendSystemPrompt).toBe('说明二');
      await waitEmittedNth(replay, 1, isResult, '第一次会话的 result');
      await hidden(w.getByTestId(ids.composer.stop));
      const sid = await sessionSid(rpcs);

      // 会话在中转端关掉，设置改成「说明三」，再发一条：仍是「说明二」
      const other = await ctx.other();
      await other.call('session.close', { sid });
      await waitSessionState(other, sid, 'gone', UI_WAIT_MS);
      await setAppendPrompt(w, '说明三');
      await backTo(w, convId, [userInputText(script)]);
      await send(w, userInputText(script));
      const open2 = await secondOpen(ctx);
      expect(open2.appendSystemPrompt).toBe('说明二');
      await waitEmittedNth(replay, 2, isResult, '第二次会话的 result');
    });
  });
});

// ---------- 删除对话 ----------

test('删除对话 / 删除一个对话', async () => {
  const script = recording('single');
  await chat([script], async (ctx) => {
    const { be, rpcs, userData, w } = ctx;
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurns(w, 1);
    const sid = await sessionSid(rpcs);
    const info = await sessionInfo(await ctx.other(), sid);
    expect(info?.state).toBe('idle');
    // VM 上这个对话的会话记录（回放不写会话记录，这里按 claude 的布局放一份）
    const vmTranscript = placeTranscript(transcriptEntries('thinking'), { configDir: be.sandbox.claudeConfigDir, cwd: be.sandbox.home, sessionId: info!.claudeSessionId });
    const item = byAttr(w, ids.conversations.item, ATTRS.sid, sid);
    await visible(item);
    const convId = await item.first().getAttribute(ATTRS.conversationId, { timeout: UI_WAIT_MS });
    expect(convId).toBeTruthy();
    // 前提：本机已经写下了这个对话的记录文件
    const record = path.join(userData, 'sessions', `${convId}.json`);
    await expect.poll(() => (existsSync(record) ? 'ok' : `还没有对话记录文件 ${record}`), { timeout: UI_WAIT_MS }).toBe('ok');

    await item.first().hover({ timeout: UI_WAIT_MS });
    await item.first().getByTestId(ids.conversations.delete).click({ timeout: UI_WAIT_MS });
    await w.getByTestId(ids.conversations.deleteConfirm).click({ timeout: UI_WAIT_MS });

    // 列表里没有它
    await expect.poll(async () => byAttr(w, ids.conversations.item, ATTRS.conversationId, convId!).count(), { timeout: UI_WAIT_MS }).toBe(0);
    // 中转端收到这个会话的 session.close
    const close = await waitRpc(rpcs, 'session.close');
    expect(close.sid).toBe(sid);
    // 数据目录里没有它的对话记录文件
    await expect.poll(() => (existsSync(record) ? `对话记录文件还在：${record}` : 'ok'), { timeout: UI_WAIT_MS }).toBe('ok');
    // VM 上它的会话记录文件仍在
    expect(existsSync(vmTranscript)).toBe(true);
    expect(rpcs('session.close').length).toBe(1);
  });
});
