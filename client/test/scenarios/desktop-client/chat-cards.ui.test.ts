// 场景测试（界面层）：desktop-client「审批、提问和计划卡片」「卡片在别处结束时收起」（p1c design.md 决策 5、14，tasks 10.6）。
// 只测界面上才看得到的：三种卡片各自渲染出来、按钮能点、点了之后收起；"已在别处回答""已作废"的标记。
// 回答的写法（拒绝、本次对话总是允许的 addRules 等）和 settled 的翻译在 chat-cards.int.test.ts。
// 「审批、提问和计划卡片」留三个用例：审批、提问、计划是三种不同的卡片，各有自己的按钮。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例换回放、新建对话；
// - claude 用回放：perm-allow、perm-interrupt（Bash 审批）、ask-question（AskUserQuestion）、plan-approve（ExitPlanMode）；
//   回放核对 SDK 交回的审批回答的 behavior 和录制相同，所以每个用例点的按钮和录制里的回答一致；
//   计划被打回用 plan-approve 改出来的一份（withPlanRejected，依据见那一节的说明）；
// - 卡片按中转端发布的 request_id 找：用第二个使用端调 session.pendingRequests 取（只读不答，不影响应用）；
// - 「另一个使用端回答了」：第二个使用端用 session.answer 回答；RPC 记录不区分是谁发的，
//   所以等这一轮的回复显示出来后，断言本用例里只有这一条 session.answer（应用若也回答，会多出一条）。
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import {
  assistantBlocks,
  ATTRS,
  byAttr,
  expectAttr,
  expectNotClickable,
  expectText,
  ids,
  isResult,
  newChat,
  norm,
  pendingRequests,
  recordedRequest,
  recording,
  send,
  sessionSid,
  sharedChat,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitEmittedNth,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';
import type { Json, UiCtx } from './chat-helpers.ts';
import { waitSessionState } from './resume-bridge.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import type { PermissionAnswer } from '../../../../packages/protocol/src/index.ts';

// 中转端 resume 前查会话记录（findConversation）用假实现，总是找得到：宿主机上的中转端没有 claude 的会话记录
// （同 resume-conversations.ui.test.ts）。只有「计划在别处批准或打回」会 resume。
const chat = sharedChat({ findConversation: async () => true });

/**
 * 新建对话、发录制里的消息，等卡片出现，取中转端发布的这个请求。
 * 卡片按中转端发布的 request_id 找；请求的工具要和录制里的一致。
 */
async function openCard(ctx: UiCtx, script: ReplayScript, cardId: string, settings: Parameters<typeof newChat>[1]): Promise<{ sid: string; request: Json; requestId: string }> {
  const { rpcs, w } = ctx;
  const recorded = recordedRequest(script);
  await newChat(w, settings);
  await send(w, userInputText(script));
  const sid = await sessionSid(rpcs);
  const [published] = await pendingRequests(await ctx.other(), sid);
  const request = published!.request as Json;
  expect(request.tool_name).toBe(recorded.tool_name);
  const requestId = String(published!.request_id);
  const c = card(w, cardId, requestId);
  await visible(c);
  await expectAttr(c, ATTRS.cardState, 'pending');
  return { sid, request, requestId };
}

function card(w: Page, cardId: string, requestId: string) {
  return byAttr(w, cardId, ATTRS.requestId, requestId);
}

/** 等中转端收到这个请求的回答。 */
async function answerOf(ctx: UiCtx, sid: string, requestId: string): Promise<Json> {
  const p = await waitRpc(ctx.rpcs, 'session.answer', (x) => x.requestId === requestId, `请求 ${requestId} 的 session.answer`);
  expect(p.sid).toBe(sid);
  return p.response as Json;
}

// ---------- 审批、提问和计划卡片 ----------

test('审批、提问和计划卡片 / 允许', async () => {
  const script = recording('perm-allow');
  const command = String(recordedRequest(script).input.command);
  const reply = norm(String(assistantBlocks(script, 'text').at(-1)!.text));
  await chat([script], async (ctx) => {
    const { w } = ctx;
    const { sid, requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default', planMode: false });
    const c = card(w, ids.cards.permission, requestId);
    // 卡片显示工具名和参数
    await expectAttr(c, ATTRS.tool, 'Bash');
    await expectText(c, (t) => t.includes(command), `审批卡片应显示命令 ${command}`);
    await c.getByTestId(ids.cards.allow).click({ timeout: UI_WAIT_MS });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('allow');
    // 卡片收起
    await expectAttr(c, ATTRS.cardState, 'answered');
    await expectNotClickable(c.getByTestId(ids.cards.allow), '允许按钮');
    await expectNotClickable(c.getByTestId(ids.cards.deny), '拒绝按钮');
    await expectNotClickable(c.getByTestId(ids.cards.alwaysAllow), '总是允许按钮');
    // 这一轮以回复结束
    await expectText(w.getByTestId(ids.messages.assistant).last(), (t) => norm(t) === reply, `回复应为录制里的"${reply}"`);
  });
});

test('审批、提问和计划卡片 / 回答提问', async () => {
  const script = recording('ask-question');
  const recorded = recordedRequest(script);
  expect(recorded.tool_name).toBe('AskUserQuestion');
  const questions = recorded.input.questions as Json[];
  expect(questions.length).toBe(1);
  const question = String(questions[0]!.question);
  const second = String((questions[0]!.options as Json[])[1]!.label);
  await chat([script], async (ctx) => {
    const { sid, request, requestId } = await openCard(ctx, script, ids.cards.question, { permissionMode: 'default', planMode: false });
    expect((request.input.questions as Json[]).map((q) => q.question)).toEqual([question]);
    const c = card(ctx.w, ids.cards.question, requestId);
    await expectText(c, (t) => t.includes(question), `提问卡片应显示问题"${question}"`);
    await byAttr(c, ids.cards.questionOption, ATTRS.name, second).click({ timeout: UI_WAIT_MS });
    await c.getByTestId(ids.cards.questionSubmit).click({ timeout: UI_WAIT_MS });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('allow');
    expect(response.updatedInput?.answers).toEqual({ [question]: second });
    await expectAttr(c, ATTRS.cardState, 'answered');
  });
});

test('审批、提问和计划卡片 / 批准计划', async () => {
  const script = recording('plan-approve');
  const recorded = recordedRequest(script);
  expect(recorded.tool_name).toBe('ExitPlanMode');
  // 计划正文里第一段只含字母、数字、空格和 , . 的连续文字：Markdown 渲染之后还能原样找到
  const planLine = (String(recorded.input.plan).match(/[A-Za-z0-9 ,.]{20,}/g) ?? [])[0]!;
  expect(planLine).toBeDefined();
  await chat([script], async (ctx) => {
    // 权限模式选"自动"、打开计划模式
    const { sid, requestId } = await openCard(ctx, script, ids.cards.plan, { permissionMode: 'auto', planMode: true });
    const open = await waitRpc(ctx.rpcs, 'session.open');
    expect(open.permissionMode).toBe('plan');
    const c = card(ctx.w, ids.cards.plan, requestId);
    await expectText(c.getByTestId(ids.cards.planBody), (t) => norm(t).includes(norm(planLine)), `计划卡片应显示计划正文"${planLine}"`);
    await c.getByTestId(ids.cards.planApprove).click({ timeout: UI_WAIT_MS });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('allow');
    expect(response.updatedPermissions).toEqual([{ type: 'setMode', mode: 'auto', destination: 'session' }]);
    await expectAttr(c, ATTRS.cardState, 'answered');
  });
});

// ---------- 卡片在别处结束时收起 ----------

test('卡片在别处结束时收起 / 另一个使用端回答了', async () => {
  const script = recording('perm-allow');
  const reply = norm(String(assistantBlocks(script, 'text').at(-1)!.text));
  await chat([script], async (ctx) => {
    const { sid, requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default', planMode: false });
    const c = card(ctx.w, ids.cards.permission, requestId);
    // 另一个使用端回答（和录制里的回答一样是 allow）
    await (await ctx.other()).call('session.answer', { sid, requestId, response: { behavior: 'allow' } });

    await expectAttr(c, ATTRS.cardState, 'answered-elsewhere');
    await expectText(c.getByTestId(ids.cards.status), (t) => t.includes('已在别处回答'), '卡片应标为"已在别处回答"');
    await expectNotClickable(c.getByTestId(ids.cards.allow), '允许按钮');
    await expectNotClickable(c.getByTestId(ids.cards.deny), '拒绝按钮');
    // 这一轮接着回复；本应用没有发出 session.answer：本用例里只有另一个使用端的那一条
    await expectText(ctx.w.getByTestId(ids.messages.assistant).last(), (t) => norm(t) === reply, `回复应为录制里的"${reply}"`);
    expect(ctx.rpcs('session.answer').length).toBe(1);
  });
});

test('卡片在别处结束时收起 / 请求作废', async () => {
  const script = recording('perm-interrupt');
  await chat([script], async (ctx) => {
    const { requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default', planMode: false });
    const c = card(ctx.w, ids.cards.permission, requestId);
    await ctx.w.getByTestId(ids.composer.stop).first().click({ timeout: UI_WAIT_MS });

    await expectAttr(c, ATTRS.cardState, 'cancelled');
    await expectText(c.getByTestId(ids.cards.status), (t) => t.includes('已作废'), '卡片应标为"已作废"');
    await expectNotClickable(c.getByTestId(ids.cards.allow), '允许按钮');
    await expectNotClickable(c.getByTestId(ids.cards.deny), '拒绝按钮');
  });
});

// ---------- 计划在别处批准或打回（审查第 1 轮 R11） ----------
//
// 第二个使用端回答计划卡片，本窗口只看到 settled（已在别处回答）和随后 ExitPlanMode 的工具结果：
// 批准时结果不是报错，本窗口退出计划模式；打回时结果是报错，仍留在计划模式。
// 「下一次开会话」：第二个使用端关掉会话，本窗口在同一对话里再发一条，应用带 resume 开新会话，看 session.open 的 permissionMode。
// 录制里没有打回计划的那一份：withPlanRejected 在 plan-approve 上改两行，依据录制 perm-deny（拒绝的回答是
// {behavior: 'deny', message: 'denied by user'}，claude 随后吐出 is_error 为 true、正文 "denied by user" 的工具结果）。
// 后面的行照旧（claude 接着建文件、回复），只影响这一轮显示的内容，不影响计划模式。

/** plan-approve 改成计划被打回：SDK 写入的回答改成 deny，ExitPlanMode 的工具结果改成报错。 */
function withPlanRejected(script: ReplayScript): ReplayScript {
  const recorded = recLinesOf(script);
  const request = recorded.find((l) => l.dir === 'out' && l.obj?.type === 'control_request' && l.obj.request?.tool_name === 'ExitPlanMode');
  expect(request, 'plan-approve 里 ExitPlanMode 的审批请求').toBeDefined();
  const requestId = String(request!.obj!.request_id);
  const toolUseId = String(request!.obj!.request.tool_use_id);
  let answers = 0;
  let results = 0;
  const lines = script.lines.map((l, i) => {
    const obj = recorded[i]!.obj;
    if (l.dir === 'in' && obj?.type === 'control_response' && obj.response?.request_id === requestId) {
      answers++;
      expect(obj.response.response.behavior).toBe('allow');
      return { ...l, line: JSON.stringify({ ...obj, response: { ...obj.response, response: { behavior: 'deny', message: 'denied by user' } } }) };
    }
    const content = obj?.type === 'user' && Array.isArray(obj.message?.content) ? (obj.message.content as Json[]) : [];
    if (obj !== undefined && l.dir === 'out' && content.some((b) => b.type === 'tool_result' && b.tool_use_id === toolUseId)) {
      results++;
      const blocks = content.map((b) => (b.tool_use_id === toolUseId ? { ...b, content: 'denied by user', is_error: true } : b));
      return { ...l, line: JSON.stringify({ ...obj, message: { ...obj.message, content: blocks }, tool_use_result: 'Error: denied by user' }) };
    }
    return l;
  });
  expect(answers, 'ExitPlanMode 审批的回答').toBe(1);
  expect(results, 'ExitPlanMode 的工具结果').toBe(1);
  return { ...script, name: `${script.name}-deepsea-test-rejected`, lines };
}

function recLinesOf(script: ReplayScript): Array<{ dir: string; obj: Json | undefined }> {
  return script.lines.map((l) => {
    try {
      return { dir: l.dir, obj: JSON.parse(l.line) as Json };
    } catch {
      return { dir: l.dir, obj: undefined };
    }
  });
}

/**
 * 打开计划模式发出计划、第二个使用端回答（response），等这一轮结束后看权限模式按钮；
 * 再由第二个使用端关掉会话，本窗口在同一对话里再发一条，返回带 resume 的那次 session.open。
 */
async function answerPlanElsewhere(ctx: UiCtx, script: ReplayScript, next: ReplayScript, response: PermissionAnswer, mode: string, lit: boolean): Promise<Json> {
  const { replay, rpcs, w } = ctx;
  const { sid, requestId } = await openCard(ctx, script, ids.cards.plan, { permissionMode: 'auto', planMode: true });
  expect((await waitRpc(rpcs, 'session.open')).permissionMode).toBe('plan');
  const modeButton = w.getByTestId(ids.controls.permissionMode);
  await expectText(modeButton, (t) => norm(t) === '计划', '回答之前权限模式按钮应显示"计划"');
  const other = await ctx.other();
  await other.call('session.answer', { sid, requestId, response });
  const c = card(w, ids.cards.plan, requestId);
  await expectAttr(c, ATTRS.cardState, 'answered-elsewhere');
  await waitTurnEnd(w);
  // 本窗口没有回答：只有第二个使用端那一条 session.answer
  expect(rpcs('session.answer').length).toBe(1);
  await expectText(modeButton, (t) => norm(t) === mode, `权限模式按钮应显示"${mode}"`);
  expect(await modeButton.first().evaluate((e) => e.classList.contains('on')), `权限模式按钮${lit ? '应' : '不应'}亮着`).toBe(lit);

  await other.call('session.close', { sid });
  await waitSessionState(other, sid, 'gone', UI_WAIT_MS);
  await send(w, userInputText(next));
  const reopened = await waitRpc(rpcs, 'session.open', (p) => p.resume !== undefined, '带 resume 的 session.open');
  await waitEmittedNth(replay, 2, isResult, '第二次会话的 result');
  return reopened;
}

test('计划在别处批准或打回 / 别处批准后本窗口退出计划模式', async () => {
  const script = recording('plan-approve');
  const next = recording('single');
  await chat([script, next], async (ctx) => {
    const reopened = await answerPlanElsewhere(ctx, script, next, { behavior: 'allow' }, '自动', false);
    expect(reopened.permissionMode).toBe('auto');
  });
});

test('计划在别处批准或打回 / 别处打回后仍在计划模式', async () => {
  const script = withPlanRejected(recording('plan-approve'));
  const next = recording('single');
  await chat([script, next], async (ctx) => {
    const reopened = await answerPlanElsewhere(ctx, script, next, { behavior: 'deny', message: 'denied by user' }, '计划', true);
    expect(reopened.permissionMode).toBe('plan');
  });
});
