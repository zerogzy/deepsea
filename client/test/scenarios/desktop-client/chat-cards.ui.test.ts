// 场景测试：desktop-client「审批、提问和计划卡片」「卡片在别处结束时收起」（p1c design.md 决策 5、14，tasks 10.2）。
//
// 造数据：
// - claude 用回放：perm-allow、perm-deny、perm-interrupt（Bash 审批）、ask-question（AskUserQuestion）、plan-approve（ExitPlanMode）；
//   回放核对 SDK 交回的审批回答的 behavior 和录制相同，所以每个用例点的按钮和录制里的回答一致；
// - "请求的 request_id"和请求原文：用第二个使用端（client-core）调 session.pendingRequests 取中转端发布的请求，
//   它只读不答，不影响应用；工具名、命令、问题和选项再和录制里 claude 发出的请求对照；
// - 中转端收到的回答看 be.gateway.rpcs 里的 session.answer；
// - 「另一个使用端回答了」：第二个使用端用 session.answer 回答这个请求；rpcs 不区分是谁发的，
//   所以断言整个用例里只有这一条 session.answer（应用若也回答，会多出一条）。
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import {
  assistantBlocks,
  ATTRS,
  byAttr,
  chatScenario,
  expectAttr,
  expectNotClickable,
  expectText,
  ids,
  newChat,
  norm,
  pendingRequests,
  permissionRequests,
  recording,
  rpcs,
  send,
  sessionSid,
  SETTLE_MS,
  userInputText,
  visible,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';
import type { ChatCtx } from './chat-helpers.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';

type Json = Record<string, any>;

/** 录制里唯一的审批请求。 */
function recordedRequest(script: ReplayScript): Json {
  const reqs = permissionRequests(script);
  expect(reqs.length).toBe(1);
  return reqs[0]!.obj.request as Json;
}

/**
 * 新建对话、发录制里的消息，等卡片出现，取中转端发布的这个请求。
 * 卡片按中转端发布的 request_id 找；请求的工具要和录制里的一致。
 */
async function openCard(ctx: ChatCtx, script: ReplayScript, cardId: string, settings: Parameters<typeof newChat>[1]): Promise<{ sid: string; request: Json; requestId: string }> {
  const { be, w } = ctx;
  const recorded = recordedRequest(script);
  await newChat(w, settings);
  await send(w, userInputText(script));
  const sid = await sessionSid(be);
  const [published] = await pendingRequests(await ctx.other(), sid);
  const request = published!.request as Json;
  expect(request.tool_name).toBe(recorded.tool_name);
  const requestId = String(published!.request_id);
  const card = byAttr(w, cardId, ATTRS.requestId, requestId);
  await visible(card);
  await expectAttr(card, ATTRS.cardState, 'pending');
  return { sid, request, requestId };
}

function card(w: Page, cardId: string, requestId: string) {
  return byAttr(w, cardId, ATTRS.requestId, requestId);
}

/** 等中转端收到这个请求的回答。 */
async function answerOf(ctx: ChatCtx, sid: string, requestId: string): Promise<Json> {
  const p = await waitRpc(ctx.be, 'session.answer', (x) => x.requestId === requestId, `请求 ${requestId} 的 session.answer`);
  expect(p.sid).toBe(sid);
  return p.response as Json;
}

// ---------- 审批、提问和计划卡片 ----------

test('审批、提问和计划卡片 / 允许', async () => {
  const script = recording('perm-allow');
  const reply = norm(String(assistantBlocks(script, 'text').at(-1)!.text));
  await chatScenario([script], async (ctx) => {
    const { w } = ctx;
    const { sid, requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default' });
    const c = card(w, ids.cards.permission, requestId);
    await expectAttr(c, ATTRS.tool, 'Bash');
    await c.getByTestId(ids.cards.allow).click({ timeout: 15_000 });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('allow');
    // 卡片收起
    await expectAttr(c, ATTRS.cardState, 'answered');
    await expectNotClickable(c.getByTestId(ids.cards.allow), '允许按钮');
    await expectNotClickable(c.getByTestId(ids.cards.deny), '拒绝按钮');
    // 这一轮以回复结束
    await expectText(w.getByTestId(ids.messages.assistant).last(), (t) => norm(t) === reply, `回复应为录制里的"${reply}"`);
    await waitTurnEnd(w);
  });
});

test('审批、提问和计划卡片 / 拒绝', async () => {
  const script = recording('perm-deny');
  await chatScenario([script], async (ctx) => {
    const { sid, requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default' });
    const c = card(ctx.w, ids.cards.permission, requestId);
    await expectAttr(c, ATTRS.tool, 'Bash');
    await c.getByTestId(ids.cards.deny).click({ timeout: 15_000 });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('deny');
    expect(typeof response.message).toBe('string');
    expect(String(response.message).trim()).not.toBe('');
  });
});

test('审批、提问和计划卡片 / 本次对话总是允许', async () => {
  const script = recording('perm-allow');
  const command = String(recordedRequest(script).input.command);
  // 前提：命令里带 &&
  expect(command).toContain('&&');
  await chatScenario([script], async (ctx) => {
    const { sid, request, requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default' });
    expect(request.input.command).toBe(command);
    const c = card(ctx.w, ids.cards.permission, requestId);
    await expectAttr(c, ATTRS.tool, 'Bash');
    await c.getByTestId(ids.cards.alwaysAllow).click({ timeout: 15_000 });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('allow');
    expect(response.updatedPermissions).toEqual([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: command }], behavior: 'allow', destination: 'session' }]);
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
  await chatScenario([script], async (ctx) => {
    const { sid, request, requestId } = await openCard(ctx, script, ids.cards.question, { permissionMode: 'default' });
    expect((request.input.questions as Json[]).map((q) => q.question)).toEqual([question]);
    const c = card(ctx.w, ids.cards.question, requestId);
    await expectText(c, (t) => t.includes(question), `提问卡片应显示问题"${question}"`);
    await byAttr(c, ids.cards.questionOption, ATTRS.name, second).click({ timeout: 15_000 });
    await c.getByTestId(ids.cards.questionSubmit).click({ timeout: 15_000 });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('allow');
    expect(response.updatedInput?.answers).toEqual({ [question]: second });
    expect(response.updatedInput?.questions).toEqual(request.input.questions);
  });
});

test('审批、提问和计划卡片 / 批准计划', async () => {
  const script = recording('plan-approve');
  expect(recordedRequest(script).tool_name).toBe('ExitPlanMode');
  await chatScenario([script], async (ctx) => {
    const { sid, requestId } = await openCard(ctx, script, ids.cards.plan, { permissionMode: 'auto', planMode: true });
    const open = await waitRpc(ctx.be, 'session.open');
    expect(open.permissionMode).toBe('plan');
    const c = card(ctx.w, ids.cards.plan, requestId);
    await c.getByTestId(ids.cards.planApprove).click({ timeout: 15_000 });

    const response = await answerOf(ctx, sid, requestId);
    expect(response.behavior).toBe('allow');
    expect(response.updatedPermissions).toEqual([{ type: 'setMode', mode: 'auto', destination: 'session' }]);
  });
});

// ---------- 卡片在别处结束时收起 ----------

test('卡片在别处结束时收起 / 另一个使用端回答了', async () => {
  const script = recording('perm-allow');
  await chatScenario([script], async (ctx) => {
    const { sid, requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default' });
    const c = card(ctx.w, ids.cards.permission, requestId);
    // 另一个使用端回答（和录制里的回答一样是 allow）
    await (await ctx.other()).call('session.answer', { sid, requestId, response: { behavior: 'allow' } });

    await expectAttr(c, ATTRS.cardState, 'answered-elsewhere');
    await expectText(c.getByTestId(ids.cards.status), (t) => t.includes('已在别处回答'), '卡片应标为"已在别处回答"');
    await expectNotClickable(c.getByTestId(ids.cards.allow), '允许按钮');
    await expectNotClickable(c.getByTestId(ids.cards.deny), '拒绝按钮');
    // 本应用没有发出 session.answer：整个用例里只有另一个使用端的那一条
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    expect(rpcs(ctx.be, 'session.answer').length).toBe(1);
  });
});

test('卡片在别处结束时收起 / 请求作废', async () => {
  const script = recording('perm-interrupt');
  await chatScenario([script], async (ctx) => {
    const { requestId } = await openCard(ctx, script, ids.cards.permission, { permissionMode: 'default' });
    const c = card(ctx.w, ids.cards.permission, requestId);
    await ctx.w.getByTestId(ids.composer.stop).first().click({ timeout: 15_000 });

    await expectAttr(c, ATTRS.cardState, 'cancelled');
    await expectText(c.getByTestId(ids.cards.status), (t) => t.includes('已作废'), '卡片应标为"已作废"');
    await expectNotClickable(c.getByTestId(ids.cards.allow), '允许按钮');
    await expectNotClickable(c.getByTestId(ids.cards.deny), '拒绝按钮');
  });
});
