// 场景测试：session-control 里和休眠有关的场景：停止后台任务 / 会话已休眠；休眠时的设置保留到下次接上
// （休眠时切模型、接上时沿用休眠前的设置、批准计划切换的模式在接上时沿用）。
// 依据：openspec/changes/p1a-session-interaction/specs/session-control/spec.md；design.md 决策 5（唤醒时带会话当前的
// model、effort、permissionMode；设置的来源包括 claude 报告的权限模式；休眠时只更新记录）、决策 7（stopTask 休眠时
// CONTROL_FAILED / no_process）、决策 11（createReplaySpawnSequence 断言第二次启动的参数）。
// 接口：AgentOptions.reclaim（TestAgent 透传）。SDK 0.3.330 把选项写成 --model=<值>、--effort=<值>、
// --permission-mode=<值>、--resume=<值>，argValue 两种写法都认。
//
// 休眠靠把 reclaim.idleMs 配短触发（规格 session-idle-reclaim）。会话刚打开、还没发第一条消息时按规格就是空闲的，
// 满 idleMs 就会休眠；idleMs 太短时负载一高，open → subscribe → send 的空档就会超过它，会话在第一条消息之前
// 就休眠，之后的启动次数和参数都对不上。所以 idleMs 取 1000 毫秒，比这段空档（几个本机 RPC）大得多，
// 并在第一轮结束后用 expectAwakeThroughFirstTurn 显式断言前提。
//
// 录制的选择（回放只比输入的类型和控制请求的 subtype，不比启动参数，也不比用户消息正文）：
// - 第二次启动都用 resume-2（以 resume 接上再跑一轮）。它录制时的启动参数是 --model=haiku、--permission-mode=default，
//   和这里断言的参数不同；回放不看这些，断言针对的是中转端这次实际交给 SDK 的参数。resume-2 吐出的 init 消息里
//   的 model / permissionMode 是录制时的值，测试不断言它们。
// - 「接上时沿用休眠前的设置」要在休眠前成功切换 effort 和权限模式、不切模型。controls 录制里这两步之前还有一次
//   set_model（回放按顺序比对，不能跳过），所以从 controls 去掉 set_model 这一来一回，见 controlsWithoutSetModel。
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayScript, ReplaySpawnSequence, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  answer,
  claudeSessionIdOf,
  controlFails,
  events,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  getSession,
  isDormant,
  isResult,
  ok,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForControlRequest,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const IDLE_MS = 1000;

/** 订阅、跑完第一轮，断言这一轮结束前没休眠过、只启动过一次 claude。 */
async function firstTurn(client: TestConnection, sid: string, seq: ReplaySpawnSequence, text = 'remember 42'): Promise<void> {
  await subscribe(client, sid, 0);
  await send(client, sid, text);
  await waitForResults(client, sid, 1);
  expectAwakeThroughFirstTurn(client, sid, seq);
}

/** 等会话因空闲休眠、第一个 claude 进程退出。 */
async function untilDormant(client: TestConnection, sid: string, seq: ReplaySpawnSequence): Promise<void> {
  await waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
  await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'first claude exit');
}

/** 给休眠的会话发一条消息，等接上后的这一轮结束，断言 claude 正好启动了第二次，返回第二次启动的参数。 */
async function wakeWithMessage(client: TestConnection, sid: string, seq: ReplaySpawnSequence): Promise<string[]> {
  const from = client.frames.length;
  await send(client, sid, 'what number?');
  await waitForResults(client, sid, 1, { from });
  expect(events(client, sid, from).filter(isResult)[0]!.msg.subtype).toBe('success');
  expect(seq.spawns).toHaveLength(2);
  expect(argValue(seq.spawns[1]!.args, '--resume')).toBe(claudeSessionIdOf(sid));
  return seq.spawns[1]!.args;
}

/** 断言休眠时调用控制指令之后，会话仍为 dormant，没有再启动 claude。 */
async function expectStillDormant(client: TestConnection, sid: string, seq: ReplaySpawnSequence): Promise<void> {
  await sleep(200);
  expect((await getSession(client, sid)).state).toBe('dormant');
  expect(seq.spawns).toHaveLength(1);
}

/**
 * controls 去掉 set_model 这一来一回：set_model 请求（in）、claude 回显的 "Set model to sonnet" 用户消息和
 * set_model 的成功回应（out）。依据：这三行只由 set_model 触发、只和它有关；之后的 apply_flag_settings、
 * set_permission_mode 各自独立，回应按 request_id 对应，不依赖前面切过模型。剩下的仍是真实录制的原样内容。
 */
function controlsWithoutSetModel(): ReplayScript {
  const base = loadRecording('controls');
  const drop = new Set<number>();
  const setModelIn = base.lines.find((l) => l.dir === 'in' && JSON.parse(l.line).request?.subtype === 'set_model')!;
  const requestId = JSON.parse(setModelIn.line).request_id as string;
  drop.add(setModelIn.fileLine);
  for (const l of base.lines) {
    if (l.dir !== 'out') continue;
    const o = JSON.parse(l.line);
    if (o.type === 'control_response' && o.response?.request_id === requestId) drop.add(l.fileLine);
    if (o.type === 'user' && o.isReplay === true && String(o.message?.content).includes('Set model to')) drop.add(l.fileLine);
  }
  // 前提：正好去掉这三行
  expect(drop.size).toBe(3);
  return { ...base, name: 'controls-without-set-model', lines: base.lines.filter((l) => !drop.has(l.fileLine)) };
}

describe('session-control / 停止后台任务 / 会话已休眠', () => {
  test('对已休眠的会话调用 session.stopTask：返回 CONTROL_FAILED、data.reason 为 no_process；会话仍为 dormant，没有启动 claude 进程', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client);
    await firstTurn(client, sid, seq);
    await untilDormant(client, sid, seq);

    await controlFails(client, 'session.stopTask', { sid, taskId: 'deepsea-test-task' }, 'no_process');
    await expectStillDormant(client, sid, seq);
    expect(seq.errors).toEqual([]);
  });
});

describe('session-control / 休眠时的设置保留到下次接上 / 休眠时切模型', () => {
  test('对已休眠的会话调用 session.setModel、model 为 sonnet：返回 {}，这时没有启动 claude；之后发消息，新的 claude 进程以 --model=sonnet 启动', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client, { model: 'haiku' });
    await firstTurn(client, sid, seq);
    await untilDormant(client, sid, seq);

    expect(await ok(client, 'session.setModel', { sid, model: 'sonnet' })).toEqual({});
    await expectStillDormant(client, sid, seq);

    const args = await wakeWithMessage(client, sid, seq);
    expect(argValue(args, '--model')).toBe('sonnet');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 休眠时的设置保留到下次接上 / 接上时沿用休眠前的设置', () => {
  test('以模型 haiku 打开，成功切换到 effort low 和权限模式 acceptEdits，再休眠，然后收到一条消息：新的 claude 进程以 haiku、low、acceptEdits 启动', async () => {
    const seq = createReplaySpawnSequence([controlsWithoutSetModel(), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client, { model: 'haiku' });
    await firstTurn(client, sid, seq);

    expect(await ok(client, 'session.setEffort', { sid, effort: 'low' })).toEqual({});
    expect(await ok(client, 'session.setPermissionMode', { sid, mode: 'acceptEdits' })).toEqual({});
    await untilDormant(client, sid, seq);

    const args = await wakeWithMessage(client, sid, seq);
    expect(argValue(args, '--model')).toBe('haiku');
    expect(argValue(args, '--effort')).toBe('low');
    expect(argValue(args, '--permission-mode')).toBe('acceptEdits');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-control / 休眠时的设置保留到下次接上 / 批准计划切换的模式在接上时沿用', () => {
  test('以 plan 模式打开，批准计划时以 updatedPermissions 切换到 acceptEdits，claude 报告了新模式，之后休眠，然后收到一条消息：新的 claude 进程以 --permission-mode=acceptEdits 启动', async () => {
    const seq = createReplaySpawnSequence([loadRecording('plan-approve'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client, { permissionMode: 'plan' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'make a plan');
    const req = await waitForControlRequest(client, sid);
    const updatedPermissions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];
    const res = await answer(client, sid, req.msg.request_id, { behavior: 'allow', updatedPermissions });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    // 前提：claude 报告了新的权限模式
    expect(events(client, sid).some((e) => e.msg?.type === 'system' && e.msg?.permissionMode === 'acceptEdits')).toBe(true);
    // 前提：第一次启动是 plan 模式
    expect(argValue(seq.spawns[0]!.args, '--permission-mode')).toBe('plan');
    await untilDormant(client, sid, seq);

    const args = await wakeWithMessage(client, sid, seq);
    expect(argValue(args, '--permission-mode')).toBe('acceptEdits');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
