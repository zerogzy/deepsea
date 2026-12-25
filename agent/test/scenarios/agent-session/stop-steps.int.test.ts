// 场景测试：agent-session「停止时一并停掉后台任务」里 p2-manager 新加的三个场景（中断被拒绝、中断超时、
// 不带 stopTasks 时中断失败），以及「停止指令被拒绝」新加的 data.step 断言。
// 依据：openspec/changes/p2-manager/specs/agent-session/spec.md「停止时一并停掉后台任务」；
// design.md 决策 15「停止（A2、F2）」：中断失败记 {reason, step:'interrupt'} 不抛出，stopTasks 为真时照样停全部后台任务，
// 停任务的第一个失败记 {reason, step:'stop_task'}，有失败就回 CONTROL_FAILED、data 取第一个失败；只有 session.interrupt 带 step。
// 接口：@deepsea/protocol 的 ControlFailedData（可省略的 step）、MethodSpec['session.interrupt']（stopTasks）；
// AgentOptions.interruptTimeoutMs（TestAgent 透传，中断等 claude 回应的期限）。
//
// 录制和写入顺序（packages/test-kit/recordings/README.md「SDK 依次写入」，回放只比 type 和控制请求的 subtype）：
// - stop-tasks：initialize → user → interrupt → stop_task → stop_task → …。claude 后台跑 sleep 600（btza68k3r）、
//   sleep 601（btlvcc6h2），前台还在等时停在 interrupt 之前（录制第 75 行 background_tasks_changed 带这两个任务）；
//   第 96 行是 interrupt 的成功回应，第 105、110 行是两个 stop_task 的成功回应。
//   规格写的是"另有一个后台任务在跑"，录制里回复进行中时有两个；这里断言每个在跑的任务都收到了 stop_task，覆盖"这个任务"。
// - 中断被拒绝（interruptRejected，在代码里基于 stop-tasks 构造）：claude 拒绝中断在真实环境里触发不了（中断总是回成功），
//   所以照故障脚本 control-rejected 的做法，把第 96 行 interrupt 的成功回应换成 claude 拒绝的格式（replace control_error，
//   格式取自录制 controls-reject 第 19 行 claude 2.1.330 对 setModel 的真实拒绝；error 的文字是编的）。
//   现有故障脚本 control-rejected 只拒绝 controls 录制里的 set_model，不能用来拒绝中断。
//   拒绝之后的输出（这一轮的 result、两个 stop_task 的回应）照录制回放，这里不断言这一轮怎样结束。
// - 中断超时（interruptHeld，基于 stop-tasks）：在第 96 行之前 hold，测试放行（第一条 stop_task 到达模拟 claude 时，
//   或者清理时）。回放按顺序吐出，hold 期间 stop_task 的回应也排在后面，所以放行放在第一条 stop_task 到达时：
//   中断等满 interruptTimeoutMs 之后才发 stop_task，那时放行，迟到的中断回应和 stop_task 的回应照录制吐出。
// - 故障脚本 stop-task-rejected：基于 stop-tasks，第一个 stop_task 的回应（第 105 行）换成拒绝。
//
// "每条控制请求等 claude 回应后再发下一条"：在模拟 claude 的 stdin 上记下每一行到达时它已经吐出了几行
// （做法同 stop-and-list.int.test.ts，那里的辅助函数没有导出，这里照抄一份）。
import { afterEach, describe, expect, test } from 'vitest';
import { loadFaultScript, loadRecording, withFaults } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayProcess, ReplayScript, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  controlFails,
  controlRequestsGiven,
  events,
  expectNoReplayErrors,
  getSession,
  isBackgroundTasks,
  isResult,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForEvent,
} from '../session-helpers.ts';
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** stop-tasks 第一段的两个后台任务（录制第 75 行）。 */
const SEGMENT1_TASKS = ['btza68k3r', 'btlvcc6h2'];
/** stop-tasks 里 interrupt 的成功回应所在的行。 */
const INTERRUPT_RESPONSE_LINE = 96;
/** 中断超时用例里中转端等中断回应的期限：远小于 RPC 的等待期限（5000 毫秒），又足以和"立即返回"区分开。 */
const INTERRUPT_TIMEOUT_MS = 300;

/** 基于 stop-tasks：claude 拒绝中断（依据见文件头）。 */
function interruptRejected(): ReplayScript {
  return withFaults(
    loadRecording('stop-tasks'),
    [{ kind: 'replace', line: INTERRUPT_RESPONSE_LINE, with: 'control_error', error: 'Interrupt could not be delivered', error_code: 'rejected' }],
    'interrupt-rejected（基于 stop-tasks）',
  );
}

/** 基于 stop-tasks：claude 对中断不回应，直到 release 被调用（依据见文件头）。 */
function interruptHeld(): { script: ReplayScript; release: () => void } {
  let release!: () => void;
  const until = new Promise<void>((r) => (release = r));
  const script = withFaults(loadRecording('stop-tasks'), [{ kind: 'hold', beforeLine: INTERRUPT_RESPONSE_LINE, until }], 'interrupt-held（基于 stop-tasks）');
  return { script, release };
}

/** 一次 background_tasks_changed，任务数为 n。 */
function isTaskCount(n: number): (e: Ev) => boolean {
  return (e) => isBackgroundTasks(e) && Array.isArray(e.msg.tasks) && e.msg.tasks.length === n;
}

interface InputArrival {
  input: Record<string, any> | undefined;
  /** 这一行到达时，模拟 claude 已经吐出的行数（proc.outputs 的长度）。 */
  outputCount: number;
  /** 这一行到达的时刻（Date.now()）。 */
  at: number;
}

/**
 * 开始记录模拟 claude 收到的每一行到达时它已经吐出了几行、什么时刻到达。回放自己的 stdin 监听先注册（构造时），
 * 这里的回调运行时这一块数据里的行已经进了 proc.inputMessages。onLine 在每一行记下之后调用。
 */
function trackInputs(proc: ReplayProcess, onLine?: (a: InputArrival) => void): InputArrival[] {
  const seen: InputArrival[] = [];
  proc.stdin.on('data', () => {
    while (seen.length < proc.inputMessages.length) {
      const a = { input: proc.inputMessages[seen.length], outputCount: proc.outputs.length, at: Date.now() };
      seen.push(a);
      onLine?.(a);
    }
  });
  return seen;
}

/** 模拟 claude 收到的控制请求（整行，含 request_id），按写入顺序。 */
function controlLinesGiven(proc: ReplayProcess, subtype?: string): Array<Record<string, any>> {
  return proc.inputMessages.filter(
    (m): m is Record<string, any> => m?.type === 'control_request' && (subtype === undefined || m?.request?.subtype === subtype),
  );
}

/** 模拟 claude 在前 count 行输出里对 request 的 control_response（没有时为 undefined）。 */
function answerTo(proc: ReplayProcess, request: Record<string, any>, count = proc.outputs.length): Record<string, any> | undefined {
  return proc.outputs
    .slice(0, count)
    .map((l) => JSON.parse(l))
    .find((o) => o.type === 'control_response' && o.response?.request_id === request.request_id);
}

/** 断言 later 这条控制请求到达时，earlier 这条控制请求的 control_response 已经吐给了 SDK。 */
function expectAnsweredBefore(proc: ReplayProcess, arrivals: InputArrival[], earlier: Record<string, any>, later: Record<string, any>): void {
  const at = arrivals.find((a) => a.input === later);
  expect(at, 'arrival of the later control request was not tracked').toBeDefined();
  expect(answerTo(proc, earlier, at!.outputCount), `${later.request?.subtype} was sent before claude answered the previous ${earlier.request?.subtype}`).toBeDefined();
}

/** stop-tasks 第一段：订阅、发消息，等 claude 报告两个在跑的后台任务（回复还停在 interrupt 之前）。 */
async function startTwoBackgroundTasks(client: TestConnection, sid: string): Promise<void> {
  await subscribe(client, sid, 0);
  await send(client, sid, 'run sleep 600 and sleep 601 in the background, then wait 30 seconds');
  const tasks = (await waitForEvent(client, sid, isTaskCount(2))).msg.tasks;
  // 前提：两个任务就是录制里的那两个，这一轮还没结束（claude 正在回复）
  expect(tasks.map((t: any) => t.task_id)).toEqual(SEGMENT1_TASKS);
  expect(events(client, sid).some(isResult)).toBe(false);
  expect((await getSession(client, sid)).state).toBe('running');
}

describe('agent-session / 停止时一并停掉后台任务 / 中断被拒绝', () => {
  test('claude 正在回复、另有后台任务在跑，claude 拒绝了中断请求，以 stopTasks 为 true 调用 session.interrupt：claude 仍收到每个任务的 stop_task；返回 CONTROL_FAILED，data 正好是 {reason: rejected, step: interrupt}', async () => {
    const { agent, client } = await setup(cleanups, { claude: interruptRejected() });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    const arrivals = trackInputs(proc);
    await startTwoBackgroundTasks(client, sid);

    await controlFails(client, 'session.interrupt', { sid, stopTasks: true }, 'rejected', 5000, 'interrupt');

    // 前提：中断请求确实发了，并且 claude 回的是拒绝
    const interrupts = controlLinesGiven(proc, 'interrupt');
    expect(interrupts).toHaveLength(1);
    expect(answerTo(proc, interrupts[0]!)?.response?.subtype).toBe('error');

    // 中断被拒绝之后，照样依次停掉每个在跑的任务
    expect(controlRequestsGiven(proc).map((r) => r.subtype)).toEqual(['initialize', 'interrupt', 'stop_task', 'stop_task']);
    const stops = controlLinesGiven(proc, 'stop_task');
    expect(stops.map((s) => s.request.task_id).sort()).toEqual([...SEGMENT1_TASKS].sort());
    // stop_task 在中断的拒绝回应之后才发，第二条在第一条的回应之后才发
    expectAnsweredBefore(proc, arrivals, interrupts[0]!, stops[0]!);
    expectAnsweredBefore(proc, arrivals, stops[0]!, stops[1]!);
    // 两个 stop_task 本身都成功了：失败只有中断这一步
    for (const s of stops) expect(answerTo(proc, s)?.response?.subtype).toBe('success');
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 停止时一并停掉后台任务 / 中断超时', () => {
  test('claude 正在回复、另有后台任务在跑，claude 对中断请求一直不回应，以 stopTasks 为 true 调用 session.interrupt：中断等满超时后 claude 仍收到 stop_task；不早于超时返回 CONTROL_FAILED，data 正好是 {reason: timeout, step: interrupt}', async () => {
    const { script, release } = interruptHeld();
    const { agent, client } = await setup(cleanups, { claude: script, interruptTimeoutMs: INTERRUPT_TIMEOUT_MS });
    // 后登记的先清理：关中转端之前先放行，回放能照常结束
    cleanups.add(release);
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    /** 第一条 stop_task 到达时，中断有没有已经被回应（应当没有：hold 住了）。 */
    let interruptAnsweredAtFirstStop: boolean | undefined;
    const arrivals = trackInputs(proc, (a) => {
      if (a.input?.type !== 'control_request' || a.input.request?.subtype !== 'stop_task' || interruptAnsweredAtFirstStop !== undefined) return;
      const interrupt = controlLinesGiven(proc, 'interrupt')[0];
      interruptAnsweredAtFirstStop = interrupt !== undefined && answerTo(proc, interrupt, a.outputCount) !== undefined;
      // 中断已经超时，放行：迟到的中断回应和 stop_task 的回应照录制吐出
      release();
    });
    await startTwoBackgroundTasks(client, sid);

    const startedAt = Date.now(); // 中转端收到这个请求一定晚于这个时刻
    await controlFails(client, 'session.interrupt', { sid, stopTasks: true }, 'timeout', 5000, 'interrupt');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(INTERRUPT_TIMEOUT_MS);

    // 前提：中断请求确实发给了 claude，第一条 stop_task 到达时 claude 还没回应中断
    expect(controlLinesGiven(proc, 'interrupt')).toHaveLength(1);
    expect(interruptAnsweredAtFirstStop).toBe(false);

    // 中断等满超时之后，照样停掉每个在跑的任务
    expect(controlRequestsGiven(proc).map((r) => r.subtype)).toEqual(['initialize', 'interrupt', 'stop_task', 'stop_task']);
    const stops = controlLinesGiven(proc, 'stop_task');
    expect(stops.map((s) => s.request.task_id).sort()).toEqual([...SEGMENT1_TASKS].sort());
    const firstStop = arrivals.find((a) => a.input === stops[0]);
    expect(firstStop, 'arrival of the first stop_task was not tracked').toBeDefined();
    expect(firstStop!.at - startedAt).toBeGreaterThanOrEqual(INTERRUPT_TIMEOUT_MS);
    expectAnsweredBefore(proc, arrivals, stops[0]!, stops[1]!);
    // 两个 stop_task 本身都成功了：失败只有中断这一步
    for (const s of stops) expect(answerTo(proc, s)?.response?.subtype).toBe('success');
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 停止时一并停掉后台任务 / 不带 stopTasks 时中断失败', () => {
  test('claude 正在回复、另有后台任务在跑，claude 拒绝了中断请求，调用 session.interrupt 时没带 stopTasks：claude 没有收到 stop_task；返回 CONTROL_FAILED，data 正好是 {reason: rejected, step: interrupt}', async () => {
    const { agent, client } = await setup(cleanups, { claude: interruptRejected() });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    await startTwoBackgroundTasks(client, sid);

    await controlFails(client, 'session.interrupt', { sid }, 'rejected', 5000, 'interrupt');

    // 前提：中断请求确实发了，并且 claude 回的是拒绝
    const interrupts = controlLinesGiven(proc, 'interrupt');
    expect(interrupts).toHaveLength(1);
    expect(answerTo(proc, interrupts[0]!)?.response?.subtype).toBe('error');

    // 没有 stop_task：返回时没有，之后也没有补发
    expect(controlRequestsGiven(proc, 'stop_task')).toEqual([]);
    await sleep(200);
    expect(controlRequestsGiven(proc).map((r) => r.subtype)).toEqual(['initialize', 'interrupt']);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 停止时一并停掉后台任务 / 停止指令被拒绝', () => {
  test('两个在跑的后台任务，claude 拒绝了第一个任务的 stop_task（故障脚本 stop-task-rejected），以 stopTasks 为 true 调用 session.interrupt：claude 仍收到第二个任务的 stop_task；返回 CONTROL_FAILED，data 正好是 {reason: rejected, step: stop_task}', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadFaultScript('stop-task-rejected') });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    const proc = agent.claudes[0]!;
    const arrivals = trackInputs(proc);
    await startTwoBackgroundTasks(client, sid);

    await controlFails(client, 'session.interrupt', { sid, stopTasks: true }, 'rejected', 5000, 'stop_task');

    // 前提：中断本身成功了，第一条 stop_task 确实被拒绝了
    const interrupts = controlLinesGiven(proc, 'interrupt');
    expect(interrupts).toHaveLength(1);
    expect(answerTo(proc, interrupts[0]!)?.response?.subtype).toBe('success');
    const stops = controlLinesGiven(proc, 'stop_task');
    expect(stops).toHaveLength(2);
    expect(stops.map((s) => s.request.task_id).sort()).toEqual([...SEGMENT1_TASKS].sort());
    expect(answerTo(proc, stops[0]!)?.response?.subtype).toBe('error');
    // 第二条在第一条被拒绝之后才发
    expectAnsweredBefore(proc, arrivals, stops[0]!, stops[1]!);
    expectNoReplayErrors(agent);
  });
});
