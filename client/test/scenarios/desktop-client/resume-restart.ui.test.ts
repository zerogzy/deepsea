// 场景测试（界面层）：desktop-client「关掉应用对话不停」（p1c design.md 决策 5「启动和接回」「退出不停会话」、决策 14，tasks 11.1）。
// 只测主进程的退出流程和界面上看得到的：真的关掉应用时中转端没收到 interrupt、close；重启后对话还在、显示接回的回复、
// 停止按钮不显示；接回时的审批卡片能点允许。从哪个序号订阅、turn、按 request_id 去重、cleared 在 resume-reattach.int.test.ts。
// 三个用例都要关掉或重启应用，各自启动后端和应用（chatScenario），不用共用的应用。
//
// 造数据：
// - 关掉应用：ctx.closeApp()（app.close()，走 window-all-closed 和退出流程）；重启：ctx.relaunch()，同一个数据目录，
//   保存的登录信息自动连接；
// - 回复进行中：录制 perm-allow（停在审批卡片，会话一定是 running），或录制 bash 在工具结果之前停住（hold 故障，依据见用例），
//   应用关掉之后才放行，用例中途失败时 finally 里也放行；
// - 会话的状态和待回答的请求用第二个使用端（client-core）调 session.list、session.pendingRequests 查（只读）；
// - 重启后的对话按列表项的 data-sid 找，点开它。
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import {
  assistantBlocks,
  ATTRS,
  byAttr,
  chatScenario,
  expectAttr,
  expectShownContaining,
  expectShownTexts,
  findEmitted,
  hidden,
  holdGate,
  ids,
  isResult,
  newChat,
  pendingRequests,
  recording,
  send,
  sessionSid,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitEmitted,
  waitRpc,
} from './chat-helpers.ts';
import type { Json } from './chat-helpers.ts';
import { sessionInfo } from './resume-bridge.ts';

/** 重启后点开这个对话。 */
async function openConversation(w: Page, sid: string): Promise<void> {
  const item = byAttr(w, ids.conversations.item, ATTRS.sid, sid);
  await visible(item);
  await item.first().click({ timeout: UI_WAIT_MS });
}

test('关掉应用对话不停 / 回复中退出应用', async () => {
  const script = recording('perm-allow');
  await chatScenario([script], async (ctx) => {
    const { rpcs, w } = ctx;
    await newChat(w, { permissionMode: 'default', planMode: false });
    await send(w, userInputText(script));
    const sid = await sessionSid(rpcs);
    const other = await ctx.other();
    const [published] = await pendingRequests(other, sid);
    const requestId = String(published!.request_id);
    // 回复进行中：审批卡片显示出来，这一轮还没结束
    await visible(byAttr(w, ids.cards.permission, ATTRS.requestId, requestId));

    await ctx.closeApp();

    expect(rpcs('session.interrupt')).toEqual([]);
    expect(rpcs('session.close')).toEqual([]);
    const info = await sessionInfo(other, sid);
    expect(info?.state).toBe('running');
    expect(info?.pending).toBe(1);
    // 让回放按录制走完（第二个使用端回答 allow，和录制一样）；之后中转端仍然没有收到 interrupt、close
    await other.call('session.answer', { sid, requestId, response: { behavior: 'allow' } });
    await waitEmitted(ctx.replay, isResult, ' result');
    expect(rpcs('session.interrupt')).toEqual([]);
    expect(rpcs('session.close')).toEqual([]);
  });
});

// 耗时可能超出 10 秒预算：启动两次应用（含一次登录）。
test('关掉应用对话不停 / 重新启动后接回', async () => {
  // 故障依据：录制 bash 里 tool_use 到 tool_result 之间是真实 claude 执行命令的时间（约 90 毫秒），回放不按录制的间隔。
  // 这里在工具结果之前停住（hold，只是推迟吐出，内容不变），应用关掉之后才放行：应用在回复进行中（看到工具调用之后）退出，
  // 这一轮在应用关闭期间结束。回放在测试进程的后端里，不随应用关闭
  const gate = holdGate();
  const script = recording('bash', (s) => [{ kind: 'hold', beforeLine: s.lines.find((l) => l.dir === 'out' && l.line.includes('"tool_result"'))!.fileLine, until: gate.until }]);
  const texts = assistantBlocks(script, 'text');
  expect(texts.length).toBe(1);
  const reply = String(texts[0]!.text);
  const text = userInputText(script);
  await chatScenario([script], async (ctx) => {
    const { rpcs, w } = ctx;
    try {
      await newChat(w);
      await send(w, text);
      const sid = await sessionSid(rpcs);
      await visible(w.getByTestId(ids.messages.toolCall));
      expect(findEmitted(ctx.replay, (o) => o.type === 'user' && JSON.stringify(o).includes('"tool_result"'))).toBeUndefined();

      await ctx.closeApp();
      expect(rpcs('session.interrupt')).toEqual([]);
      expect(rpcs('session.close')).toEqual([]);
      expect(findEmitted(ctx.replay, (o) => o.type === 'user' && JSON.stringify(o).includes('"tool_result"')), '前提：应用关掉前工具结果不应吐出（hold 生效）').toBeUndefined();
      // 应用关掉之后才放行：这一轮在应用关闭期间结束
      gate.release();
      await waitEmitted(ctx.replay, isResult, ' result');
      const subsBefore = rpcs('session.subscribe').filter((r) => r.params.sid === sid).length;

      const second = await ctx.relaunch();
      const w2 = second.window;
      await openConversation(w2, sid);
      // 这一轮完整的回复：包括关闭期间输出的工具结果和回复文字，每样只显示一次
      await expectShownTexts(w2, ids.messages.assistant, [reply], '回复');
      await expectShownContaining(w2, ids.messages.user, [text], '用户消息');
      expect(await w2.getByTestId(ids.messages.toolCall).count()).toBe(1);
      expect(await w2.getByTestId(ids.messages.toolResult).count()).toBe(1);
      // 这一轮已经结束：停止按钮不显示
      await hidden(w2.getByTestId(ids.composer.stop));
      // 接回：重启后从本机记下的序号订阅，不是从头
      const subs = rpcs('session.subscribe').filter((r) => r.params.sid === sid);
      expect(subs.length).toBeGreaterThan(subsBefore);
      expect(subs.at(-1)!.params.afterSeq).toBeGreaterThan(0);
      expect(rpcs('session.open').length).toBe(1);
    } finally {
      gate.release();
    }
  });
});

test('关掉应用对话不停 / 接回时有待回答的请求', async () => {
  const script = recording('perm-allow');
  // 录制形态：回复文字只有一段（在审批之后）
  const texts = assistantBlocks(script, 'text');
  expect(texts.length).toBe(1);
  const reply = String(texts[0]!.text);
  await chatScenario([script], async (ctx) => {
    const { rpcs, w } = ctx;
    await newChat(w, { permissionMode: 'default', planMode: false });
    await send(w, userInputText(script));
    const sid = await sessionSid(rpcs);
    const [published] = await pendingRequests(await ctx.other(), sid);
    const requestId = String(published!.request_id);
    await visible(byAttr(w, ids.cards.permission, ATTRS.requestId, requestId));

    const second = await ctx.relaunch();
    const w2 = second.window;
    await openConversation(w2, sid);
    // 同一个请求的审批卡片，只有一张，可以回答
    const card = byAttr(w2, ids.cards.permission, ATTRS.requestId, requestId);
    await visible(card);
    await expectAttr(card, ATTRS.cardState, 'pending');
    expect(await card.count()).toBe(1);
    expect(await w2.getByTestId(ids.cards.permission).count()).toBe(1);
    await card.getByTestId(ids.cards.allow).click({ timeout: UI_WAIT_MS });

    const answer = await waitRpc(rpcs, 'session.answer', (p) => p.requestId === requestId, `请求 ${requestId} 的 session.answer`);
    expect(answer.sid).toBe(sid);
    expect((answer.response as Json).behavior).toBe('allow');
    await expectAttr(card, ATTRS.cardState, 'answered');
    // 这一轮接着跑完，回复显示出来
    await expectShownTexts(w2, ids.messages.assistant, [reply], '回复');
    expect(rpcs('session.answer').length).toBe(1);
    expect(rpcs('session.interrupt')).toEqual([]);
    expect(rpcs('session.close')).toEqual([]);
  });
});
