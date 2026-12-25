// 场景测试：agent-session「停止时一并停掉后台任务」（回复进行中停止、空闲时停掉后台任务、停止指令被拒绝、休眠时停止、
// stopTasks 不是布尔值的"不向 claude 发出任何请求"部分）；「列出会话」新加的两个场景（列出会话的设置、后台任务数）。
// 依据：openspec/changes/p1c-desktop-client/specs/agent-session/spec.md 的这两条需求；
// design.md 决策 6「后台任务」「停止」「list」、决策 7（SessionInfo 的新字段、session.interrupt 的 stopTasks）、
// 决策 14（录制 stop-tasks、故障脚本 stop-task-rejected）。
// 接口：@deepsea/protocol 的 SessionInfo（cwd、model、effort、permissionMode、backgroundTasks）、
// MethodSpec['session.interrupt']（stopTasks）、ControlFailedData。
// stopTasks 参数本身的校验在 packages/protocol/test/scenarios/agent-session/interrupt-params.test.ts。
//
// 录制和写入顺序（packages/test-kit/recordings/README.md「SDK 依次写入」，回放只比 type 和控制请求的 subtype）：
// - stop-tasks：initialize → user → interrupt → stop_task → stop_task → user → stop_task。
//   第一段：claude 后台跑 sleep 600（任务 btza68k3r）、sleep 601（任务 btlvcc6h2），前台还在等时停在 interrupt 之前
//   （录制第 75 行 background_tasks_changed 带这两个任务）；中断后这一轮以 error_during_execution 结束，
//   两个 stop_task 各自回成功，之前分别出现 status 为 stopped 的 task_notification。
//   第二段：再发一条，claude 后台跑 sleep 602（任务 blpyh6hxl），这一轮以 success 结束，之后停掉它（录制第 188 行）。
//   这就是"一轮已经结束、claude 还有一个后台任务在跑"。
// - 故障脚本 stop-task-rejected：基于 stop-tasks，第一个 stop_task 的回应（录制第 105 行）换成拒绝；写入顺序相同。
// - background-stop：initialize → user → stop_task → stop_task。一轮以 success 结束时还有一个后台任务（b9h7irey1），
//   之后先停不存在的 deepsea-no-such-task（回成功、没有通知），再停真的那个（task_notification stopped、空的 background_tasks_changed）。
// - controls：initialize → user → set_model → apply_flag_settings → set_permission_mode → user。
//   set_permission_mode 之前必须先有 set_model、apply_flag_settings（回放按顺序比 subtype），
//   所以「列出会话的设置」里先以和开会话时相同的值 setModel('haiku')、setEffort('low')，再 setPermissionMode('acceptEdits')。
// - resume-1：initialize → user（这里只用它跑一轮后休眠）。
//
// "每条停止指令等 claude 回应后再发下一条"：在模拟 claude 的 stdin 上记下每一行到达时它已经吐出了几行，
// 断言第二条 stop_task 到达时，第一条 stop_task 的 control_response 已经吐出。
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadFaultScript, loadRecording, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayProcess, ReplaySpawnSequence, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  controlFails,
  controlRequestsGiven,
  events,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  fails,
  getSession,
  isBackgroundTasks,
  isDormant,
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
  waitUntil,
} from '../session-helpers.ts';
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const IDLE_MS = 1000;

/** stop-tasks 第一段的两个后台任务、第二段的一个（录制第 75、176 行）。 */
const SEGMENT1_TASKS = ['btza68k3r', 'btlvcc6h2'];
const SEGMENT2_TASK = 'blpyh6hxl';

/** 一次 background_tasks_changed，任务数为 n。 */
function isTaskCount(n: number): (e: Ev) => boolean {
  return (e) => isBackgroundTasks(e) && Array.isArray(e.msg.tasks) && e.msg.tasks.length === n;
}

interface InputArrival {
  input: Record<string, any> | undefined;
  /** 这一行到达时，模拟 claude 已经吐出的行数（proc.outputs 的长度）。 */
  outputCount: number;
}

/**
 * 开始记录模拟 claude 收到的每一行到达时它已经吐出了几行。回放自己的 stdin 监听先注册（构造时），
 * 这里的回调运行时这一块数据里的行已经进了 proc.inputMessages；回放的输出要到之后的事件循环才吐出。
 */
function trackInputs(proc: ReplayProcess): InputArrival[] {
  const seen: InputArrival[] = [];
  proc.stdin.on('data', () => {
    while (seen.length < proc.inputMessages.length) seen.push({ input: proc.inputMessages[seen.length], outputCount: proc.outputs.length });
  });
  return seen;
}

/** 断言 later 这条控制请求到达时，earlier 这条控制请求的 control_response 已经吐给了 SDK。 */
function expectAnsweredBefore(proc: ReplayProcess, arrivals: InputArrival[], earlier: Record<string, any>, later: Record<string, any>): void {
  const at = arrivals.find((a) => a.input === later);
  expect(at, 'arrival of the later control request was not tracked').toBeDefined();
  const answeredBefore = proc.outputs.slice(0, at!.outputCount).some((line) => {
    const o = JSON.parse(line);
    return o.type === 'control_response' && o.response?.request_id === earlier.request_id;
  });
  expect(answeredBefore, `${later.request?.subtype} was sent before claude answered the previous ${earlier.request?.subtype}`).toBe(true);
}

/** 模拟 claude 收到的控制请求（整行，含 request_id），按写入顺序。 */
function controlLinesGiven(proc: ReplayProcess, subtype?: string): Array<Record<string, any>> {
  return proc.inputMessages.filter(
    (m): m is Record<string, any> => m?.type === 'control_request' && (subtype === undefined || m?.request?.subtype === subtype),
  );
}

/** stop-tasks 第一段：订阅、发消息，等 claude 报告两个在跑的后台任务（回复还停在 interrupt 之前）。 */
async function startTwoBackgroundTasks(client: TestConnection, sid: string): Promise<void> {
  await subscribe(client, sid, 0);
  await send(client, sid, 'run sleep 600 and sleep 601 in the background, then wait 30 seconds');
  const tasks = (await waitForEvent(client, sid, isTaskCount(2))).msg.tasks;
  // 前提：两个任务就是录制里的那两个，这一轮还没结束
  expect(tasks.map((t: any) => t.task_id)).toEqual(SEGMENT1_TASKS);
  expect(events(client, sid).some(isResult)).toBe(false);
}

describe('agent-session / 停止时一并停掉后台任务 / 回复进行中停止', () => {
  test('claude 正在回复、另有两个后台任务在跑，以 stopTasks 为 true 调用 session.interrupt：返回 {}；claude 先收到中断，再依次收到两个任务的 stop_task（每条等前一条的回应）；事件流出现这一轮的 result 和两个 stopped 的结束通知；之后 backgroundTasks 为 0', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('stop-tasks') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    const arrivals = trackInputs(proc);
    await startTwoBackgroundTasks(client, sid);
    expect((await getSession(client, sid)).state).toBe('running');

    expect(await ok(client, 'session.interrupt', { sid, stopTasks: true })).toEqual({});

    // 控制请求的先后：初始化、中断，然后两个 stop_task
    expect(controlRequestsGiven(proc).map((r) => r.subtype)).toEqual(['initialize', 'interrupt', 'stop_task', 'stop_task']);
    const stops = controlLinesGiven(proc, 'stop_task');
    expect(stops.map((s) => s.request.task_id).sort()).toEqual([...SEGMENT1_TASKS].sort());
    expectAnsweredBefore(proc, arrivals, controlLinesGiven(proc, 'interrupt')[0]!, stops[0]!);
    expectAnsweredBefore(proc, arrivals, stops[0]!, stops[1]!);

    // 这一轮的 result 和两个任务的结束通知
    await waitForResults(client, sid, 1);
    for (const taskId of SEGMENT1_TASKS) {
      const n = await waitForEvent(client, sid, isTaskNotification(taskId));
      expect(n.msg.status).toBe('stopped');
    }
    await waitForEvent(client, sid, isTaskCount(0));
    const s = await getSession(client, sid);
    expect(s.backgroundTasks).toBe(0);
    expect(s.state).toBe('idle');
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 停止时一并停掉后台任务 / 空闲时停掉后台任务', () => {
  test('一轮已经结束、claude 还有一个后台任务在跑，以 stopTasks 为 true 调用 session.interrupt：返回 {}；claude 没有收到中断，只收到这个任务的 stop_task；事件流出现它 stopped 的结束通知', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('stop-tasks') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    // 走完录制第一段：用 P1a 已有的 interrupt 和 stopTask 逐个停（不依赖 stopTasks）
    await startTwoBackgroundTasks(client, sid);
    expect(await ok(client, 'session.interrupt', { sid })).toEqual({});
    for (const taskId of SEGMENT1_TASKS) expect(await ok(client, 'session.stopTask', { sid, taskId })).toEqual({});
    await waitForResults(client, sid, 1);
    await waitForEvent(client, sid, isTaskCount(0));

    // 第二段：这一轮结束时还有一个后台任务
    const from = client.frames.length;
    await send(client, sid, 'run sleep 602 in the background');
    await waitForResults(client, sid, 1, { from });
    const tasks = events(client, sid, from).filter(isBackgroundTasks).at(-1)!.msg.tasks;
    // 前提：一轮已经结束，还有录制里的那一个任务在跑
    expect(tasks.map((t: any) => t.task_id)).toEqual([SEGMENT2_TASK]);
    expect((await getSession(client, sid)).state).toBe('idle');
    const interruptsBefore = controlRequestsGiven(proc, 'interrupt').length;
    const stopsBefore = controlRequestsGiven(proc, 'stop_task').length;

    const before = client.frames.length;
    expect(await ok(client, 'session.interrupt', { sid, stopTasks: true })).toEqual({});
    expect(controlRequestsGiven(proc, 'interrupt')).toHaveLength(interruptsBefore);
    expect(controlRequestsGiven(proc, 'stop_task').slice(stopsBefore).map((r) => r.task_id)).toEqual([SEGMENT2_TASK]);
    const n = await waitForEvent(client, sid, isTaskNotification(SEGMENT2_TASK), { from: before });
    expect(n.msg.status).toBe('stopped');
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 停止时一并停掉后台任务 / 停止指令被拒绝', () => {
  test('两个在跑的后台任务，claude 拒绝了第一个任务的 stop_task（故障脚本 stop-task-rejected），以 stopTasks 为 true 调用 session.interrupt：claude 仍收到第二个任务的 stop_task；返回 CONTROL_FAILED、data.reason 为 rejected', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadFaultScript('stop-task-rejected') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    const arrivals = trackInputs(proc);
    await startTwoBackgroundTasks(client, sid);

    await controlFails(client, 'session.interrupt', { sid, stopTasks: true }, 'rejected', 5000, 'stop_task');

    const stops = controlLinesGiven(proc, 'stop_task');
    expect(stops).toHaveLength(2);
    expect(stops.map((s) => s.request.task_id).sort()).toEqual([...SEGMENT1_TASKS].sort());
    // 前提：第一条确实被拒绝了（故障脚本的拒绝回应已经吐给 SDK）
    const firstAnswer = proc.outputs.map((l) => JSON.parse(l)).find((o) => o.type === 'control_response' && o.response?.request_id === stops[0]!.request_id);
    expect(firstAnswer?.response?.subtype).toBe('error');
    // 第二条在第一条被拒绝之后才发
    expectAnsweredBefore(proc, arrivals, stops[0]!, stops[1]!);
    expectNoReplayErrors(agent);
  });
});

/** 订阅、跑一轮（断言这一轮结束前没休眠过）、等它因空闲休眠、等 claude 退出。 */
async function runUntilDormant(client: TestConnection, sid: string, seq: ReplaySpawnSequence): Promise<void> {
  await subscribe(client, sid, 0);
  await send(client, sid, 'remember 42');
  await waitForResults(client, sid, 1);
  expectAwakeThroughFirstTurn(client, sid, seq);
  await waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
  await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
}

describe('agent-session / 停止时一并停掉后台任务 / 休眠时停止', () => {
  test('对一个已休眠的会话以 stopTasks 为 true 调用 session.interrupt：返回 {}，会话仍为 dormant，没有启动 claude 进程', async () => {
    // idleMs 取 1000 毫秒的理由见 dormant.int.test.ts 文件头
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client);
    await runUntilDormant(client, sid, seq);

    expect(await ok(client, 'session.interrupt', { sid, stopTasks: true })).toEqual({});
    await sleep(200);
    expect((await getSession(client, sid)).state).toBe('dormant');
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
  });
});

describe('agent-session / 停止时一并停掉后台任务 / stopTasks 不是布尔值', () => {
  test('调用 session.interrupt、stopTasks 为字符串 yes：返回 BAD_REQUEST，不向 claude 发出任何请求', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('stop-tasks') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    await startTwoBackgroundTasks(client, sid);
    const given = proc.inputMessages.length;

    await fails(client, 'session.interrupt', { sid, stopTasks: 'yes' }, 'BAD_REQUEST');
    await sleep(200);
    expect(proc.inputMessages).toHaveLength(given);
    expect(controlRequestsGiven(proc).map((r) => r.subtype)).toEqual(['initialize']);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 列出会话 / 列出会话的设置', () => {
  test('用工作目录 D、模型 haiku、effort low 开 A，再把 A 切到 acceptEdits；不带参数开 B：A 的 cwd 是 D 的绝对路径、model haiku、effort low、permissionMode acceptEdits；B 的 cwd 是家目录、model 和 effort 为 null、permissionMode 为 auto', async () => {
    // A 用 controls（要先跑一轮、再按录制顺序 set_model → apply_flag_settings → set_permission_mode），B 用 single
    const { agent, client } = await setup(cleanups, { claude: [loadRecording('controls'), loadRecording('single')] });
    const dir = makeTempDir('stoplist');
    const a = await openSession(client, { cwd: dir, model: 'haiku', effort: 'low' });
    await subscribe(client, a, 0);
    await send(client, a);
    await waitForResults(client, a, 1);
    // 和开会话时相同的值：只为让回放的顺序对得上，不改变 A 的模型和 effort
    expect(await ok(client, 'session.setModel', { sid: a, model: 'haiku' })).toEqual({});
    expect(await ok(client, 'session.setEffort', { sid: a, effort: 'low' })).toEqual({});
    expect(await ok(client, 'session.setPermissionMode', { sid: a, mode: 'acceptEdits' })).toEqual({});
    const b = await openSession(client);

    const sa = await getSession(client, a);
    expect(sa).toMatchObject({ cwd: path.resolve(dir), model: 'haiku', effort: 'low', permissionMode: 'acceptEdits' });
    expect(path.isAbsolute(sa.cwd)).toBe(true);
    // 测试中转端没有注入家目录（startTestAgent 不传 homeDir 时中转端用 os.homedir()）
    const sb = await getSession(client, b);
    expect(sb).toMatchObject({ cwd: path.resolve(os.homedir()), model: null, effort: null, permissionMode: 'auto' });
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 列出会话 / 后台任务数', () => {
  test('一轮结束时 claude 还有一个后台任务在跑，调用 session.list：backgroundTasks 为 1；之后这个任务被停掉，再调用一次：为 0', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('background-stop') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run sleep 600 in the background');
    await waitForResults(client, sid, 1);
    // 前提：一轮结束时有一个在跑的后台任务
    const tasks = events(client, sid).filter(isBackgroundTasks).at(-1)!.msg.tasks;
    expect(tasks).toHaveLength(1);
    const taskId = tasks[0].task_id as string;

    expect((await getSession(client, sid)).backgroundTasks).toBe(1);

    // 录制顺序：先停一个不存在的任务 ID，再停真的那个
    expect(await ok(client, 'session.stopTask', { sid, taskId: 'deepsea-no-such-task' })).toEqual({});
    const from = client.frames.length;
    expect(await ok(client, 'session.stopTask', { sid, taskId })).toEqual({});
    expect((await waitForEvent(client, sid, isTaskNotification(taskId), { from })).msg.status).toBe('stopped');
    await waitForEvent(client, sid, isTaskCount(0), { from });

    expect((await getSession(client, sid)).backgroundTasks).toBe(0);
    expectNoReplayErrors(agent);
  });
});
