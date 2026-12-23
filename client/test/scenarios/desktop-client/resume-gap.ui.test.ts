// 场景测试（界面层）：desktop-client「事件超出保留范围时从会话记录重建」（p1c design.md 决策 5「缺口和重建」、决策 14，tasks 11.1）。
// 只测界面上看得到的："有一段输出没收到"的提示，以及这一轮结束后显示的消息和 VM 上的会话记录一致（经 history.loadSession 读）。
// notice gap、end 之后紧接着 rebuild 的顺序在 resume-gap.int.test.ts。
// 要小的事件缓冲和断线，自己启动后端和应用（chatScenario）。
//
// 造数据：
// - 录制 midturn（有会话记录 fixtures/transcripts/midturn.jsonl）：claude 用 Bash 在前台等，等的时候追加第二条消息；
//   在工具结果那一行之前停住（hold 故障，依据见用例），断开应用到网关的连接（be.appLink）之后才放行，
//   工具结果、回复都在断开期间吐出；用例中途失败时 finally 里也放行；
// - 中转端的事件缓冲只留 BUFFER 条（eventBufferSize）：工具结果和回复文字那条 assistant 都在保留范围之外，result 在保留范围之内
//   （用例开头从录制里核对这个形态）。所以不重建时：工具结果显示不出来；
// - 会话记录里只有第一条用户消息（追加的那条 claude 没有记成单独的 user 条目），有工具调用和结果、回复文字。
//   重建后显示的用户消息、工具结果、回复都要和会话记录一致；
// - VM 上的会话记录按 claude 的布局放进沙箱的 CLAUDE_CONFIG_DIR，文件名换成这个会话的 Claude 对话 ID
//   （中转端分配的，用第二个使用端查 session.list 得到）；
// - 读会话记录要 python：先断言沙箱里的 python3 跑得起来、~ 落在沙箱里（assertSandboxPython），否则用例无效。
import path from 'node:path';
import { expect, test } from 'vitest';
import { assertSandboxPython } from '../../ui-kit/index.ts';
import {
  chatScenario,
  CONNECTION_STATE_TEXT,
  expectConnectionState,
  expectShownContaining,
  expectShownTexts,
  expectText,
  hidden,
  holdGate,
  ids,
  isResult,
  lineOf,
  newChat,
  norm,
  outs,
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
import { placeTranscript, transcriptAssistantTexts, transcriptEntries, transcriptUserTexts } from './resume-transcripts.ts';

/** 中转端保留的事件数。 */
const BUFFER = 4;

const isToolResult = (o: Json): boolean => o.type === 'user' && Array.isArray(o.message?.content) && (o.message.content as Json[]).some((b) => b.type === 'tool_result');
const isReplyText = (o: Json): boolean => o.type === 'assistant' && Array.isArray(o.message?.content) && (o.message.content as Json[]).some((b) => b.type === 'text');

// 耗时可能超出 10 秒预算：启动应用、登录，应用按退避重连，再等这一轮按 3 秒安静期结束后重建。
test('事件超出保留范围时从会话记录重建 / 缺口超出保留范围', async () => {
  // 故障依据：录制 midturn 里 tool_use 到 tool_result 之间是真实 claude 前台等 8 秒的时间，回放不按录制的间隔。
  // 这里在工具结果之前停住（hold，只是推迟吐出，内容不变），测试断开连接之后才放行，顺序不靠时间：
  // 工具结果、回复都在断开期间吐出
  const base = recording('midturn');
  const toolResultLine = lineOf(base, isToolResult);
  const gate = holdGate();
  const script = recording('midturn', () => [{ kind: 'hold', beforeLine: toolResultLine, until: gate.until }]);
  const emittedBeforeDelay = script.lines.filter((l) => l.dir === 'out' && l.fileLine < toolResultLine).length;
  // 录制形态：保留下来的最后 BUFFER 条事件里有 result，没有工具结果和回复文字
  const events = outs(base).filter((l) => l.obj.type !== 'control_response');
  const kept = events.slice(-BUFFER).map((l) => l.obj);
  expect(kept.some(isResult)).toBe(true);
  expect(kept.some(isToolResult)).toBe(false);
  expect(kept.some(isReplyText)).toBe(false);
  // 会话记录：一条用户消息、一个工具调用、一段回复；回复和录制里的一致
  const entries = transcriptEntries('midturn');
  const users = transcriptUserTexts(entries);
  const replies = transcriptAssistantTexts(entries);
  expect(users).toEqual([userInputText(base, 0)]);
  const toolResults = entries.filter(isToolResult).flatMap((e) => (e.message.content as Json[]).filter((b) => b.type === 'tool_result'));
  expect(toolResults.length).toBe(1);
  const toolOutput = typeof toolResults[0]!.content === 'string' ? toolResults[0]!.content : (toolResults[0]!.content as Json[]).map((b) => String(b.text ?? '')).join('\n');
  expect(norm(toolOutput)).not.toBe('');
  expect(replies.length).toBe(1);

  await chatScenario(
    [script],
    async (ctx) => {
      const { be, rpcs, w } = ctx;
      try {
        assertSandboxPython(be.sandbox);
        await newChat(w);
        await send(w, userInputText(base, 0));
        const sid = await sessionSid(rpcs);
        const open = await waitRpc(rpcs, 'session.open');
        const info = await sessionInfo(await ctx.other(), sid);
        expect(info).toBeDefined();
        // VM 上 claude 写下的会话记录
        placeTranscript(entries, { configDir: be.sandbox.claudeConfigDir, cwd: typeof open.cwd === 'string' ? open.cwd : path.resolve(be.sandbox.home), sessionId: info!.claudeSessionId });
        // 回复进行中：前台的 Bash 已经显示（回放停在录制里第二条用户消息之前），追加第二条
        await visible(w.getByTestId(ids.messages.toolCall));
        await send(w, userInputText(base, 1));

        // 回放停在 hold 处：工具结果还没吐出
        await expect.poll(() => (ctx.replay.emitted.length >= emittedBeforeDelay ? 'ok' : '回放还没到停住的地方'), { timeout: UI_WAIT_MS }).toBe('ok');
        be.appLink.blackhole();
        be.appLink.dropAll();
        await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);
        expect(ctx.replay.emitted.some((e) => isToolResult(e.obj)), '前提：断开前工具结果不应吐出（hold 生效）').toBe(false);
        // 断开之后才放行：这一轮剩下的事件都在断开期间吐出，超出保留范围
        gate.release();
        await waitEmitted(ctx.replay, isResult, ' result');
        be.appLink.restore();
        be.appLink.dropAll();
        await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);

        // 先提示有一段输出没收到
        await visible(w.getByTestId(ids.messages.gapNotice));
        await expectText(w.getByTestId(ids.messages.gapNotice), (t) => t.includes('有一段输出没收到'), '提示应为"有一段输出没收到"');
        // 这一轮结束后，显示的消息和会话记录一致：工具结果（丢在缺口里，只在会话记录里有）、回复、用户消息
        await expectText(w.getByTestId(ids.messages.toolResult), (t) => norm(t).includes(norm(toolOutput)), `工具结果应显示会话记录里的"${toolOutput}"`);
        expect(await w.getByTestId(ids.messages.toolResult).count()).toBe(1);
        expect(await w.getByTestId(ids.messages.toolCall).count()).toBe(1);
        await expectShownTexts(w, ids.messages.assistant, replies, '重建后的回复');
        await expectShownContaining(w, ids.messages.user, users, '重建后的用户消息');
        await hidden(w.getByTestId(ids.composer.stop));
      } finally {
        gate.release();
      }
    },
    {},
    { eventBufferSize: BUFFER },
  );
});
