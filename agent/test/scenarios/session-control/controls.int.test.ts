// 场景测试：session-control 里会话有 claude 进程时的场景：控制指令的结果和错误（claude 拒绝、claude 不回应、
// 会话已结束、会话不存在）；切换模型；切换 effort（切换 effort、effort 取值不对）；切换权限模式；
// 停止后台任务（停止一个后台任务、任务不存在）。
// 依据：openspec/changes/p1a-session-interaction/specs/session-control/spec.md；design.md 决策 7（交给 SDK 的方法、
// 错误映射、message 是固定文字）、决策 8（参数）、决策 11（录制、故障脚本、时长只断言下限）。
// 接口：@deepsea/protocol 的 session.setModel / setEffort / setPermissionMode / stopTask、ControlFailedData；
// AgentOptions.controlTimeoutMs（TestAgent 透传）。
//
// 录制和回放的顺序（packages/test-kit/recordings/README.md「SDK 依次写入」）：
// - controls：initialize → user → set_model → apply_flag_settings → set_permission_mode → user。
//   回放按顺序比对控制请求的 subtype，所以测 setEffort 之前要先 setModel，测 setPermissionMode 之前要先 setModel、setEffort。
//   回放不比控制请求的参数，测试里给的参数（如 effort high）可以和录制的不同，断言 SDK 实际写入的参数。
// - controls-reject：initialize → user → set_model（被拒绝）→ user。
// - background-stop：initialize → user → stop_task（不存在的 deepsea-no-such-task）→ stop_task（真的那个）。
// - 故障脚本 control-rejected、control-delayed 基于 controls，写入顺序和它相同。
// 测试结束时没走完录制的，关闭中转端时结束 stdin，回放按录制的退出码退出，不算回放错误。
import { afterEach, describe, expect, test } from 'vitest';
import { loadFaultScript, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  controlFails,
  controlRequestsGiven,
  events,
  expectNoReplayErrors,
  fails,
  getSession,
  isBackgroundTasks,
  isDeepSea,
  isResult,
  isTaskNotification,
  ok,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForEvent,
  waitForResults,
} from '../session-helpers.ts';
import type { TestConnection } from '../../../../packages/test-kit/src/index.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 订阅并跑完第一轮，之后会话空闲、有 claude 进程。 */
async function firstTurn(client: TestConnection, sid: string, text = 'hello'): Promise<void> {
  await subscribe(client, sid, 0);
  await send(client, sid, text);
  await waitForResults(client, sid, 1);
}

describe('session-control / 控制指令的结果和错误 / claude 拒绝', () => {
  test('claude 拒绝 session.setModel（controls-reject 的真实拒绝）：返回 CONTROL_FAILED、data.reason 为 rejected，message 不含 claude 的原文；之后发消息正常回复', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('controls-reject') });
    const sid = await openSession(client);
    await firstTurn(client, sid);

    // 模型名和录制 controls-reject 里的相同（保持录制时的写法，rename-to-deepsea 决策 7）：下面的否定断言要拿录制里的原文比
    const error = await controlFails(client, 'session.setModel', { sid, model: 'moor-no-such-model' }, 'rejected');
    // 前提：确实交给了 claude
    expect(controlRequestsGiven(agent.claudes[0]!, 'set_model').map((r) => r.model)).toEqual(['moor-no-such-model']);
    // message 是固定文字：录制里 claude 回的是 "Model 'moor-no-such-model' not found"
    expect(typeof error.message).toBe('string');
    expect(error.message).not.toContain('moor-no-such-model');
    expect(error.message).not.toContain('not found');

    // 会话仍可用
    const from = client.frames.length;
    await send(client, sid, 'are you there?');
    await waitForResults(client, sid, 1, { from });
    expect(events(client, sid, from).filter(isResult)[0]!.msg.subtype).toBe('success');
    expect((await getSession(client, sid)).state).toBe('idle');
    expectNoReplayErrors(agent);
  });

  test('claude 拒绝 session.setModel（故障脚本 control-rejected）：返回 CONTROL_FAILED、data.reason 为 rejected，message 不含 claude 的原文；之后的控制指令和消息照常', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadFaultScript('control-rejected') });
    const sid = await openSession(client);
    await firstTurn(client, sid);

    const error = await controlFails(client, 'session.setModel', { sid, model: 'sonnet' }, 'rejected');
    // 故障脚本里 claude 回的是 "Model 'sonnet' not found"
    expect(error.message).not.toContain('not found');

    // 会话仍可用：录制里接下来是 apply_flag_settings、set_permission_mode，再发一轮
    expect(await ok(client, 'session.setEffort', { sid, effort: 'low' })).toEqual({});
    expect(await ok(client, 'session.setPermissionMode', { sid, mode: 'acceptEdits' })).toEqual({});
    const from = client.frames.length;
    await send(client, sid, 'are you there?');
    await waitForResults(client, sid, 1, { from });
    expect(events(client, sid, from).filter(isResult)[0]!.msg.subtype).toBe('success');
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 控制指令的结果和错误 / claude 不回应', () => {
  test('控制指令超时时间为 T，claude 在 T 内没有回应 session.setEffort（故障脚本 control-delayed）：不早于 T 之后返回 CONTROL_FAILED、data.reason 为 timeout', async () => {
    // 故障脚本在 apply_flag_settings 的回应之前等 3000 毫秒，T 远小于它
    const T = 300;
    const { agent, client } = await setup(cleanups, { claude: loadFaultScript('control-delayed'), controlTimeoutMs: T });
    const sid = await openSession(client);
    await firstTurn(client, sid);
    // 录制顺序：apply_flag_settings 之前是 set_model，它的回应不延迟
    expect(await ok(client, 'session.setModel', { sid, model: 'sonnet' })).toEqual({});

    const startedAt = Date.now(); // 中转端收到 setEffort 一定晚于这个时刻
    await controlFails(client, 'session.setEffort', { sid, effort: 'low' }, 'timeout');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(T);
    // 前提：请求确实交给了 claude（不是没发出去就失败）
    expect(controlRequestsGiven(agent.claudes[0]!, 'apply_flag_settings')).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 控制指令的结果和错误 / 会话已结束', () => {
  test('对一个已关闭的会话调用 session.setModel：返回 SESSION_ENDED，不向 claude 发出请求', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const sid = await openSession(client);
    await firstTurn(client, sid, 'ping');
    expect(await ok(client, 'session.close', { sid })).toEqual({});
    await waitForEvent(client, sid, isDeepSea);

    await fails(client, 'session.setModel', { sid, model: 'sonnet' }, 'SESSION_ENDED');
    expect(controlRequestsGiven(agent.claudes[0]!, 'set_model')).toEqual([]);
    expect(agent.claudes).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 控制指令的结果和错误 / 会话不存在', () => {
  test('对一个不存在的 sid 调用 session.setPermissionMode：返回 NO_SUCH_SESSION，不启动 claude 进程', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    await fails(client, 'session.setPermissionMode', { sid: 'deepsea-test-no-such-session', mode: 'acceptEdits' }, 'NO_SUCH_SESSION');
    expect(agent.claudes).toHaveLength(0);
  });
});

describe('session-control / 切换模型 / 切换模型', () => {
  test('对空闲的会话调用 session.setModel、model 为 sonnet：交给 claude 的 set_model 的 model 为 sonnet，claude 确认后返回 {}', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('controls') });
    const sid = await openSession(client, { model: 'haiku' });
    await firstTurn(client, sid);

    expect(await ok(client, 'session.setModel', { sid, model: 'sonnet' })).toEqual({});
    const given = controlRequestsGiven(agent.claudes[0]!, 'set_model');
    expect(given).toHaveLength(1);
    expect(given[0]!.model).toBe('sonnet');
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 切换 effort / 切换 effort', () => {
  test('对空闲的会话调用 session.setEffort、effort 为 high：交给 claude 的 apply_flag_settings 里只有 effortLevel 一项、值为 high，claude 确认后返回 {}', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('controls') });
    const sid = await openSession(client);
    await firstTurn(client, sid);
    // 录制顺序：apply_flag_settings 之前是 set_model
    expect(await ok(client, 'session.setModel', { sid, model: 'sonnet' })).toEqual({});

    expect(await ok(client, 'session.setEffort', { sid, effort: 'high' })).toEqual({});
    const given = controlRequestsGiven(agent.claudes[0]!, 'apply_flag_settings');
    expect(given).toHaveLength(1);
    expect(given[0]!.settings).toEqual({ effortLevel: 'high' });
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 切换 effort / effort 取值不对', () => {
  test('调用 session.setEffort、effort 为 extreme：返回 BAD_REQUEST，不向 claude 发出请求', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('controls') });
    const sid = await openSession(client);
    await firstTurn(client, sid);
    const proc = agent.claudes[0]!;
    const before = controlRequestsGiven(proc).length;

    await fails(client, 'session.setEffort', { sid, effort: 'extreme' }, 'BAD_REQUEST');
    await sleep(200);
    expect(controlRequestsGiven(proc)).toHaveLength(before);
    expect(controlRequestsGiven(proc, 'apply_flag_settings')).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 切换权限模式 / 切换权限模式', () => {
  test('对空闲的会话调用 session.setPermissionMode、mode 为 acceptEdits：交给 claude 的 set_permission_mode 的 mode 为 acceptEdits，claude 确认后返回 {}', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('controls') });
    const sid = await openSession(client);
    await firstTurn(client, sid);
    // 录制顺序：set_permission_mode 之前是 set_model、apply_flag_settings
    expect(await ok(client, 'session.setModel', { sid, model: 'sonnet' })).toEqual({});
    expect(await ok(client, 'session.setEffort', { sid, effort: 'low' })).toEqual({});

    expect(await ok(client, 'session.setPermissionMode', { sid, mode: 'acceptEdits' })).toEqual({});
    const given = controlRequestsGiven(agent.claudes[0]!, 'set_permission_mode');
    expect(given).toHaveLength(1);
    expect(given[0]!.mode).toBe('acceptEdits');
    expectNoReplayErrors(agent);
  });
});

/** background-stop：跳过审批模式跑完第一轮，claude 报告一个在跑的后台任务，返回它的任务 ID。 */
async function runBackgroundTask(client: TestConnection, sid: string): Promise<string> {
  await firstTurn(client, sid, 'run sleep 600 in the background');
  const tasks = events(client, sid).filter(isBackgroundTasks).at(-1)!.msg.tasks;
  // 前提：确实有一个在跑的后台任务
  expect(tasks).toHaveLength(1);
  return tasks[0].task_id as string;
}

describe('session-control / 停止后台任务 / 停止一个后台任务', () => {
  test('claude 有一个在跑的后台任务，以它的任务 ID 调用 session.stopTask：交给 claude 的 stop_task 带这个 task_id，返回 {}；事件流随后出现它的结束通知，状态为 stopped', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('background-stop') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const taskId = await runBackgroundTask(client, sid);
    // 录制顺序：先停了一个不存在的任务 ID（见「任务不存在」），再停真的那个
    expect(await ok(client, 'session.stopTask', { sid, taskId: 'deepsea-no-such-task' })).toEqual({});

    const from = client.frames.length;
    expect(await ok(client, 'session.stopTask', { sid, taskId })).toEqual({});
    expect(controlRequestsGiven(agent.claudes[0]!, 'stop_task').map((r) => r.task_id)).toEqual(['deepsea-no-such-task', taskId]);
    const notification = await waitForEvent(client, sid, isTaskNotification(taskId), { from });
    expect(notification.msg.status).toBe('stopped');
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 停止后台任务 / 任务不存在', () => {
  test('以不存在的任务 ID 调用 session.stopTask：原样交给 claude，claude 回成功，返回 {}；事件流里不出现任务结束通知，会话仍可用', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('background-stop') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const taskId = await runBackgroundTask(client, sid);

    expect(await ok(client, 'session.stopTask', { sid, taskId: 'deepsea-no-such-task' })).toEqual({});
    expect(controlRequestsGiven(agent.claudes[0]!, 'stop_task').map((r) => r.task_id)).toEqual(['deepsea-no-such-task']);
    await sleep(300);
    expect(events(client, sid).some(isTaskNotification())).toBe(false);

    // 会话仍可用：仍为 idle，之后的控制指令照常（录制里接着停真的那个任务）
    expect((await getSession(client, sid)).state).toBe('idle');
    expect(await ok(client, 'session.stopTask', { sid, taskId })).toEqual({});
    expectNoReplayErrors(agent);
  });
});
