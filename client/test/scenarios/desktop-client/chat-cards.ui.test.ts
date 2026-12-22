// 场景测试（界面层）：desktop-client「审批、提问和计划卡片」「卡片在别处结束时收起」（p1c design.md 决策 5、14，tasks 10.6）。
// 只测界面上才看得到的：三种卡片各自渲染出来、按钮能点、点了之后收起；"已在别处回答""已作废"的标记。
// 回答的写法（拒绝、本次对话总是允许的 addRules 等）和 settled 的翻译在 chat-cards.int.test.ts。
// 「审批、提问和计划卡片」留三个用例：审批、提问、计划是三种不同的卡片，各有自己的按钮。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例换回放、新建对话；
// - claude 用回放：perm-allow、perm-interrupt（Bash 审批）、ask-question（AskUserQuestion）、plan-approve（ExitPlanMode）；
//   回放核对 SDK 交回的审批回答的 behavior 和录制相同，所以每个用例点的按钮和录制里的回答一致；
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
  waitRpc,
} from './chat-helpers.ts';
import type { Json, UiCtx } from './chat-helpers.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';

const chat = sharedChat();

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
