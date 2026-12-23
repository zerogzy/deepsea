// 场景测试（桥接集成层）：desktop-client「一轮结束」「claude 自己开的新一轮」「停止」（p1c design.md 决策 5、14，tasks 10.6）。
// 界面上看得到的部分（停止按钮出现、消失，已停止，任务标为已结束）在 chat-turn.ui.test.ts。
//
// 造数据：
// - claude 用回放：single、bg-after（后台任务完成后 claude 自己开一轮）、stop-tasks（前台等待时另有两个后台任务）；
// - 「一轮结束 / 回复结束」按规格的 3 秒测（桥接用默认的安静期）：从桥接发出 result 到发出 end 不短于 3 秒；
// - 其余用例的安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）；bg-after 回放时注入延迟（依据见各用例的注释），
//   把录制里"任务在跑""任务完成后安静"这两段时间放到测试需要的位置：取安静期的 5 倍，只改时间，不改内容；
// - 后台任务 ID、说明、结束状态，claude 自己那一轮的回复文本，都从录制里读。
import { expect, test } from 'vitest';
import { BRIDGE_WAIT_MS, bridgeEnv, caseSid, evType, FAST_QUIET_MS, indexOfEv, textOf } from './chat-bridge.ts';
import {
  assistantBlocks,
  backgroundTasks,
  controlInputs,
  expectReplayClean,
  isInit,
  lineOf,
  outs,
  recording,
  results,
  waitEmitted,
  waitEmittedNth,
  waitRpc,
} from './chat-recording.ts';
import type { Json } from './chat-recording.ts';

const env = bridgeEnv();

/** 规格「一轮结束」：result 之后安静满 3 秒才算结束。 */
const SPEC_QUIET_MS = 3_000;
/** 注入的延迟：安静期的 5 倍，足够让"不该结束"的实现先结束。 */
const DELAY_MS = FAST_QUIET_MS * 5;

const isTasksEmpty = (o: Json): boolean => o.type === 'system' && o.subtype === 'background_tasks_changed' && Array.isArray(o.tasks) && o.tasks.length === 0;

// ---------- 一轮结束 ----------

// 超出 2 秒预算：场景本身要求 result 之后安静满 3 秒才结束，按规格的默认值测。
test('一轮结束 / 回复结束', { timeout: 15_000 }, async () => {
  const script = recording('single');
  expect(results(script).length).toBe(1);
  const c = env.begin([script]); // 默认安静期
  await c.run();
  const result = await c.waitEv(evType('result'), ' result');
  expect(c.bridge.alive()).toContain(c.conv);
  const end = await c.waitEv(evType('end'), ' end', 1, SPEC_QUIET_MS + BRIDGE_WAIT_MS);
  expect(end.at - result.at, 'end 应在 result 之后不早于 3 秒').toBeGreaterThanOrEqual(SPEC_QUIET_MS);
  expect(c.evs().filter(evType('end')).length).toBe(1);
  expect(c.bridge.alive()).not.toContain(c.conv);
  expectReplayClean(c.replay);
});

test('一轮结束 / 有后台任务时不算结束', async () => {
  const base = recording('bg-after');
  const [task] = backgroundTasks(base);
  expect(task).toBeDefined();
  const firstResult = results(base)[0]!.fileLine;
  const taskEnd = lineOf(base, (o) => o.type === 'system' && o.subtype === 'task_updated' && o.task_id === task!.task_id);
  expect(taskEnd).toBeGreaterThan(firstResult);
  // 前提：任务完成那一行之后才报告"没有后台任务了"
  expect(lineOf(base, isTasksEmpty, firstResult)).toBeGreaterThan(taskEnd);
  // 故障依据：录制 bg-after 里 result 之后约 9 秒任务才完成（sleep 10）。回放默认不等待，这里在任务完成那一行之前
  // 等 DELAY_MS（仍短于录制里的真实间隔），让"result 已到、任务还在跑"持续超过安静期。
  const script = recording('bg-after', () => [{ kind: 'delay', beforeLine: taskEnd, ms: DELAY_MS }]);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  const result = await c.waitEv(evType('result'), ' result');
  // 后台任务列表里有这个任务：result 之前报告了它开始，带录制里的说明
  const iStarted = indexOfEv(c.evs(), (ev) => ev.type === 'task' && ev.subtype === 'task_started' && ev.taskId === task!.task_id);
  expect(iStarted).toBeGreaterThanOrEqual(0);
  expect(c.evs()[iStarted]!.description).toBe(task!.description);
  expect(iStarted).toBeLessThan(indexOfEv(c.evs(), evType('result')));

  const gone = await waitEmitted(c.replay, isTasksEmpty, '空的 background_tasks_changed', BRIDGE_WAIT_MS);
  // 取样有效：任务在 result 之后跑了不止一个安静期
  expect(gone.at - result.at).toBeGreaterThan(FAST_QUIET_MS * 2);
  // 任务结束之前没有结束这一轮
  expect(c.out.filter((o) => o.sessionId === c.conv && o.ev.type === 'end' && o.at <= gone.at)).toEqual([]);
  expect(c.bridge.alive()).toContain(c.conv);

  // 任务结束后 claude 紧接着自己回复（录制里约 70 毫秒），这一轮在那之后才结束：整段只有一次 end
  await c.waitEv(evType('end'), ' end');
  const evs = c.evs();
  expect(evs.filter(evType('end')).length).toBe(1);
  expect(indexOfEv(evs, evType('end'))).toBeGreaterThan(evs.map((e) => e.type).lastIndexOf('result'));
  expectReplayClean(c.replay);
});

// ---------- claude 自己开的新一轮 ----------

test('claude 自己开的新一轮 / 后台任务完成后 claude 自己回复', async () => {
  const base = recording('bg-after');
  const firstResult = results(base)[0]!.fileLine;
  const selfInit = lineOf(base, isInit, firstResult);
  const selfResult = results(base).find((r) => r.fileLine > selfInit)!;
  const selfText = assistantBlocks(base, 'text')
    .filter((b) => b.fileLine > selfInit && b.fileLine < selfResult.fileLine)
    .map((b) => String(b.text))
    .join('');
  expect(selfText).not.toBe('');
  // 故障依据：录制 bg-after 里任务完成（空的 background_tasks_changed）后约 70 毫秒 claude 就自己开了一轮。
  // 在那条 system/init 之前等 DELAY_MS，让这一轮先按「一轮结束」的规则结束（安静满安静期），再由 claude 开新的一轮，
  // 对应规格里"一轮结束后，claude 自己开了新的一轮"。
  const script = recording('bg-after', () => [{ kind: 'delay', beforeLine: selfInit, ms: DELAY_MS }]);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();

  // 第一轮结束
  const end1 = await c.waitEv(evType('end'), ' 第一个 end');
  expect(c.bridge.alive()).not.toContain(c.conv);
  // claude 自己开新的一轮：先发 turn，接着算在一轮中
  await c.waitEv(evType('turn'), ' turn');
  expect(c.bridge.alive()).toContain(c.conv);
  // 前提：第一轮结束时 claude 还没开新的一轮
  const init2 = await waitEmittedNth(c.replay, 2, isInit, ' system/init', BRIDGE_WAIT_MS);
  expect(init2.at).toBeGreaterThan(end1.at);

  // 这一轮的 result 之后，按「一轮结束」的规则结束
  const end2 = await c.waitEv(evType('end'), ' 第二个 end', 2);
  const result2 = await c.waitEv(evType('result'), ' 第二个 result', 2);
  expect(end2.at - result2.at).toBeGreaterThanOrEqual(FAST_QUIET_MS);
  expect(c.bridge.alive()).not.toContain(c.conv);

  const evs = c.evs();
  const iResult1 = indexOfEv(evs, evType('result'));
  const iEnd1 = indexOfEv(evs, evType('end'));
  const iTurn = indexOfEv(evs, evType('turn'));
  const iInit2 = indexOfEv(evs, evType('init'), iTurn);
  const iResult2 = indexOfEv(evs, evType('result'), iResult1 + 1);
  const iEnd2 = indexOfEv(evs, evType('end'), iEnd1 + 1);
  expect(iEnd1).toBeGreaterThan(iResult1);
  expect(iTurn).toBeGreaterThan(iEnd1);
  expect(iInit2).toBeGreaterThan(iTurn);
  expect(iResult2).toBeGreaterThan(iInit2);
  expect(iEnd2).toBeGreaterThan(iResult2);
  expect(evs.filter(evType('turn')).length).toBe(1);
  expect(evs.filter(evType('end')).length).toBe(2);
  // 新的输出接着发给这个对话
  expect(textOf(evs.slice(iInit2, iResult2))).toBe(selfText);
  expect(c.out.every((o) => o.sessionId === c.conv)).toBe(true);
  expectReplayClean(c.replay);
});

// ---------- 停止 ----------

test('停止 / 回复进行中停止', async () => {
  const script = recording('stop-tasks');
  const [interrupt] = controlInputs(script, 'interrupt');
  expect(interrupt).toBeDefined();
  // 中断时在跑的后台任务：录制里中断之前报告的；它们结束时的状态也从录制里读
  const tasks = backgroundTasks(script, interrupt!.fileLine);
  expect(tasks.length).toBe(2);
  const finalStatus = (taskId: string): string =>
    String(outs(script).find((l) => l.obj.type === 'system' && l.obj.subtype === 'task_notification' && l.obj.task_id === taskId)!.obj.status);
  // 中断时前台在跑的工具调用
  const foreground = assistantBlocks(script, 'tool_use')
    .filter((b) => b.fileLine < interrupt!.fileLine)
    .at(-1)!;
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv((ev) => ev.type === 'tool' && ev.id === foreground.id, ' 前台的 tool');
  for (const t of tasks) expect(c.evs().some((ev) => ev.type === 'task' && ev.subtype === 'task_started' && ev.taskId === t.task_id)).toBe(true);
  const sid = await caseSid(c);

  await c.bridge.stop(c.conv);
  const p = await waitRpc(c.rpcs, 'session.interrupt', BRIDGE_WAIT_MS);
  expect(p).toEqual({ sid, stopTasks: true });
  await c.waitEv(evType('stopped'), ' stopped');
  // 后台任务都报告结束
  for (const t of tasks) {
    const n = await c.waitEv((ev) => ev.type === 'task' && ev.subtype === 'task_notification' && ev.taskId === t.task_id, ` 任务 ${t.task_id} 的结束通知`);
    expect(n.ev).toMatchObject({ status: finalStatus(t.task_id) });
  }
  // 这一轮结束（停止按钮消失）
  await c.waitEv(evType('end'), ' end');
  expect(c.bridge.alive()).not.toContain(c.conv);
  expect(c.rpcs('session.interrupt').length).toBe(1);
  expectReplayClean(c.replay);
});
