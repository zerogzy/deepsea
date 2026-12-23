// 场景测试（界面层）：desktop-client「一轮结束」「claude 自己开的新一轮」「停止」（p1c design.md 决策 5、14，tasks 10.6）。
// 只测界面上才看得到的：停止按钮出现、消失、再出现，点停止后显示已停止、任务标为已结束。
// 一轮结束的合成（有后台任务时不算结束、安静期内又开一轮）在 chat-turn.int.test.ts。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例换回放、新建对话；应用用默认的安静期（3 秒）；
// - claude 用回放：single、bg-after（后台任务完成后 claude 自己开一轮）、stop-tasks（前台等待时另有两个后台任务）；
// - "不早于 3 秒"按时间量：从回放吐出 result 的时刻（写给 SDK 之前记下，不晚于界面收到的时刻）到停止按钮消失的时刻；
// - bg-after 回放在 claude 自己那一轮的 system/init 之前停住（hold 故障，依据见用例里的注释），测试确认第一轮已结束后放行，
//   只改时间，不改内容；用例中途失败时 finally 里也放行；
// - 「停止没有完成」用 interrupt 录制加故障（中断被拒绝，依据见用例里的注释），自己起一套后端和应用（chatScenario）；
// - 后台任务 ID、claude 自己那一轮的回复文本，都从录制里读。
import { expect, test } from 'vitest';
import {
  allEmitted,
  assistantBlocks,
  ATTRS,
  backgroundTasks,
  byAttr,
  chatScenario,
  CONNECTION_STATE_TEXT,
  controlInputs,
  expectAttr,
  expectConnectionState,
  expectText,
  expectToast,
  hidden,
  holdGate,
  ids,
  isInit,
  isResult,
  lineOf,
  newChat,
  norm,
  recording,
  results,
  send,
  sessionSid,
  sharedChat,
  TURN_QUIET_MS,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitEmitted,
  waitEmittedNth,
  waitRpc,
} from './chat-helpers.ts';
import type { Json } from './chat-helpers.ts';

const chat = sharedChat();

// ---------- 一轮结束 ----------

test('一轮结束 / 回复结束', async () => {
  const script = recording('single');
  expect(results(script).length).toBe(1);
  await chat([script], async ({ replay, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);
    const result = await waitEmitted(replay, isResult, ' result');
    await hidden(stop);
    expect(Date.now() - result.at, '停止按钮应在 result 之后不早于 3 秒消失').toBeGreaterThanOrEqual(TURN_QUIET_MS);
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
  // 故障依据：录制 bg-after 里任务完成（空的 background_tasks_changed）后约 70 毫秒 claude 就自己开了一轮。
  // 在那条 system/init 之前停住（hold，只是推迟吐出，不改内容），让这一轮先按「一轮结束」的规则（安静 3 秒）结束，
  // 测试看到停止按钮消失、确认 claude 还没开新的一轮之后才放行，再由 claude 开新的一轮，顺序不靠时间，
  // 对应规格里"一轮结束后，claude 自己开了新的一轮"。这一轮之后的结束由 chat-turn.int.test.ts 测，这里不再等它。
  // claude 自己那一轮的 result 之前也停住：否则放行后这一轮一口气吐完，安静 3 秒就结束，测试要在这 3 秒内看到停止按钮；
  // 看到停止按钮、新回复显示出来之后再放行。
  const gate = holdGate();
  const resultGate = holdGate();
  const script = recording('bg-after', () => [
    { kind: 'hold', beforeLine: selfInit, until: gate.until },
    { kind: 'hold', beforeLine: selfResult.fileLine, until: resultGate.until },
  ]);
  const isTasksEmpty = (o: Json): boolean => o.type === 'system' && o.subtype === 'background_tasks_changed' && Array.isArray(o.tasks) && o.tasks.length === 0;
  await chat([script], async ({ replay, w }) => {
    try {
      await newChat(w);
      await send(w, userInputText(script));
      const stop = w.getByTestId(ids.composer.stop);
      await visible(stop);
      const conversations = await w.getByTestId(ids.conversations.item).count();
      // 任务完成后安静 3 秒，第一轮结束
      await waitEmitted(replay, isTasksEmpty, '空的 background_tasks_changed');
      await hidden(stop);
      expect(allEmitted(replay, isInit).length, '前提：第一轮结束时 claude 还没开新的一轮（hold 生效）').toBe(1);

      // 放行：claude 自己开新的一轮，重新显示停止按钮，新的输出接着显示在这个对话里
      gate.release();
      await waitEmittedNth(replay, 2, isInit, ' system/init');
      await visible(stop);
      await expect
        .poll(async () => (await w.getByTestId(ids.messages.assistant).allTextContents()).map(norm).includes(selfShown), { timeout: UI_WAIT_MS })
        .toBe(true);
      expect(await w.getByTestId(ids.conversations.item).count()).toBe(conversations);
      expect(allEmitted(replay, isResult).length, '前提：看到停止按钮和新回复时 claude 自己那一轮的 result 还没吐出（hold 生效）').toBe(1);
      resultGate.release();
    } finally {
      gate.release();
      resultGate.release();
    }
  });
});

// ---------- 停止 ----------

test('停止 / 回复进行中停止', async () => {
  const script = recording('stop-tasks');
  const [interrupt] = controlInputs(script, 'interrupt');
  // 中断时在跑的后台任务：录制里中断之前报告的
  const tasks = backgroundTasks(script, interrupt!.fileLine);
  expect(tasks.length).toBe(2);
  await chat([script], async ({ rpcs, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    for (const t of tasks) await expectAttr(byAttr(w, ids.tasks.item, ATTRS.taskId, t.task_id), ATTRS.taskState, 'running');
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);
    await stop.first().click({ timeout: UI_WAIT_MS });

    const p = await waitRpc(rpcs, 'session.interrupt');
    expect(p.stopTasks).toBe(true);
    expect(p.sid).toBe(await sessionSid(rpcs));
    await expectText(w.getByTestId(ids.messages.stopped), (t) => t.includes('已停止'), '回复区应显示已停止');
    for (const t of tasks) await expectAttr(byAttr(w, ids.tasks.item, ATTRS.taskId, t.task_id), ATTRS.taskState, 'done');
    await hidden(stop);
  });
});

// 审查第 1 轮 R7、第 2 轮 F2：中转端对 session.interrupt 回了错误，停止没成：提示「停止没有完成：<原因>。可以再点一次停止」
// （回 CONTROL_FAILED 时可能是中断没成，也可能只是停后台任务失败，客户端分不出来，所以不说「没有发出去」），
// 停止按钮留着，不显示「已停止」；12 秒的兜底收尾只在停止请求成功之后才计时，失败时不计时，拨过 12 秒也不收尾。
// 故障依据：录制 interrupt 里第 13 行是 claude 对中断请求（第 12 行）的成功回应。真实的 claude 不拒绝中断，
// 这里把它换成 claude 拒绝控制请求的格式（同 faults/control-rejected.json，取自 controls-reject 录制），
// error 的文字是编的；中转端收到 SDK 的报错，session.interrupt 回错误。再在第 14 行（中断后的输出）之前等 10 分钟：
// 这一轮在用例里一直没有结束。用例用自己的应用（chatScenario）：这一轮不收尾，回放也一直停着，不留给后面的用例；
// 「12 秒后」用 Playwright 的假时钟拨过去，不真等（时钟装在这个应用的页面上，用完随应用关掉）。
test('停止 / 停止没有完成', async () => {
  const script = recording('interrupt', (s) => {
    const [interrupt] = controlInputs(s, 'interrupt');
    expect(interrupt!.fileLine).toBe(12);
    return [
      { kind: 'replace', line: 13, with: 'control_error', error: 'moor-test interrupt rejected', error_code: 'rejected' },
      { kind: 'delay', beforeLine: 14, ms: 600_000 },
    ];
  });
  await chatScenario([script], async ({ rpcs, w }) => {
    await newChat(w);
    await send(w, userInputText(script, 0));
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);
    await w.clock.install();
    await stop.first().click({ timeout: UI_WAIT_MS });

    await waitRpc(rpcs, 'session.interrupt');
    await expectToast(w, '停止没有完成：', '应提示停止没有完成');
    const notice = (await w.getByTestId(ids.main.toast).allTextContents()).filter((t) => t.includes('停止没有完成：'));
    expect(notice.length).toBe(1);
    expect(notice[0]).toMatch(/停止没有完成：.+。可以再点一次停止/);
    await visible(stop);
    expect(await w.getByTestId(ids.messages.stopped).count()).toBe(0);
    expect((await w.getByTestId(ids.main.toast).allTextContents()).filter((t) => t.includes('已停止'))).toEqual([]);

    // 停止成功时 12 秒后会兜底收尾；失败时不计时：拨过 13 秒，这一轮仍在进行
    await w.clock.runFor(13_000);
    await visible(stop);
    expect(await w.getByTestId(ids.messages.stopped).count()).toBe(0);
    expect(await w.getByTestId(ids.messages.turnCost).count()).toBe(0);
    expect(rpcs('session.interrupt').length).toBe(1);
  });
});

// 审查第 3 轮 G1：停止请求还没有回音时，12 秒的兜底收尾不开始计时（F2：只在停止请求成功之后计时）。
// 上一个用例里中转端很快就回了错误，计时从点击时开始、失败时清掉的实现也能过；这里让停止请求一直卡着。
// 故障依据：录制 interrupt 里第 13 行是 claude 对中断请求（第 12 行）的成功回应，内容不改，只在它之前等 10 分钟：
// claude 迟迟不回中断请求，session.interrupt 一直没有返回。中转端等 claude 回应 30 秒（interruptTimeoutMs 的默认值，
// 真实时间）后才报失败（回 CONTROL_FAILED，界面随即提示「停止没有完成」），比客户端的期限先到；用例从点击到取完断言
// 都在这 30 秒之内。页面上的假时钟拨过 13 秒：没有收尾，也没有「停止没有完成」的提示。用自己的应用（chatScenario），
// 这一轮不收尾、停止请求卡着都不留给后面的用例。
test('停止 / 停止请求还没有回音时不兜底收尾', async () => {
  const script = recording('interrupt', (s) => {
    const [interrupt] = controlInputs(s, 'interrupt');
    expect(interrupt!.fileLine).toBe(12);
    return [{ kind: 'delay', beforeLine: 13, ms: 600_000 }];
  });
  await chatScenario([script], async ({ rpcs, w }) => {
    await newChat(w);
    await send(w, userInputText(script, 0));
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);
    await w.clock.install();
    await stop.first().click({ timeout: UI_WAIT_MS });
    await waitRpc(rpcs, 'session.interrupt');

    await w.clock.runFor(13_000);
    await visible(stop);
    expect(await w.getByTestId(ids.messages.stopped).count()).toBe(0);
    expect(await w.getByTestId(ids.messages.turnCost).count()).toBe(0);
    const toasts = await w.getByTestId(ids.main.toast).allTextContents();
    expect(toasts.filter((t) => t.includes('已停止'))).toEqual([]);
    expect(toasts.filter((t) => t.includes('停止没有完成'))).toEqual([]);
    expect(rpcs('session.interrupt').length).toBe(1);
  });
});

// 审查第 3 轮 G2：没连上时点停止，提示的原因是「没连上 VM」，不是 client-core 的英文错误类型名（disconnected 之类）。
// 录制 interrupt 不加故障：claude 的输出停在中断请求之前，等不到 interrupt 这一轮就一直在进行。
// 断开应用和网关后点停止：session.interrupt 发不出去，停止按钮还在。用自己的应用（chatScenario），用完恢复连接。
test('停止 / 没连上时停止：提示没连上 VM', async () => {
  const script = recording('interrupt');
  await chatScenario([script], async ({ be, rpcs, w }) => {
    await newChat(w);
    await send(w, userInputText(script, 0));
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop);

    be.appLink.blackhole();
    be.appLink.dropAll();
    try {
      await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);
      await stop.first().click({ timeout: UI_WAIT_MS });
      await expectToast(w, '停止没有完成：', '应提示停止没有完成');
      const notice = (await w.getByTestId(ids.main.toast).allTextContents()).filter((t) => t.includes('停止没有完成：'));
      expect(notice.map(norm)).toEqual(['停止没有完成：没连上 VM。可以再点一次停止']);
      await visible(stop);
      expect(await w.getByTestId(ids.messages.stopped).count()).toBe(0);
      expect(rpcs('session.interrupt')).toEqual([]);
    } finally {
      be.appLink.restore();
      be.appLink.dropAll();
    }
    await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);
  });
});
