// 场景测试（桥接集成层）：desktop-client「审批、提问和计划卡片」「卡片在别处结束时收起」（p1c design.md 决策 5、14，tasks 10.6）。
// 卡片渲染、按钮能点、"已在别处回答""已作废"的显示在 chat-cards.ui.test.ts。
//
// 造数据：
// - claude 用回放：perm-allow、perm-deny、perm-interrupt（Bash 审批）、ask-question（AskUserQuestion）、plan-approve（ExitPlanMode）；
//   回放核对 SDK 交回的审批回答的 behavior 和录制相同，所以每个用例给的回答和录制里的一致；
// - "请求的 request_id"：用另一个使用端调 session.pendingRequests 取中转端发布的请求（只读不答）；
//   工具名、命令、问题和选项再和录制里 claude 发出的请求对照；
// - 卡片的回答直接调桥接的 answerPerm、answerAsk、answerPlan，中转端收到的回答看 RPC 记录里的 session.answer；
// - 「另一个使用端回答了」：另一个使用端用 session.answer 回答；RPC 记录不区分是谁发的，所以断言整个用例里只有这一条；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）。
import { expect, test } from 'vitest';
import { BRIDGE_WAIT_MS, bridgeEnv, caseSid, evType, FAST_QUIET_MS, indexOfEv, textOf } from './chat-bridge.ts';
import type { BridgeCase } from './chat-bridge.ts';
import { assistantBlocks, expectReplayClean, recordedRequest, recording, waitRpc } from './chat-recording.ts';
import type { Json } from './chat-recording.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';

const env = bridgeEnv();

/**
 * 开一轮，等桥接发出 cardType（perm | ask | plan）的卡片 ev，取中转端发布的这个请求。
 * 卡片 ev 的 requestId 要等于中转端发布的 request_id；请求的工具要和录制里的一致。
 */
async function openCard(c: BridgeCase, script: ReplayScript, cardType: string): Promise<{ sid: string; request: Json; requestId: string; card: Json }> {
  const recorded = recordedRequest(script);
  const card = (await c.waitEv(evType(cardType), ` ${cardType} 卡片`)).ev as Json;
  const sid = await caseSid(c);
  const { requests } = await (await c.other()).call('session.pendingRequests', { sid });
  expect(requests.length).toBe(1);
  const published = requests[0]!;
  expect(published.request.tool_name).toBe(recorded.tool_name);
  expect(card.requestId).toBe(published.request_id);
  return { sid, request: published.request as unknown as Json, requestId: published.request_id, card };
}

/** 等中转端收到这个请求的回答。 */
async function answerOf(c: BridgeCase, sid: string, requestId: string): Promise<Json> {
  const p = await waitRpc(c.rpcs, 'session.answer', BRIDGE_WAIT_MS, (x) => x.requestId === requestId, `请求 ${requestId} 的 session.answer`);
  expect(p.sid).toBe(sid);
  return p.response as Json;
}

const settledOf =
  (requestId: string) =>
  (ev: Json): boolean =>
    ev.type === 'settled' && ev.requestId === requestId;

// ---------- 审批、提问和计划卡片 ----------

test('审批、提问和计划卡片 / 允许', async () => {
  const script = recording('perm-allow');
  const recorded = recordedRequest(script);
  const reply = String(assistantBlocks(script, 'text').at(-1)!.text);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'manual' });
  const { sid, requestId, card } = await openCard(c, script, 'perm');
  // 卡片带工具名和参数
  expect(card).toMatchObject({ name: 'Bash', input: recorded.input });
  await c.bridge.answerPerm(c.conv, requestId, true, false);

  const response = await answerOf(c, sid, requestId);
  expect(response.behavior).toBe('allow');
  // 卡片收起：本窗口回答的
  const settled = await c.waitEv(settledOf(requestId), ' settled');
  expect(settled.ev).toEqual({ type: 'settled', requestId, outcome: 'answered', byMe: true });
  // 这一轮以回复结束
  await c.waitEv(evType('end'), ' end');
  const evs = c.evs();
  const iSettled = indexOfEv(evs, settledOf(requestId));
  expect(textOf(evs.slice(iSettled))).toContain(reply);
  expect(indexOfEv(evs, evType('result'), iSettled)).toBeGreaterThan(iSettled);
  expect(c.rpcs('session.answer').length).toBe(1);
  expectReplayClean(c.replay);
});

test('审批、提问和计划卡片 / 拒绝', async () => {
  const script = recording('perm-deny');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'manual' });
  const { sid, requestId, card } = await openCard(c, script, 'perm');
  expect(card.name).toBe('Bash');
  await c.bridge.answerPerm(c.conv, requestId, false, false);

  const response = await answerOf(c, sid, requestId);
  expect(response.behavior).toBe('deny');
  expect(typeof response.message).toBe('string');
  expect(String(response.message).trim()).not.toBe('');
  expect((await c.waitEv(settledOf(requestId), ' settled')).ev).toMatchObject({ outcome: 'answered', byMe: true });
  await c.waitEv(evType('end'), ' end');
  expectReplayClean(c.replay);
});

test('审批、提问和计划卡片 / 本次对话总是允许', async () => {
  const script = recording('perm-allow');
  const command = String(recordedRequest(script).input.command);
  // 前提：命令里带 &&
  expect(command).toContain('&&');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'manual' });
  const { sid, request, requestId } = await openCard(c, script, 'perm');
  expect(request.input.command).toBe(command);
  await c.bridge.answerPerm(c.conv, requestId, true, true);

  const response = await answerOf(c, sid, requestId);
  expect(response.behavior).toBe('allow');
  expect(response.updatedPermissions).toEqual([{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: command }], behavior: 'allow', destination: 'session' }]);
  await c.waitEv(evType('end'), ' end');
  expectReplayClean(c.replay);
});

test('审批、提问和计划卡片 / 回答提问', async () => {
  const script = recording('ask-question');
  const recorded = recordedRequest(script);
  expect(recorded.tool_name).toBe('AskUserQuestion');
  const questions = recorded.input.questions as Json[];
  expect(questions.length).toBe(1);
  const question = String(questions[0]!.question);
  const options = questions[0]!.options as Json[];
  expect(options.length).toBeGreaterThanOrEqual(2);
  const second = String(options[1]!.label);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'manual' });
  const { sid, request, requestId, card } = await openCard(c, script, 'ask');
  // 卡片带问题和选项
  expect((card.questions as Json[]).map((q) => q.question)).toEqual([question]);
  expect(((card.questions as Json[])[0]!.options as Json[]).map((o) => o.label)).toEqual(options.map((o) => o.label));
  await c.bridge.answerAsk(c.conv, requestId, { [question]: second }, false);

  const response = await answerOf(c, sid, requestId);
  expect(response.behavior).toBe('allow');
  expect(response.updatedInput?.answers).toEqual({ [question]: second });
  expect(response.updatedInput?.questions).toEqual(request.input.questions);
  expect((await c.waitEv(settledOf(requestId), ' settled')).ev).toMatchObject({ outcome: 'answered', byMe: true });
  expectReplayClean(c.replay);
});

test('审批、提问和计划卡片 / 批准计划', async () => {
  const script = recording('plan-approve');
  const recorded = recordedRequest(script);
  expect(recorded.tool_name).toBe('ExitPlanMode');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  // 权限模式"自动"、打开计划模式
  await c.run({ perm: 'auto', plan: true });
  expect(c.rpcs('session.open')[0]!.params.permissionMode).toBe('plan');
  const { sid, requestId, card } = await openCard(c, script, 'plan');
  // 卡片带计划正文
  expect(card.plan).toBe(recorded.input.plan);
  await c.bridge.answerPlan(c.conv, requestId, true, '');

  const response = await answerOf(c, sid, requestId);
  expect(response.behavior).toBe('allow');
  expect(response.updatedPermissions).toEqual([{ type: 'setMode', mode: 'auto', destination: 'session' }]);
  expect((await c.waitEv(settledOf(requestId), ' settled')).ev).toMatchObject({ outcome: 'answered', byMe: true });
  expectReplayClean(c.replay);
});

// ---------- 卡片在别处结束时收起 ----------

test('卡片在别处结束时收起 / 另一个使用端回答了', async () => {
  const script = recording('perm-allow');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'manual' });
  const { sid, requestId } = await openCard(c, script, 'perm');
  // 另一个使用端回答（和录制里的回答一样是 allow）
  await (await c.other()).call('session.answer', { sid, requestId, response: { behavior: 'allow' } });

  const settled = await c.waitEv(settledOf(requestId), ' settled');
  expect(settled.ev).toEqual({ type: 'settled', requestId, outcome: 'answered', byMe: false });
  // 这一轮照常结束；整个用例里只有另一个使用端的那一条 session.answer
  await c.waitEv(evType('end'), ' end');
  expect(c.rpcs('session.answer').length).toBe(1);
  expectReplayClean(c.replay);
});

test('卡片在别处结束时收起 / 请求作废', async () => {
  const script = recording('perm-interrupt');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'manual' });
  const { requestId } = await openCard(c, script, 'perm');
  await c.bridge.stop(c.conv);

  const settled = await c.waitEv(settledOf(requestId), ' settled');
  expect(settled.ev).toEqual({ type: 'settled', requestId, outcome: 'cancelled', byMe: false });
  await c.waitEv(evType('stopped'), ' stopped');
  // 本应用没有回答这个请求
  expect(c.rpcs('session.answer')).toEqual([]);
  expectReplayClean(c.replay);
});
