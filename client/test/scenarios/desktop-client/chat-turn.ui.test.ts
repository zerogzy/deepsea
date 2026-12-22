// 场景测试：desktop-client「一轮结束」「claude 自己开的新一轮」「停止」（p1c design.md 决策 5、14，tasks 10.2）。
//
// 造数据：
// - claude 用回放：single、bg-after（后台任务完成后 claude 自己开一轮）、stop-tasks（前台等待时另有两个后台任务）；
// - "不早于 3 秒"按时间量：从回放吐出 result 的时刻（写给 SDK 之前记下，不晚于界面收到的时刻）到停止按钮消失的时刻；
// - bg-after 回放时注入延迟（依据见各用例的注释），把录制里"任务在跑""任务完成后安静"这两段时间放到测试需要的位置；
//   只改时间，不改内容；
// - 后台任务 ID、说明，claude 自己那一轮的回复文本，都从录制里读。
import { expect, test } from 'vitest';
import {
  allEmitted,
  assistantBlocks,
  ATTRS,
  backgroundTasks,
  byAttr,
  chatScenario,
  expectAttr,
  expectText,
  findEmitted,
  hidden,
  ids,
  lineOf,
  newChat,
  norm,
  recLines,
  recording,
  results,
  send,
  TURN_QUIET_MS,
  userInputText,
  visible,
  waitEmitted,
  waitEmittedNth,
  waitRpc,
} from './chat-helpers.ts';

/** 两次取样之间的间隔：持续断言"一直显示"时用。 */
const SAMPLE_MS = 100;

type Json = Record<string, any>;
const isResult = (o: Json): boolean => o.type === 'result';
const isInit = (o: Json): boolean => o.type === 'system' && o.subtype === 'init';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------- 一轮结束 ----------

test('一轮结束 / 回复结束', async () => {
  const script = recording('single');
  expect(results(script).length).toBe(1);
  await chatScenario([script], async ({ replay, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);
    const result = await waitEmitted(replay, isResult, ' result');
    await hidden(stop);
    const hiddenAt = Date.now();
    expect(hiddenAt - result.at, '停止按钮应在 result 之后不早于 3 秒消失').toBeGreaterThanOrEqual(TURN_QUIET_MS);
  });
});

test('一轮结束 / 有后台任务时不算结束', async () => {
  const base = recording('bg-after');
  const [task] = backgroundTasks(base);
  expect(task).toBeDefined();
  const firstResult = results(base)[0]!.fileLine;
  const taskEnd = lineOf(base, (o) => o.type === 'system' && o.subtype === 'task_updated' && o.task_id === task!.task_id);
  expect(taskEnd).toBeGreaterThan(firstResult);
  // 故障依据：录制 bg-after 里 result 之后约 9 秒任务才完成（sleep 10）。回放默认不等待，这里在任务完成那一行之前
  // 等 5 秒（仍短于录制里的真实间隔），让"result 已到、任务还在跑"持续超过 3 秒。
  const script = recording('bg-after', () => [{ kind: 'delay', beforeLine: taskEnd, ms: 5_000 }]);
  const isTaskEnd = (o: Json): boolean => o.type === 'system' && o.subtype === 'task_updated' && o.task_id === task!.task_id;
  await chatScenario([script], async ({ replay, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const result = await waitEmitted(replay, isResult, ' result');
    const stop = w.getByTestId(ids.composer.stop);
    const item = byAttr(w, ids.tasks.item, ATTRS.taskId, task!.task_id);
    await expectAttr(item, ATTRS.taskState, 'running');
    await expectText(item.getByTestId(ids.tasks.description), (t) => norm(t).includes(norm(task!.description)), `任务说明应为"${task!.description}"`);
    // 任务结束之前一直取样：停止按钮显示，列表里有这个任务、在跑
    let samples = 0;
    for (;;) {
      const stopShown = await stop.isVisible();
      const state = (await item.count()) > 0 ? await item.first().getAttribute(ATTRS.taskState) : null;
      if (findEmitted(replay, isTaskEnd) !== undefined) break;
      expect(stopShown, `result 之后 ${Date.now() - result.at} 毫秒停止按钮不见了，后台任务还在跑`).toBe(true);
      expect(state, '后台任务列表里应有这个任务，状态为在跑').toBe('running');
      samples++;
      await sleep(SAMPLE_MS);
    }
    // 取样覆盖了 result 之后的 3 秒安静期，否则这个用例无效
    expect(findEmitted(replay, isTaskEnd)!.at - result.at).toBeGreaterThan(TURN_QUIET_MS + 1_000);
    expect(samples).toBeGreaterThan(10);
  });
});

// ---------- claude 自己开的新一轮 ----------

test('claude 自己开的新一轮 / 后台任务完成后 claude 自己回复', async () => {
  const base = recording('bg-after');
  const firstResult = results(base)[0]!.fileLine;
  const selfInit = lineOf(base, isInit, firstResult);
  const selfResult = results(base).find((r) => r.fileLine > selfInit)!;
  const selfReply = assistantBlocks(base, 'text').find((b) => b.fileLine > selfInit && b.fileLine < selfResult.fileLine);
  expect(selfReply).toBeDefined();
  // 回复是 Markdown：行内代码（`sleep 10`）显示时不带反引号。先断言录制里确实只有这一种标记，再去掉它比较
  const selfText = String(selfReply!.text);
  expect(selfText.replace(/`[^`\n]+`/g, '')).not.toMatch(/[`*_#\[]/);
  const selfShown = norm(selfText.replace(/`([^`\n]+)`/g, '$1'));
  // 第二段（用户再发一条）这里不发：只用到 claude 自己那一轮的 result 为止
  const secondUser = recLines(base).filter((l) => l.dir === 'in' && l.obj.type === 'user')[1]!;
  expect(secondUser.fileLine).toBeGreaterThan(selfResult.fileLine);
  // 故障依据：录制 bg-after 里任务完成（空的 background_tasks_changed）后约 70 毫秒 claude 就自己开了一轮。
  // 在那条 system/init 之前等 6 秒，让这一轮先按「一轮结束」的规则结束（安静 3 秒），再由 claude 开新的一轮，
  // 对应规格里"一轮结束后，claude 自己开了新的一轮"。
  const script = recording('bg-after', () => [{ kind: 'delay', beforeLine: selfInit, ms: 6_000 }]);
  await chatScenario([script], async ({ replay, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);
    // 任务完成后安静 3 秒，第一轮结束
    await waitEmitted(replay, (o) => o.type === 'system' && o.subtype === 'background_tasks_changed' && Array.isArray(o.tasks) && o.tasks.length === 0, '空的 background_tasks_changed');
    await hidden(stop);
    expect(allEmitted(replay, isInit).length, '第一轮结束时 claude 还没开新的一轮').toBe(1);

    // claude 自己开新的一轮：重新显示停止按钮，新的输出接着显示在这个对话里
    await waitEmittedNth(replay, 2, isInit, ' system/init');
    await visible(stop);
    await expect
      .poll(async () => (await w.getByTestId(ids.messages.assistant).allTextContents()).map(norm).includes(selfShown), { timeout: 15_000 })
      .toBe(true);
    expect(await w.getByTestId(ids.conversations.item).count()).toBe(1);

    // 这一轮的 result 之后，停止按钮按「一轮结束」的规则消失
    const result = await waitEmittedNth(replay, 2, isResult, ' result');
    await hidden(stop);
    expect(Date.now() - result.at, '停止按钮应在 result 之后不早于 3 秒消失').toBeGreaterThanOrEqual(TURN_QUIET_MS);
  });
});

// ---------- 停止 ----------

test('停止 / 回复进行中停止', async () => {
  const script = recording('stop-tasks');
  const interrupt = recLines(script).find((l) => l.dir === 'in' && l.obj.type === 'control_request' && l.obj.request?.subtype === 'interrupt')!;
  // 中断时在跑的后台任务：录制里中断之前报告的
  const tasks = backgroundTasks(script, interrupt.fileLine);
  expect(tasks.length).toBe(2);
  await chatScenario([script], async ({ be, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    for (const t of tasks) await expectAttr(byAttr(w, ids.tasks.item, ATTRS.taskId, t.task_id), ATTRS.taskState, 'running');
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);
    await stop.first().click({ timeout: 15_000 });

    const p = await waitRpc(be, 'session.interrupt');
    expect(p.stopTasks).toBe(true);
    const sendParams = await waitRpc(be, 'session.send');
    expect(p.sid).toBe(sendParams.sid);
    await expectText(w.getByTestId(ids.messages.stopped), (t) => t.includes('已停止'), '回复区应显示已停止');
    for (const t of tasks) await expectAttr(byAttr(w, ids.tasks.item, ATTRS.taskId, t.task_id), ATTRS.taskState, 'done');
    await hidden(stop);
  });
});
