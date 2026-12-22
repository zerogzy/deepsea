// 场景测试（桥接集成层）：desktop-client「切换模型、effort 和权限模式」「后台任务」（p1c design.md 决策 5、14，tasks 10.6）。
// 模型选择的显示、"切换失败"的提示和恢复、任务列表和输出面板在 chat-controls.ui.test.ts。
//
// 造数据：
// - claude 用回放：controls（第一轮后 set_model('sonnet')、apply_flag_settings、set_permission_mode 都成功）、
//   controls-reject（第一轮后 set_model 被 claude 拒绝）、background-stop（后台跑 sleep 600）；
//   要切换的模型、后台任务 ID、说明和结束状态都从录制里读；
// - 回放只比写入的类型（和录制里的顺序）：controls 录制在三个控制请求之后还有第二轮的用户输入，用例不发，回放停在那里，不算错；
// - 「停掉一个后台任务」：录制 background-stop 里先停了一个不存在的任务 ID 再停真的那个，任务结束通知在第二次
//   stop_task 之后才吐出。第一次由另一个使用端照录制发（session.stopTask，taskId 取录制里的），第二次由桥接发；
// - 「查看任务输出」读的是 VM 上 /tmp 下的文件，读取脚本由 client/test/vm-scripts/task-output.linux.test.ts 覆盖，
//   界面一侧在 chat-controls.ui.test.ts；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）。
import { expect, test } from 'vitest';
import { RpcCallError } from '../../../../packages/client-core/src/index.ts';
import { BRIDGE_WAIT_MS, bridgeEnv, caseSid, evType, FAST_QUIET_MS } from './chat-bridge.ts';
import { backgroundTasks, controlInputs, expectReplayClean, outs, recLines, recording, results, waitRpc } from './chat-recording.ts';

const env = bridgeEnv();

// ---------- 切换模型、effort 和权限模式 ----------

test('切换模型、effort 和权限模式 / 切换成功', async () => {
  const script = recording('controls');
  const [setModel] = controlInputs(script, 'set_model');
  const model = String(setModel!.model);
  expect(model).toBe('sonnet');
  // 前提：录制里 set_model 之后依次是 effort 和权限模式的切换（apply_flag_settings、set_permission_mode），都成功
  const order = recLines(script)
    .filter((l) => l.dir === 'in' && l.obj.type === 'control_request' && l.obj.request?.subtype !== 'initialize')
    .map((l) => l.obj.request.subtype as string);
  expect(order).toEqual(['set_model', 'apply_flag_settings', 'set_permission_mode']);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');
  const sid = await caseSid(c);

  await c.bridge.setModel(c.conv, model);
  expect(await waitRpc(c.rpcs, 'session.setModel', BRIDGE_WAIT_MS)).toEqual({ sid, model });
  // effort 和权限模式同样切到中转端
  await c.bridge.setEffort(c.conv, 'high');
  expect(await waitRpc(c.rpcs, 'session.setEffort', BRIDGE_WAIT_MS)).toEqual({ sid, effort: 'high' });
  await c.bridge.setPermissionMode(c.conv, 'bypass', false);
  expect(await waitRpc(c.rpcs, 'session.setPermissionMode', BRIDGE_WAIT_MS)).toEqual({ sid, mode: 'bypassPermissions' });
  expectReplayClean(c.replay);
});

test('切换模型、effort 和权限模式 / 切换失败', async () => {
  const script = recording('controls-reject');
  const [setModel] = controlInputs(script, 'set_model');
  const bad = String(setModel!.model);
  // 前提：录制里 claude 拒绝了这个模型
  expect(outs(script).some((l) => l.obj.type === 'control_response' && l.obj.response?.subtype === 'error')).toBe(true);
  expect(results(script).length).toBeGreaterThan(0);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');
  const sid = await caseSid(c);

  // 中转端返回错误：桥接把失败交给调用方（界面据此提示切换失败、恢复原来的选择）
  const err = await c.bridge.setModel(c.conv, bad).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(RpcCallError);
  expect(c.rpcs('session.setModel')).toEqual([{ method: 'session.setModel', params: { sid, model: bad } }]);
  expectReplayClean(c.replay);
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
  const notification = outs(script).find((l) => l.obj.type === 'system' && l.obj.subtype === 'task_notification' && l.obj.task_id === task!.task_id)!.obj;
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  // 列出在跑的任务和说明
  const started = await c.waitEv((ev) => ev.type === 'task' && ev.subtype === 'task_started' && ev.taskId === task!.task_id, ' task_started');
  expect(started.ev).toMatchObject({ description: task!.description });
  await c.waitEv(evType('result'), ' result');
  expect(c.bridge.alive()).toContain(c.conv);
  const sid = await caseSid(c);

  // 照录制：先停一个不存在的任务 ID（另一个使用端发），再由桥接停真的那个
  await (await c.other()).call('session.stopTask', { sid, taskId: String(stops[0]!.task_id) });
  await c.bridge.stopTask(c.conv, task!.task_id);
  expect(await waitRpc(c.rpcs, 'session.stopTask', BRIDGE_WAIT_MS, (p) => p.taskId === task!.task_id)).toEqual({ sid, taskId: task!.task_id });
  // 任务结束通知到达，状态和录制里的一样；没有在跑的任务了，这一轮结束
  const done = await c.waitEv((ev) => ev.type === 'task' && ev.subtype === 'task_notification' && ev.taskId === task!.task_id, ' task_notification');
  expect(done.ev).toMatchObject({ status: notification.status });
  await c.waitEv(evType('end'), ' end');
  expect(c.bridge.alive()).not.toContain(c.conv);
  expectReplayClean(c.replay);
});
