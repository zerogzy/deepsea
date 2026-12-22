// 场景测试：desktop-client「切换模型、effort 和权限模式」「后台任务」（p1c design.md 决策 5、14，tasks 10.2）。
//
// 造数据：
// - claude 用回放：controls（第一轮后 setModel('sonnet') 成功）、controls-reject（第一轮后 setModel 被 claude 拒绝）、
//   background-stop（后台跑 sleep 600）；要切换的模型、后台任务 ID 和说明都从录制里读；
// - 回放只比写入的类型：controls 录制在 set_model 之后还有 apply_flag_settings 等，用例不做，回放停在那里，不算错；
// - 「停掉一个后台任务」：录制 background-stop 里先停了一个不存在的任务 ID 再停真的那个，任务结束通知在第二次
//   stop_task 之后才吐出。第一次由第二个使用端照录制发（session.stopTask，taskId 取录制里的），第二次由应用发；
// - 「查看任务输出」：读取脚本在沙箱 shell 里按 `${TMPDIR:-/tmp}/claude*/*/<claude 会话 ID>/tasks/<任务 ID>.output` 找。
//   中转端在测试进程里，exec 的子进程继承 process.env：用例里把 TMPDIR 临时指向沙箱里的 tmp 目录（结束时还原），
//   输出文件放在那里，不往真实的 /tmp 或 %TEMP% 根下写。Windows 上 os.tmpdir() 看 TEMP/TMP，不受 TMPDIR 影响。
//   VM 上真实路径的读取由 client/test/vm-scripts/task-output.linux.test.ts（任务 10.4）覆盖。
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import {
  ATTRS,
  backgroundTasks,
  byAttr,
  chatScenario,
  expectAttr,
  expectText,
  ids,
  newChat,
  norm,
  recLines,
  recording,
  send,
  sessionSid,
  userInputText,
  visible,
  waitEmitted,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';
import { runInSandbox } from '../../ui-kit/index.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';

type Json = Record<string, any>;

/** 录制里 SDK 写入的某种控制请求，按顺序。 */
function controlInputs(script: ReplayScript, subtype: string): Json[] {
  return recLines(script)
    .filter((l) => l.dir === 'in' && l.obj.type === 'control_request' && l.obj.request?.subtype === subtype)
    .map((l) => l.obj.request as Json);
}

async function modelText(w: Page): Promise<string> {
  const el = w.getByTestId(ids.controls.model);
  await visible(el);
  return norm((await el.first().textContent()) ?? '');
}

// ---------- 切换模型、effort 和权限模式 ----------

test('切换模型、effort 和权限模式 / 切换成功', async () => {
  const script = recording('controls');
  const [setModel] = controlInputs(script, 'set_model');
  const model = String(setModel!.model);
  expect(model).toBe('sonnet');
  await chatScenario([script], async ({ be, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurnEnd(w);
    const sid = await sessionSid(be);
    // 前提：切换前显示的不是 sonnet
    expect((await modelText(w)).toLowerCase()).not.toContain(model);

    await w.getByTestId(ids.controls.model).first().click({ timeout: 15_000 });
    await byAttr(w, ids.controls.modelOption, ATTRS.name, model).click({ timeout: 15_000 });
    const p = await waitRpc(be, 'session.setModel', (x) => x.model === model, `session.setModel(${model})`);
    expect(p.sid).toBe(sid);
    await expectText(w.getByTestId(ids.controls.model), (t) => t.toLowerCase().includes(model), `界面上的模型应显示 ${model}`);
  });
});

test('切换模型、effort 和权限模式 / 切换失败', async () => {
  const script = recording('controls-reject');
  const [setModel] = controlInputs(script, 'set_model');
  const bad = String(setModel!.model);
  // 前提：录制里 claude 拒绝了这个模型
  expect(recLines(script).some((l) => l.dir === 'out' && l.obj.type === 'control_response' && l.obj.response?.subtype === 'error')).toBe(true);
  await chatScenario([script], async ({ be, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurnEnd(w);
    const before = await modelText(w);
    expect(before).not.toBe('');

    await w.getByTestId(ids.controls.model).first().click({ timeout: 15_000 });
    const custom = w.getByTestId(ids.controls.modelCustom);
    await custom.fill(bad, { timeout: 15_000 });
    await custom.press('Enter', { timeout: 15_000 });
    await waitRpc(be, 'session.setModel', (x) => x.model === bad, `session.setModel(${bad})`);

    await expectText(w.getByTestId(ids.main.toast), (t) => t.includes('切换失败'), '应提示切换失败');
    await expectText(w.getByTestId(ids.controls.model), (t) => norm(t) === before, `模型选择应恢复成"${before}"`);
    expect((await modelText(w)).toLowerCase()).not.toContain(bad.toLowerCase());
  });
});

// ---------- 后台任务 ----------

test('后台任务 / 停掉一个后台任务', async () => {
  const script = recording('background-stop');
  const [task] = backgroundTasks(script);
  expect(task).toBeDefined();
  const stops = controlInputs(script, 'stop_task');
  expect(stops.length).toBe(2);
  expect(stops[1]!.task_id).toBe(task!.task_id);
  expect(stops[0]!.task_id).not.toBe(task!.task_id);
  await chatScenario([script], async (ctx) => {
    const { be, replay, w } = ctx;
    await newChat(w);
    await send(w, userInputText(script));
    const sid = await sessionSid(be);
    const item = byAttr(w, ids.tasks.item, ATTRS.taskId, task!.task_id);
    await expectAttr(item, ATTRS.taskState, 'running');
    await expectText(item.getByTestId(ids.tasks.description), (t) => norm(t).includes(norm(task!.description)), `任务说明应为"${task!.description}"`);

    // 照录制：先停一个不存在的任务 ID（第二个使用端发），再由应用停真的那个
    await (await ctx.other()).call('session.stopTask', { sid, taskId: String(stops[0]!.task_id) });
    await item.getByTestId(ids.tasks.stop).click({ timeout: 15_000 });

    const p = await waitRpc(be, 'session.stopTask', (x) => x.taskId === task!.task_id, `session.stopTask(${task!.task_id})`);
    expect(p.sid).toBe(sid);
    await waitEmitted(replay, (o) => o.type === 'system' && o.subtype === 'task_notification' && o.task_id === task!.task_id, '任务结束通知');
    await expectAttr(item, ATTRS.taskState, 'done');
  });
});

test('后台任务 / 查看任务输出', async () => {
  const script = recording('background-stop');
  const [task] = backgroundTasks(script);
  expect(task).toBeDefined();
  const marker = 'moor-task-output';
  await chatScenario([script], async (ctx) => {
    const { be, w } = ctx;
    const tmp = path.join(be.sandbox.home, 'tmp');
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = tmp.replace(/\\/g, '/');
    try {
      await newChat(w);
      await send(w, userInputText(script));
      const sid = await sessionSid(be);
      const item = byAttr(w, ids.tasks.item, ATTRS.taskId, task!.task_id);
      await expectAttr(item, ATTRS.taskState, 'running');

      // 输出文件放在 claude 写它的位置：<TMPDIR>/claude-<uid>/<项目目录>/<claude 会话 ID>/tasks/<任务 ID>.output
      const { sessions } = await (await ctx.other()).call('session.list', {});
      const info = sessions.find((s) => s.sid === sid);
      expect(info).toBeDefined();
      const file = path.join(tmp, 'claude-1000', 'moor-test-project', info!.claudeSessionId, 'tasks', `${task!.task_id}.output`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${marker}\n`);
      // 前提：沙箱 shell 按约定的路径找得到这个文件（否则用例无效）
      const probe = runInSandbox(be.sandbox, `cat "\${TMPDIR:-/tmp}"/claude*/*/${info!.claudeSessionId}/tasks/${task!.task_id}.output`);
      expect(probe.status).toBe(0);
      expect(probe.stdout).toContain(marker);

      await item.getByTestId(ids.tasks.viewOutput).click({ timeout: 15_000 });
      await expectText(w.getByTestId(ids.tasks.outputPanel), (t) => t.includes(marker), `输出面板应显示 ${marker}`);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });
});
