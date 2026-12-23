// 场景测试（桥接集成层）：desktop-client「事件超出保留范围时从会话记录重建」（p1c design.md 决策 5「缺口和重建」、决策 14，tasks 11.1）。
// 提示的显示和重建后显示的消息在 resume-gap.ui.test.ts；这里测桥接：先发 notice gap，这一轮 end 之后紧接着发 rebuild。
//
// 造数据：
// - 中转端的事件缓冲只留 BUFFER 条（startUiBackend 的 eventBufferSize，整个文件共用）；
// - 录制 thinking（有会话记录 fixtures/transcripts/thinking.jsonl，供界面层重建用），在第一条完整的 assistant 消息之前注入延迟
//   （依据见用例里的注释），断开应用到网关的连接（be.appLink），这一轮剩下的事件全部在断开期间吐出、超出保留范围；
//   恢复后 client-core 以 lastSeq 再订阅，中转端回 STREAM_GAP；
// - BUFFER 取"回复文字那条 assistant 之后的事件数 − 1"：保留下来的有 result，没有回复文字（只能靠会话记录补上）。
//   这个形态先从录制里算，事后再用另一个使用端从头订阅核对中转端实际保留的事件；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）。
import { expect, test } from 'vitest';
import { BRIDGE_WAIT_MS, bridgeEnv, caseSid, evType, FAST_QUIET_MS, indexOfEv, textOf } from './chat-bridge.ts';
import { assistantBlocks, expectReplayClean, isResult, lineOf, outs, recording, waitEmitted } from './chat-recording.ts';
import type { Json } from './chat-recording.ts';
import { sessionInfo } from './resume-bridge.ts';

/** 录制里会成为会话事件的 out 行（control_response 不是会话事件）。 */
function eventLines(name: string): Array<{ fileLine: number; obj: Json }> {
  return outs(recording(name)).filter((l) => l.obj.type !== 'control_response');
}

const SHAPE = (() => {
  const lines = eventLines('thinking');
  const iText = lines.findIndex((l) => l.obj.type === 'assistant' && (l.obj.message?.content as Json[]).some((b) => b.type === 'text'));
  return { lines, iText, after: lines.length - 1 - iText };
})();
const BUFFER = SHAPE.after - 1;

const env = bridgeEnv({ backend: { eventBufferSize: BUFFER } });

/** 注入的延迟：远长于"看到延迟之前的行 → 断开"之间的几毫秒。 */
const DISCONNECT_DELAY_MS = 500;

async function waitStatus(from: number, type: string, what: string): Promise<void> {
  await expect.poll(() => (env.statuses.slice(from).some((s) => s.type === type) ? 'ok' : `连接还没有${what}`), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');
}

const isGap = (ev: Json): boolean => ev.type === 'notice' && ev.kind === 'gap';

/** 消息里带回复文字：带文字块的 assistant，或者文字的流式增量（result 里也有回复原文，但它不是显示用的回复）。 */
const carriesReplyText = (m: Json): boolean =>
  (m.type === 'assistant' && Array.isArray(m.message?.content) && (m.message.content as Json[]).some((b) => b.type === 'text')) ||
  (m.type === 'stream_event' && m.event?.delta?.type === 'text_delta');

test('事件超出保留范围时从会话记录重建 / 缺口超出保留范围：先提示有一段输出没收到，这一轮 end 之后紧接着发 rebuild', async () => {
  // 录制形态：回复文字只有一段；它之后的事件里有 result；缓冲留下的 BUFFER 条不含回复文字
  const texts = assistantBlocks(recording('thinking'), 'text');
  expect(texts.length).toBe(1);
  const reply = String(texts[0]!.text);
  expect(SHAPE.iText).toBeGreaterThan(0);
  expect(BUFFER).toBeGreaterThanOrEqual(2);
  expect(SHAPE.lines.slice(-BUFFER).some((l) => isResult(l.obj))).toBe(true);
  expect(SHAPE.lines.slice(-BUFFER).some((l) => carriesReplyText(l.obj))).toBe(false);

  // 故障依据：录制 thinking 里第一条完整的 assistant（思考块）之前是 claude 流式输出思考的时间，这里只把它拉长，内容不变，
  // 好让测试在回复进行中断开连接
  const script = recording('thinking', (s) => [{ kind: 'delay', beforeLine: lineOf(s, (o) => o.type === 'assistant'), ms: DISCONNECT_DELAY_MS }]);
  const delayLine = lineOf(script, (o) => o.type === 'assistant');
  const emittedBeforeDelay = script.lines.filter((l) => l.dir === 'out' && l.fileLine < delayLine).length;
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const run = await c.run();
  const sid = await caseSid(c);
  // 回放停在延迟处：延迟之前的行都吐出了，回复还在进行
  await expect.poll(() => (c.replay.emitted.length >= emittedBeforeDelay ? 'ok' : '回放还没到延迟处'), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');

  const from = env.statuses.length;
  c.be.appLink.blackhole();
  c.be.appLink.dropAll();
  await waitStatus(from, 'disconnected', '断开');
  // 这一轮剩下的事件都在断开期间吐出，超出保留范围
  await waitEmitted(c.replay, isResult, ' result', BRIDGE_WAIT_MS);
  expect(c.evs().filter(evType('end'))).toEqual([]);

  c.be.appLink.restore();
  c.be.appLink.dropAll();
  await waitStatus(from, 'connected', '重新连上');

  await c.waitEv(isGap, ' notice gap');
  await c.waitEv(evType('end'), ' end');
  await c.waitEv(evType('rebuild'), ' rebuild');
  const evs = c.evs();
  const iGap = indexOfEv(evs, isGap);
  const iEnd = indexOfEv(evs, evType('end'));
  const iRebuild = indexOfEv(evs, evType('rebuild'));
  // 先提示，等这一轮结束后再重建；rebuild 紧跟在 end 之后
  expect(iGap).toBeLessThan(iEnd);
  expect(iRebuild).toBe(iEnd + 1);
  expect(evs.filter(evType('end')).length).toBe(1);
  expect(evs.filter(evType('rebuild')).length).toBe(1);
  // rebuild 带这个对话在 VM 上的 Claude 对话 ID（渲染层据此读会话记录）
  const other = await c.other();
  const info = await sessionInfo(other, sid);
  expect(info?.claudeSessionId).toBe(run.claudeSessionId);
  expect(evs[iRebuild]).toEqual({ type: 'rebuild', claudeSessionId: run.claudeSessionId });
  // 前提：回复文字确实丢在缺口里了，不重建就显示不出来
  expect(textOf(evs)).not.toContain(reply);

  // 核对中转端实际保留的事件：从头订阅遇到缺口，保留下来的有 result、没有回复文字
  const kept: Json[] = [];
  let oldest: number | undefined;
  const sub = other.subscribe(sid, 0, { onEvent: (_seq, msg) => kept.push(msg as Json), onGap: (o) => (oldest = o) });
  try {
    await sub.ready;
    await expect.poll(() => (kept.some(isResult) ? 'ok' : '另一个使用端还没收到 result'), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');
  } finally {
    sub.close();
  }
  expect(oldest).toBeGreaterThan(1);
  expect(kept.some(carriesReplyText)).toBe(false);
  expectReplayClean(c.replay);
});
