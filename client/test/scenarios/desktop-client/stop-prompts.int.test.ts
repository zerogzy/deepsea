// 场景测试（桥接集成层）：desktop-client「停止」的五个提示（p2-manager design.md 决策 17「停止的提示」，tasks.md 18.4）。
// 「回复进行中停止」（成功的那条）在 chat-turn.int.test.ts；提示的显示、停止按钮还在不在在界面层。
//
// 直接测 SessionBridge.stop() 的返回值（StopOutcome）和桥接发出的 ev：
// - 没成时 { ok: false, message: <规格原文>, stopped }；stopped 只在 CONTROL_FAILED、step 为 stop_task 时为 true（中断已成），
//   这时桥接照样发 stopped 收尾；其余情况这一轮照常进行，不发 stopped；
// - 每个用例先断言 session.interrupt 确实以要测的错误失败（前提），再断言桥接的处理。错误从包了一层的客户端上记下：
//   桥接用的客户端换成 recordingClient(c.client)，它把调用原样转给真正的 client-core，只记下 session.interrupt 的结果。
//
// 造数据（录制 stop-tasks：前台等待时另有两个后台任务，SDK 依次写入 interrupt → stop_task → stop_task）：
// - 中断没成功：基于 stop-tasks，把 interrupt 的成功回应换成 claude 拒绝的格式（replace control_error）。依据同
//   agent/test/scenarios/agent-session/stop-steps.int.test.ts 的 interruptRejected：真实 claude 总是回中断成功，拒绝的格式
//   取自录制 controls-reject 里 claude 对 setModel 的真实拒绝，error 的文字是编的。中转端回 CONTROL_FAILED
//   {reason:'rejected', step:'interrupt'}；
// - 有任务没停掉：基于 stop-tasks，在第一个 stop_task 的成功回应之前 hold（测试结束时放行），中转端的控制指令期限
//   controlTimeoutMs 设成 CONTROL_TIMEOUT_MS：中断照录制成功，两个 stop_task 都等满期限，中转端回 CONTROL_FAILED
//   {reason:'timeout', step:'stop_task'}（规格的 WHEN 原样）。依据：hold 只拉长 claude 回应的时间，内容不变；
//   stop_task 的期限由中转端的 controlTimeoutMs 决定（agent/src/sessions.ts control()）；
// - 停止时断线：在 interrupt 的回应之前 hold，中转端收到 session.interrupt 之后断开应用到管理端的连接（be.appLink 的
//   blackhole + dropAll），client-core 以 ClientError('disconnected') 让等着的请求失败；用例最后恢复连接；
// - 停止没有回应：同样在 interrupt 的回应之前 hold（中转端的 interruptTimeoutMs 用默认的 30 秒，期间不回应）。桥接给
//   session.interrupt 的期限按任务数放宽（stopTimeoutMs，几十秒），这里由 recordingClient 把这一个请求的期限换成
//   SHORT_RPC_TIMEOUT_MS，期限到时 client-core 照常以 ClientError('timeout') 失败——只缩短等待，不改"等满期限"这件事；
// - 其他（停止没有完成）：同样 hold 住 interrupt 的回应，中转端收到后断开它到管理端的 via 代理（be.agentLink 的
//   blackhole + dropAll，中转端和会话本身不停），管理端给等着的请求回 AGENT_OFFLINE（不是 CONTROL_FAILED，也不是断线、
//   超时）；用例最后恢复代理，等中转端重新上线。不用 be.agentOffline：关中转端会先关会话，中转端可能抢先回 SESSION_ENDED；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）。
import { expect, onTestFinished, test } from 'vitest';
import { ClientError, RpcCallError } from '../../../../packages/client-core/src/index.ts';
import type { DeepSeaClient } from '../../../../packages/client-core/src/index.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import type { StopOutcome } from '../../../src/main/session-bridge.ts';
import { BRIDGE_WAIT_MS, bridgeEnv, caseSid, evType, FAST_QUIET_MS } from './chat-bridge.ts';
import type { BridgeCase } from './chat-bridge.ts';
import { assistantBlocks, controlInputs, lineOf, recording, waitRpc } from './chat-recording.ts';

/** 中转端控制指令（stop_task）的期限：远小于 RPC 的等待期限，又足以和"立即返回"区分开。 */
const CONTROL_TIMEOUT_MS = 300;
/** "停止没有回应"里 session.interrupt 的期限（代替桥接按任务数放宽的几十秒）。 */
const SHORT_RPC_TIMEOUT_MS = 500;

const env = bridgeEnv({ backend: { controlTimeoutMs: CONTROL_TIMEOUT_MS } });

/** session.interrupt 的结果（recordingClient 记下的）。 */
type InterruptResult = { ok: true } | { ok: false; err: unknown };

/**
 * 包一层 client-core 的客户端：调用原样转给 client（其他属性和方法也都转给它），只记下 session.interrupt 的结果；
 * interruptTimeoutMs 给出时把 session.interrupt 的期限换成它。
 */
function recordingClient(client: DeepSeaClient, interruptTimeoutMs?: number): { client: DeepSeaClient; interrupts: InterruptResult[] } {
  const interrupts: InterruptResult[] = [];
  const call = (async (method: string, params: unknown, opts?: { timeoutMs?: number }) => {
    if (method !== 'session.interrupt') return (client.call as (m: string, p: unknown, o?: unknown) => Promise<unknown>)(method, params, opts);
    const o = interruptTimeoutMs === undefined ? opts : { ...opts, timeoutMs: interruptTimeoutMs };
    try {
      const r = await (client.call as (m: string, p: unknown, o?: unknown) => Promise<unknown>)(method, params, o);
      interrupts.push({ ok: true });
      return r;
    } catch (err) {
      interrupts.push({ ok: false, err });
      throw err;
    }
  }) as DeepSeaClient['call'];
  const wrapped = new Proxy(client, {
    get(target, prop) {
      if (prop === 'call') return call;
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { client: wrapped, interrupts };
}

/** 一个 hold：release 在用例结束时一定调用（回放的 until 不能 reject，也不能一直不完成）。 */
function holdGate(): { until: Promise<void>; release: () => void } {
  let release!: () => void;
  const until = new Promise<void>((r) => (release = r));
  onTestFinished(() => release());
  return { until, release };
}

/** 录制 stop-tasks 里 interrupt 的成功回应、第一个 stop_task 的成功回应所在的行。 */
function stopTasksLines(script: ReplayScript): { interruptResponse: number; firstStopTaskResponse: number } {
  const [interrupt] = controlInputs(script, 'interrupt');
  const [stopTask] = controlInputs(script, 'stop_task');
  expect(interrupt, 'stop-tasks 里有 interrupt').toBeDefined();
  expect(stopTask, 'stop-tasks 里有 stop_task').toBeDefined();
  return {
    interruptResponse: lineOf(script, (o) => o.type === 'control_response', interrupt!.fileLine),
    firstStopTaskResponse: lineOf(script, (o) => o.type === 'control_response', stopTask!.fileLine),
  };
}

/** 开一轮，等到前台的工具调用（回复进行中、两个后台任务在跑）；桥接用 recordingClient 包过的客户端。 */
async function inTurn(c: BridgeCase, script: ReplayScript, interruptTimeoutMs?: number): Promise<{ sid: string; interrupts: InterruptResult[] }> {
  const rec = recordingClient(c.client, interruptTimeoutMs);
  c.bridge.setClient(rec.client);
  const [interrupt] = controlInputs(script, 'interrupt');
  const foreground = assistantBlocks(script, 'tool_use')
    .filter((b) => b.fileLine < interrupt!.fileLine)
    .at(-1)!;
  await c.run();
  await c.waitEv((ev) => ev.type === 'tool' && ev.id === foreground.id, ' 前台的 tool');
  const sid = await caseSid(c);
  return { sid, interrupts: rec.interrupts };
}

/**
 * 停止，等它返回。规格要求失败以 StopOutcome 返回、不抛错；抛了错时记成 { threw }，好让前提的断言先做完，
 * 再由"结果等于某个 StopOutcome"的断言报出来。
 */
async function stopOutcome(c: BridgeCase): Promise<StopOutcome | { threw: unknown }> {
  try {
    return await c.bridge.stop(c.conv);
  } catch (threw) {
    return { threw };
  }
}

/** 等共用连接从 from 起出现某种状态（断线的用例用）。 */
async function waitClientStatus(from: number, type: string, what: string): Promise<void> {
  await expect.poll(() => (env.statuses.slice(from).some((s) => s.type === type) ? 'ok' : `连接还没有${what}`), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');
}

test('停止 / 中断没成功：CONTROL_FAILED、step 为 interrupt → "这一轮没能中断"，这一轮照常进行，不发 stopped', async () => {
  const script = recording('stop-tasks', (s) => [
    { kind: 'replace', line: stopTasksLines(s).interruptResponse, with: 'control_error', error: 'Interrupt could not be delivered', error_code: 'rejected' },
  ]);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const { sid, interrupts } = await inTurn(c, script);

  const outcome = await stopOutcome(c);
  // 前提：中转端回的是 CONTROL_FAILED {reason:'rejected', step:'interrupt'}
  expect(await waitRpc(c.rpcs, 'session.interrupt', BRIDGE_WAIT_MS)).toEqual({ sid, stopTasks: true });
  expect(interrupts).toHaveLength(1);
  const r = interrupts[0]!;
  expect(r.ok).toBe(false);
  expect((r as { err: unknown }).err).toBeInstanceOf(RpcCallError);
  expect((r as { err: RpcCallError }).err.code).toBe('CONTROL_FAILED');
  expect((r as { err: RpcCallError }).err.data).toEqual({ reason: 'rejected', step: 'interrupt' });

  expect(outcome).toEqual({ ok: false, message: '这一轮没能中断', stopped: false });
  // 这一轮照常进行：桥接没有发 stopped
  expect(c.evs().filter(evType('stopped'))).toEqual([]);
});

test('停止 / 有任务没停掉：CONTROL_FAILED、step 为 stop_task → "有后台任务没能停掉"，中断已成，按已停止收尾（发 stopped）', async () => {
  const gate = holdGate();
  const script = recording('stop-tasks', (s) => [{ kind: 'hold', beforeLine: stopTasksLines(s).firstStopTaskResponse, until: gate.until }]);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const { sid, interrupts } = await inTurn(c, script);

  const outcome = await stopOutcome(c);
  // 前提：中断照录制成功，stop_task 等满中转端的期限，中转端回 CONTROL_FAILED {reason:'timeout', step:'stop_task'}
  expect(await waitRpc(c.rpcs, 'session.interrupt', BRIDGE_WAIT_MS)).toEqual({ sid, stopTasks: true });
  expect(interrupts).toHaveLength(1);
  const r = interrupts[0]!;
  expect(r.ok).toBe(false);
  expect((r as { err: unknown }).err).toBeInstanceOf(RpcCallError);
  expect((r as { err: RpcCallError }).err.code).toBe('CONTROL_FAILED');
  expect((r as { err: RpcCallError }).err.data).toEqual({ reason: 'timeout', step: 'stop_task' });

  expect(outcome).toEqual({ ok: false, message: '有后台任务没能停掉', stopped: true });
  // 中断已成：桥接照样发 stopped 收尾，只发一次
  await c.waitEv(evType('stopped'), ' stopped');
  expect(c.evs().filter(evType('stopped'))).toHaveLength(1);
  gate.release();
});

test('停止 / 停止时断线：回应之前应用和管理端的连接断开 → "连接断了，停止没有完成"，不发 stopped', async () => {
  const gate = holdGate();
  const script = recording('stop-tasks', (s) => [{ kind: 'hold', beforeLine: stopTasksLines(s).interruptResponse, until: gate.until }]);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const { sid, interrupts } = await inTurn(c, script);
  const from = env.statuses.length;
  onTestFinished(async () => {
    // 恢复连接，后面的用例照常用同一个连接
    c.be.appLink.restore();
    c.be.appLink.dropAll();
    await c.client.waitConnected(BRIDGE_WAIT_MS);
  });

  const stopping = stopOutcome(c);
  // 中转端已经收到 session.interrupt，回应被 hold 住；这时断开
  expect(await waitRpc(c.rpcs, 'session.interrupt', BRIDGE_WAIT_MS)).toEqual({ sid, stopTasks: true });
  expect(interrupts).toEqual([]);
  c.be.appLink.blackhole();
  c.be.appLink.dropAll();
  await waitClientStatus(from, 'disconnected', '断开');
  const outcome = await stopping;
  // 前提：等着的请求以 ClientError('disconnected') 失败
  expect(interrupts).toHaveLength(1);
  const r = interrupts[0]!;
  expect(r.ok).toBe(false);
  expect((r as { err: unknown }).err).toBeInstanceOf(ClientError);
  expect((r as { err: ClientError }).err.kind).toBe('disconnected');

  expect(outcome).toEqual({ ok: false, message: '连接断了，停止没有完成', stopped: false });
  expect(c.evs().filter(evType('stopped'))).toEqual([]);
  gate.release();
});

test('停止 / 停止没有回应：session.interrupt 等满这次请求的期限 → "VM 没有回应，停止没有完成"，不发 stopped', async () => {
  const gate = holdGate();
  const script = recording('stop-tasks', (s) => [{ kind: 'hold', beforeLine: stopTasksLines(s).interruptResponse, until: gate.until }]);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const { sid, interrupts } = await inTurn(c, script, SHORT_RPC_TIMEOUT_MS);

  const outcome = await stopOutcome(c);
  expect(await waitRpc(c.rpcs, 'session.interrupt', BRIDGE_WAIT_MS)).toEqual({ sid, stopTasks: true });
  // 前提：请求以 ClientError('timeout') 失败
  expect(interrupts).toHaveLength(1);
  const r = interrupts[0]!;
  expect(r.ok).toBe(false);
  expect((r as { err: unknown }).err).toBeInstanceOf(ClientError);
  expect((r as { err: ClientError }).err.kind).toBe('timeout');

  expect(outcome).toEqual({ ok: false, message: 'VM 没有回应，停止没有完成', stopped: false });
  expect(c.evs().filter(evType('stopped'))).toEqual([]);
  gate.release();
});

test('停止 / 其他错误：等回应时中转端掉线，管理端回 AGENT_OFFLINE → "停止没有完成"，不发 stopped', async () => {
  const gate = holdGate();
  const script = recording('stop-tasks', (s) => [{ kind: 'hold', beforeLine: stopTasksLines(s).interruptResponse, until: gate.until }]);
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const { sid, interrupts } = await inTurn(c, script);
  const vmId = c.be.vmId!;
  const onlineCount = (): number => c.be.manager.logs().filter((e) => e.event === 'agent_online' && e.agentId === vmId).length;
  const onlineBefore = onlineCount();
  onTestFinished(async () => {
    // 恢复中转端的连接，等管理端重新登记它上线，后面的用例照常用
    c.be.agentLink.restore();
    c.be.agentLink.dropAll();
    await expect.poll(() => (onlineCount() > onlineBefore ? 'ok' : '中转端还没重新上线'), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');
  });

  const stopping = stopOutcome(c);
  expect(await waitRpc(c.rpcs, 'session.interrupt', BRIDGE_WAIT_MS)).toEqual({ sid, stopTasks: true });
  expect(interrupts).toEqual([]);
  // interrupt 的回应仍被 hold 住（用例结束时才放行）：中转端没回应之前，断开它到管理端的连接（中转端和会话本身不停）
  c.be.agentLink.blackhole();
  c.be.agentLink.dropAll();
  const outcome = await stopping;
  // 前提：请求以 RPC 错误 AGENT_OFFLINE 失败（不是 CONTROL_FAILED，也不是断线、超时）
  expect(interrupts).toHaveLength(1);
  const r = interrupts[0]!;
  expect(r.ok).toBe(false);
  expect((r as { err: unknown }).err).toBeInstanceOf(RpcCallError);
  expect((r as { err: RpcCallError }).err.code).toBe('AGENT_OFFLINE');

  expect(outcome).toEqual({ ok: false, message: '停止没有完成', stopped: false });
  expect(c.evs().filter(evType('stopped'))).toEqual([]);
});
