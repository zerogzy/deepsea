// 场景测试（桥接集成层）：desktop-client「关掉应用对话不停」（p1c design.md 决策 5「启动和接回」「退出不停会话」、决策 14，tasks 11.1）。
// 主进程退出时不停会话、重启后接回、接回时的卡片都在界面层另有一个用例（resume-restart.ui.test.ts），这里测桥接的逻辑：
// 退出时不发 RPC、从哪个序号订阅、什么时候发 turn、按 request_id 去重、cleared。
//
// 造数据：
// - "退出应用"：旧桥接调 dispose()；"重新启动"：restartBridge 新建一个连接和桥接，调 resume()，lastSeq 取旧桥接发给这个对话的最后序号；
// - 回复进行中：录制 bash，在工具结果那一行之前注入延迟（依据见 bashDelayed），工具调用已经收到、工具结果还没吐出；
// - 有待回答的请求：录制 perm-allow（Bash 审批），回答和录制一样是 allow；
// - 会话的状态（running、idle、pending）用另一个使用端调 session.list 查；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）。
import { expect, test } from 'vitest';
import { BRIDGE_WAIT_MS, bridgeEnv, caseSid, evType, FAST_QUIET_MS, indexOfEv, textOf } from './chat-bridge.ts';
import type { BridgeCase } from './chat-bridge.ts';
import { assistantBlocks, expectReplayClean, findEmitted, isResult, permissionRequests, recording, waitEmitted, waitRpc } from './chat-recording.ts';
import type { Json } from './chat-recording.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import { lastSeqOf, restartBridge, resumeApi, sessionInfo, waitSessionState } from './resume-bridge.ts';
import type { RestartedBridge } from './resume-bridge.ts';

const env = bridgeEnv();

/**
 * 录制 bash，工具结果之前注入 ms 毫秒延迟。
 * 故障依据：录制里 tool_use 到 tool_result 之间是真实 claude 执行命令的时间（约 90 毫秒），这里只把它拉长，内容不变，
 * 好让"退出应用"发生在回复进行中。
 */
function bashDelayed(ms: number): ReplayScript {
  return recording('bash', (s) => [{ kind: 'delay', beforeLine: s.lines.find((l) => l.dir === 'out' && l.line.includes('"tool_result"'))!.fileLine, ms }]);
}

function bashShape(script: ReplayScript): { toolUseId: string; reply: string } {
  const [toolUse] = assistantBlocks(script, 'tool_use');
  expect(toolUse).toBeDefined();
  const reply = assistantBlocks(script, 'text')
    .map((b) => String(b.text))
    .join('');
  expect(reply).not.toBe('');
  return { toolUseId: String(toolUse!.id), reply };
}

const isGapFree = (outs: Array<{ seq?: number }>, lastSeq: number): boolean => outs.every((o) => o.seq === undefined || o.seq > lastSeq);

// ---------- 回复中退出应用 ----------

test('关掉应用对话不停 / 回复中退出应用', async () => {
  const script = recording('perm-allow');
  expect(permissionRequests(script).length).toBe(1);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'manual' });
  // 回复进行中：审批卡片出来了，这一轮还没结束
  await c.waitEv(evType('perm'), ' perm 卡片');
  const sid = await caseSid(c);
  const other = await c.other();
  const before = c.out.length;

  resumeApi(c.bridge).dispose();

  expect(c.rpcs('session.interrupt')).toEqual([]);
  expect(c.rpcs('session.close')).toEqual([]);
  const info = await sessionInfo(other, sid);
  expect(info?.state).toBe('running');
  expect(info?.pending).toBe(1);

  // 退出之后这一轮照常跑完（另一个使用端回答），退出的桥接不再发出任何东西，也没有补发 interrupt、close
  const { requests } = await other.call('session.pendingRequests', { sid });
  expect(requests.length).toBe(1);
  const seen: Json[] = [];
  const sub = other.subscribe(sid, 0, { onEvent: (_seq, msg) => seen.push(msg as Json) });
  try {
    await sub.ready;
    await other.call('session.answer', { sid, requestId: requests[0]!.request_id, response: { behavior: 'allow' } });
    await expect.poll(() => (seen.some(isResult) ? 'ok' : '另一个使用端还没收到 result'), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');
  } finally {
    sub.close();
  }
  expect(c.out.length).toBe(before);
  expect(c.rpcs('session.interrupt')).toEqual([]);
  expect(c.rpcs('session.close')).toEqual([]);
  expectReplayClean(c.replay);
});

// ---------- 重新启动后接回 ----------

test('关掉应用对话不停 / 重新启动后接回：这一轮在关闭期间结束，从 lastSeq 接着订阅，补上的输出没有重复', async () => {
  const script = bashDelayed(500);
  const { toolUseId, reply } = bashShape(script);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv((ev) => ev.type === 'tool' && ev.id === toolUseId, ' tool');
  expect(findEmitted(c.replay, isResult)).toBeUndefined();
  const sid = await caseSid(c);
  const lastSeq = lastSeqOf(c);
  expect(lastSeq).toBeGreaterThan(0);

  resumeApi(c.bridge).dispose();
  const before = c.out.length;
  // 这一轮在应用关闭期间结束
  await waitEmitted(c.replay, isResult, ' result', BRIDGE_WAIT_MS);
  const other = await c.other();
  await waitSessionState(other, sid, 'idle');
  expect(c.out.length).toBe(before);

  const b = await restartBridge(env, FAST_QUIET_MS);
  const subsBefore = c.rpcs('session.subscribe').length;
  const r = await b.api.resume([{ sessionId: c.conv, sid, lastSeq, perm: 'manual' }]);
  expect(r.cleared).toEqual([]);
  // 从本机记下的序号订阅
  const subs = c.rpcs('session.subscribe').slice(subsBefore);
  expect(subs.map((s) => s.params)).toEqual([{ sid, afterSeq: lastSeq }]);

  // 补上关闭期间的输出：工具结果、回复文字、result，各一次，都在 lastSeq 之后
  await b.waitEv(c.conv, evType('result'), ' result');
  expect(isGapFree(b.out.filter((o) => o.sessionId === c.conv), lastSeq)).toBe(true);
  const all = [...c.evs(), ...b.evs(c.conv)];
  expect(all.filter(evType('tool')).length).toBe(1);
  expect(all.filter(evType('tool_result')).length).toBe(1);
  expect(all.filter(evType('result')).length).toBe(1);
  expect(textOf(all)).toBe(reply);
  // 会话已经空闲：不发 turn（界面不显示停止按钮）
  expect(b.evs(c.conv).filter(evType('turn'))).toEqual([]);
  expect(b.bridge.alive()).not.toContain(c.conv);
  expect(c.rpcs('session.interrupt')).toEqual([]);
  expectReplayClean(c.replay);
});

test('关掉应用对话不停 / 重新启动后接回：这一轮还在进行，先发 turn，接着实时显示到 end', async () => {
  // 延迟要盖住"退出 → 新连接 → session.list"（本机几十毫秒），接回时会话一定还在 running
  const script = bashDelayed(1_000);
  const { toolUseId, reply } = bashShape(script);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv((ev) => ev.type === 'tool' && ev.id === toolUseId, ' tool');
  const sid = await caseSid(c);
  const lastSeq = lastSeqOf(c);
  const b = await restartBridge(env, FAST_QUIET_MS);

  resumeApi(c.bridge).dispose();
  expect(findEmitted(c.replay, isResult)).toBeUndefined();
  const r = await b.api.resume([{ sessionId: c.conv, sid, lastSeq, perm: 'manual' }]);
  expect(r.cleared).toEqual([]);

  await b.waitEv(c.conv, evType('turn'), ' turn');
  expect(b.bridge.alive()).toContain(c.conv);
  await b.waitEv(c.conv, evType('end'), ' end');
  const evs = b.evs(c.conv);
  // turn 在这个对话所有来自会话事件的输出之前
  const mine = b.out.filter((o) => o.sessionId === c.conv);
  const iTurn = mine.findIndex((o) => (o.ev as Json).type === 'turn');
  const iFirstEvent = mine.findIndex((o) => o.seq !== undefined);
  expect(mine[iTurn]!.ev).toEqual({ type: 'turn' });
  expect(iFirstEvent).toBeGreaterThan(iTurn);
  expect(evs.filter(evType('turn')).length).toBe(1);
  expect(evs.filter(evType('tool_result')).length).toBe(1);
  expect(evs.filter(evType('result')).length).toBe(1);
  expect(evs.filter(evType('end')).length).toBe(1);
  expect(indexOfEv(evs, evType('end'))).toBeGreaterThan(indexOfEv(evs, evType('result')));
  expect(isGapFree(b.out.filter((o) => o.sessionId === c.conv), lastSeq)).toBe(true);
  const all = [...c.evs(), ...evs];
  expect(all.filter(evType('tool')).length).toBe(1);
  expect(textOf(all)).toBe(reply);
  expect(b.bridge.alive()).not.toContain(c.conv);
  expectReplayClean(c.replay);
});

test('关掉应用对话不停 / 重新启动后接回：中转端没有或已结束的会话放进 cleared，不订阅', async () => {
  const c = env.begin([recording('single')], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');
  const sid = await caseSid(c);
  const lastSeq = lastSeqOf(c);
  resumeApi(c.bridge).dispose();
  // 会话在应用关闭期间结束（claude 退出）
  for (const s of c.replay.seq.spawns) s.proc.kill();
  const other = await c.other();
  await waitSessionState(other, sid, 'gone');

  const gone = 'deepsea-test-no-such-sid';
  const b = await restartBridge(env, FAST_QUIET_MS);
  const subsBefore = c.rpcs('session.subscribe').length;
  const listBefore = c.rpcs('session.list').length;
  const r = await b.api.resume([
    { sessionId: c.conv, sid, lastSeq, perm: 'manual' },
    { sessionId: `${c.conv}-gone`, sid: gone, lastSeq: 7, perm: 'auto' },
  ]);
  expect([...r.cleared].sort()).toEqual([sid, gone].sort());
  // 调一次 session.list，不订阅、不查待回答的请求
  expect(c.rpcs('session.list').length).toBe(listBefore + 1);
  expect(c.rpcs('session.subscribe').length).toBe(subsBefore);
  expect(c.rpcs('session.pendingRequests')).toEqual([]);
  expect(b.out).toEqual([]);
});

// ---------- 接回时有待回答的请求 ----------

/** 开一轮到审批卡片出现，返回卡片 ev 和中转端发布的 request_id。 */
async function upToCard(c: BridgeCase): Promise<{ sid: string; card: Json; requestId: string }> {
  await c.run({ perm: 'manual' });
  const card = (await c.waitEv(evType('perm'), ' perm 卡片')).ev as Json;
  const sid = await caseSid(c);
  const { requests } = await (await c.other()).call('session.pendingRequests', { sid });
  expect(requests.length).toBe(1);
  const requestId = requests[0]!.request_id;
  expect(card.requestId).toBe(requestId);
  expect((await sessionInfo(await c.other(), sid))?.pending).toBe(1);
  return { sid, card, requestId };
}

/** 接回的桥接回答这个请求：中转端收到 session.answer，这一轮结束。 */
async function answerAfterResume(c: BridgeCase, b: RestartedBridge, sid: string, requestId: string): Promise<void> {
  await b.bridge.answerPerm(c.conv, requestId, true, false);
  const p = await waitRpc(c.rpcs, 'session.answer', BRIDGE_WAIT_MS, (x) => x.requestId === requestId, `请求 ${requestId} 的 session.answer`);
  expect(p.sid).toBe(sid);
  expect((p.response as Json).behavior).toBe('allow');
  await b.waitEv(c.conv, evType('end'), ' end');
  expect(c.rpcs('session.answer').length).toBe(1);
}

test('关掉应用对话不停 / 接回时有待回答的请求：补发里没有这个请求时，由 session.pendingRequests 发出卡片', async () => {
  const script = recording('perm-allow');
  expect(permissionRequests(script).length).toBe(1);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const { sid, card, requestId } = await upToCard(c);
  // 旧桥接已经收到了这个请求：从它之后订阅，补发里没有 control_request
  const lastSeq = lastSeqOf(c);
  resumeApi(c.bridge).dispose();

  const b = await restartBridge(env, FAST_QUIET_MS);
  const pendingBefore = c.rpcs('session.pendingRequests').length;
  const r = await b.api.resume([{ sessionId: c.conv, sid, lastSeq, perm: 'manual' }]);
  expect(r.cleared).toEqual([]);
  expect(c.rpcs('session.pendingRequests').slice(pendingBefore).map((x) => x.params)).toEqual([{ sid }]);

  await b.waitEv(c.conv, evType('turn'), ' turn');
  const again = (await b.waitEv(c.conv, (ev) => ev.type === 'perm' && ev.requestId === requestId, ' perm 卡片')).ev;
  // 和事件流里翻出来的卡片一样
  expect(again).toEqual(card);
  expect(indexOfEv(b.evs(c.conv), evType('turn'))).toBeLessThan(indexOfEv(b.evs(c.conv), evType('perm')));
  await answerAfterResume(c, b, sid, requestId);
  expect(b.evs(c.conv).filter(evType('perm')).length).toBe(1);
  expectReplayClean(c.replay);
});

test('关掉应用对话不停 / 接回时有待回答的请求：补发和 session.pendingRequests 都有同一个请求时，按 request_id 只发一次卡片', async () => {
  const script = recording('perm-allow');
  expect(permissionRequests(script).length).toBe(1);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const { sid, card, requestId } = await upToCard(c);
  resumeApi(c.bridge).dispose();

  const b = await restartBridge(env, FAST_QUIET_MS);
  const pendingBefore = c.rpcs('session.pendingRequests').length;
  // 从头订阅：补发里也有这个 control_request
  const r = await b.api.resume([{ sessionId: c.conv, sid, lastSeq: 0, perm: 'manual' }]);
  expect(r.cleared).toEqual([]);
  expect(c.rpcs('session.pendingRequests').slice(pendingBefore).map((x) => x.params)).toEqual([{ sid }]);
  await b.waitEv(c.conv, evType('turn'), ' turn');
  const again = (await b.waitEv(c.conv, (ev) => ev.type === 'perm' && ev.requestId === requestId, ' perm 卡片')).ev;
  expect(again).toEqual(card);

  // 回答之后这一轮结束：到这时补发和 pendingRequests 两边都已处理完，卡片只有一张
  await answerAfterResume(c, b, sid, requestId);
  expect(b.evs(c.conv).filter(evType('perm')).length).toBe(1);
  expect(b.evs(c.conv).filter(evType('turn')).length).toBe(1);
  expectReplayClean(c.replay);
});
