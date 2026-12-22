// 场景测试：cli-client / 断线自动重连并补发
// 依据：specs/cli-client/spec.md、specs/session-event-stream/spec.md（按序号订阅、STREAM_GAP）、
// specs/gateway-routing/spec.md（中转端离线时明确告知客户端）；design.md 决策 9、14；
// 「收到事件丢失的通知」：subscription_lost 按 STREAM_GAP 同样处理（client-core 的 onGap，提示和 STREAM_GAP 相同）；
// 接口 packages/cli/src/main.ts 文件头（断线、重连、事件丢失、中转端离线和恢复的提示文字）、
// packages/client-core/src/client.ts（重连后以 lastSeq 重新订阅；STREAM_GAP 时从 oldestSeq - 1 接着订阅）、
// agent/src/agent.ts（与管理端断开时取消全部订阅，所以恢复后必须由客户端重新订阅才能再收到事件）。
//
// 断线的做法：
// - 使用端和管理端之间断线：gw.restart(downMs)，管理端关掉所有连接、停一段时间再起来（中转端也会断开并自动重连）。
// - 中转端离线：中转端经 TCP 代理连网关，proxy.dropAll()；使用端和管理端的连接不受影响。
// CLI 的重连退避用默认值（从 1 秒起，抖动 ±20%），各个等待时间按此留出余量。
//
// 故障注入（在真实录制基础上修改，只改时间，不改任何消息内容）：在录制的某一行之前加延迟，让断线落在回复中途，
// 并让这一轮剩下的输出产生在断线期间。依据：真实 claude 的流式增量、完整消息、result 之间本来就有间隔
// （single 录制第 10 行增量到第 11 行完整消息 7 ms，到第 16 行 result 约 46 ms；第 8 行 message_start 之前约 865 ms），
// 回放默认不等待，断线来不及落在中途。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, withFaults } from '../../../../test-kit/src/index.ts';
import {
  Cleanups,
  call,
  CLIENT,
  emitted,
  END_MARK,
  eventMessages,
  expectNoReplayErrors,
  isTextDelta,
  outLine,
  received,
  runCli,
  setup,
  sleep,
  turnOutput,
  turnTexts,
  waitUntil,
} from './helpers.ts';
import { fakeAgentEnv, msgs, reply, request } from '../../fake-agent.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const DISCONNECTED = 'moor: disconnected, reconnecting';
const RECONNECTED = 'moor: reconnected';

/** 第一次出现的下标（不存在时为 -1）。 */
const lineIndex = (lines: string[], line: string): number => lines.indexOf(line);

describe('cli-client / 断线自动重连并补发 / 回复过程中断线', () => {
  test('文字显示出来之后断线，剩下的输出产生在断线期间：提示断线和重连，恢复后接着显示；整轮文字没有重复也没有缺失', async () => {
    const base = loadRecording('single');
    const [text] = turnTexts(base);
    const assistantLine = outLine(base, (m) => m.type === 'assistant');
    const script = withFaults(base, [{ kind: 'delay', beforeLine: assistantLine, ms: 300 }]);
    const { gw, agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionId();
    cli.writeLine('hello');

    // 回复到一半：文字已显示，完整消息和 result 还没产生
    await cli.waitStdout((s) => s.includes(text!), 5000, 'reply text');
    const proc = agent.claudes[0]!;
    expect(emitted(proc, (m) => m.type === 'assistant')).toBe(false);
    expect(cli.stdout).not.toContain(END_MARK);

    // 管理端断开 800 ms：这一轮剩下的输出在这期间产生
    await gw.restart(800);
    expect(emitted(proc, (m) => m.type === 'result')).toBe(true);

    await cli.waitStderrLine(DISCONNECTED, 5000);
    await cli.waitStderrLine(RECONNECTED, 10_000);
    await cli.waitStdout((s) => s.includes(END_MARK), 10_000, 'end mark after reconnect');
    await sleep(300);

    const lines = cli.stderrLines();
    expect(lineIndex(lines, DISCONNECTED)).toBeLessThan(lineIndex(lines, RECONNECTED));
    // 这一轮的文字正好一次，后面是结束标记
    expect(cli.stdout).toBe(turnOutput(text!));
    expect(cli.running).toBe(true);
    expectNoReplayErrors(agent);
  }, 30_000);

  test('还没显示任何文字时断线，整轮回复都产生在断线期间：恢复后补发，文字正好显示一次', async () => {
    const base = loadRecording('single');
    const [text] = turnTexts(base);
    const deltaLine = outLine(base, isTextDelta);
    const script = withFaults(base, [{ kind: 'delay', beforeLine: deltaLine, ms: 300 }]);
    const { gw, agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionId();
    cli.writeLine('hello');

    // 消息已经到了 claude，回复的文字还没产生
    await waitUntil(() => agent.claudes.length === 1 && received(agent.claudes[0]!, (m) => m.type === 'user'), 5000, 'message reaches claude');
    const proc = agent.claudes[0]!;
    expect(emitted(proc, isTextDelta)).toBe(false);

    await gw.restart(800);
    expect(emitted(proc, (m) => m.type === 'result')).toBe(true);

    await cli.waitStderrLine(DISCONNECTED, 5000);
    await cli.waitStderrLine(RECONNECTED, 10_000);
    await cli.waitStdout((s) => s.includes(END_MARK), 10_000, 'end mark after reconnect');
    await sleep(300);

    expect(cli.stdout).toBe(turnOutput(text!));
    expectNoReplayErrors(agent);
  }, 30_000);
});

describe('cli-client / 断线自动重连并补发 / 断线太久超出保留范围', () => {
  test('重连后订阅返回 STREAM_GAP：提示有事件丢失，从 oldestSeq 之前一条接着订阅，继续显示后续事件', async () => {
    const base = loadRecording('two-turn');
    const texts = turnTexts(base);
    expect(texts).toHaveLength(2);

    // 第一轮的事件（按序号）。缓冲只留第一轮从完整 assistant 消息开始的事件：
    // 流式增量丢了，完整消息还在，CLI 应当改用完整消息的文字（design.md 决策 14）。
    const msgs = eventMessages(base);
    const firstResult = msgs.findIndex((e) => e.msg.type === 'result');
    const turn1 = msgs.slice(0, firstResult + 1);
    const assistantIdx = turn1.findIndex((e) => e.msg.type === 'assistant');
    const deltaIdx = turn1.findIndex((e) => isTextDelta(e.msg));
    expect(deltaIdx).toBeGreaterThanOrEqual(0);
    expect(assistantIdx).toBeGreaterThan(deltaIdx);
    const bufferSize = turn1.length - assistantIdx;
    const oldestSeq = assistantIdx + 1;

    const deltaLine = outLine(base, isTextDelta);
    const script = withFaults(base, [{ kind: 'delay', beforeLine: deltaLine, ms: 300 }]);
    const { gw, agent, connArgs, env } = await setup(cleanups, { claude: script, eventBufferSize: bufferSize });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    const sid = await cli.sessionId();
    cli.writeLine('first');

    // 断线时 CLI 最多收到流式增量之前的事件；第一轮剩下的全部产生在断线期间，超出保留范围
    await waitUntil(() => agent.claudes.length === 1 && received(agent.claudes[0]!, (m) => m.type === 'user'), 5000, 'message reaches claude');
    const proc = agent.claudes[0]!;
    expect(emitted(proc, isTextDelta)).toBe(false);
    await gw.restart(800);
    expect(emitted(proc, (m) => m.type === 'result')).toBe(true);

    await cli.waitStderrLine(`moor: events lost, resuming from seq ${oldestSeq}`, 10_000);
    await cli.waitStdout((s) => s.includes(END_MARK), 10_000, 'end mark after the gap');
    await sleep(300);

    // 核对：服务端此时确实报告这个 oldestSeq
    const conn = await gw.connectClient(CLIENT);
    const gap = await call(conn, 'session.subscribe', { sid, afterSeq: 0 });
    expect(gap.error?.code).toBe('STREAM_GAP');
    expect(gap.error?.data?.oldestSeq).toBe(oldestSeq);

    // 继续显示后续事件：保留下来的完整消息的文字（增量已丢失）和结束标记
    expect(cli.stdout).toBe(turnOutput(texts[0]!));

    // 之后的轮次照常显示
    cli.writeLine('second');
    await cli.waitStdout((s) => s.split(END_MARK).length - 1 >= 2, 10_000, 'second end mark');
    expect(cli.stdout).toBe(turnOutput(texts[0]!) + turnOutput(texts[1]!));
    expectNoReplayErrors(agent);
  }, 30_000);
});

describe('cli-client / 断线自动重连并补发 / 收到事件丢失的通知', () => {
  // 中转端换成测试自己的连接（../../fake-agent.ts）：真实中转端只在流控暂停、事件被挤出缓冲时才发 subscription_lost，
  // 这里要的是确定的 oldestSeq 120，由测试直接发（中转端到管理端带 cid，管理端去掉 cid 转给使用端）。
  test('cli-client / 断线自动重连并补发 / 收到事件丢失的通知：subscription_lost oldestSeq 120，提示和 STREAM_GAP 相同，以 afterSeq 119 重新订阅，继续显示，不退出', async () => {
    const { agent, args, env } = await fakeAgentEnv(cleanups);
    const cli = runCli(['chat', ...args], env, cleanups);

    const open = await request(agent, 'session.open');
    reply(agent, open, { sid: 's1', claudeSessionId: '00000000-0000-4000-8000-000000000001', attached: false });
    const sub = await request(agent, 'session.subscribe');
    expect(sub.params).toMatchObject({ sid: 's1', afterSeq: 0 });
    reply(agent, sub, {});
    const ev = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: sub.cid, msg });

    cli.writeLine('hi');
    const send = await request(agent, 'session.send');
    reply(agent, send, {});
    ev(1, msgs.start('m1'));
    ev(2, msgs.delta('before '));
    await cli.waitStdout((s) => s === 'before ', 10_000, 'text before the loss');

    // 事件被挤出：当前保留的最早序号是 120
    agent.send({ ch: 'ctl', type: 'subscription_lost', cid: sub.cid, sid: 's1', oldestSeq: 120 });

    await cli.waitStderrLine('moor: events lost, resuming from seq 120', 10_000);
    const resub = await request(agent, 'session.subscribe');
    expect(resub.params).toMatchObject({ sid: 's1', afterSeq: 119 });
    reply(agent, resub, {});
    const ev2 = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: resub.cid, msg });

    // 继续显示后续事件：保留范围从一条新消息的开头开始（m1 剩下的部分丢了）
    ev2(120, msgs.start('m2'));
    ev2(121, msgs.delta('after'));
    ev2(122, msgs.assistant('m2', 'after'));
    ev2(123, msgs.stop());
    ev2(124, msgs.result());
    await cli.waitEndMarks(1, 10_000);
    expect(cli.stdout).toBe(turnOutput('before after'));

    // 不退出，之后的轮次照常
    await sleep(300);
    expect(cli.running).toBe(true);
    cli.writeLine('again');
    const send2 = await request(agent, 'session.send');
    reply(agent, send2, {});
    ev2(125, msgs.start('m3'));
    ev2(126, msgs.delta('second'));
    ev2(127, msgs.assistant('m3', 'second'));
    ev2(128, msgs.stop());
    ev2(129, msgs.result());
    await cli.waitEndMarks(2, 10_000);
    expect(cli.stdout).toBe(turnOutput('before after') + turnOutput('second'));
    // 提示只有这一行，没有断线、重连的提示
    expect(cli.countStderr('moor: events lost, resuming from seq 120')).toBe(1);
    expect(cli.stderrLines()).not.toContain(DISCONNECTED);

    cli.endInput();
    expect((await cli.waitExit(10_000)).code).toBe(0);
  }, 30_000);
});

describe('cli-client / 断线自动重连并补发 / 中转端离线后恢复', () => {
  test('收到中转端离线、上线通知：提示离线和恢复，恢复后自动重新订阅当前会话', async () => {
    const base = loadRecording('single');
    const [text] = turnTexts(base);
    const resultLine = outLine(base, (m) => m.type === 'result');
    const script = withFaults(base, [{ kind: 'delay', beforeLine: resultLine, ms: 400 }]);
    // 中转端经代理连网关；断开后 1 秒才重连，离线期间这一轮的 result 产生
    const { agent, proxy, connArgs, env } = await setup(
      cleanups,
      { claude: script, backoff: { initialMs: 1000, maxMs: 1000, jitter: 0 } },
      { viaProxy: true },
    );

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionId();
    cli.writeLine('hello');

    await cli.waitStdout((s) => s.includes(text!), 5000, 'reply text');
    const proc = agent.claudes[0]!;
    expect(emitted(proc, (m) => m.type === 'result')).toBe(false);

    // 中转端离线。中转端断开时取消了全部订阅：result 只有在 CLI 重新订阅之后才能送到
    proxy!.dropAll();
    await cli.waitStderrLine('moor: agent offline', 5000);
    await cli.waitStderrLine('moor: agent online', 10_000);
    await cli.waitStdout((s) => s.includes(END_MARK), 10_000, 'end mark after agent is back');
    await sleep(300);

    const lines = cli.stderrLines();
    expect(lineIndex(lines, 'moor: agent offline')).toBeLessThan(lineIndex(lines, 'moor: agent online'));
    // 使用端和管理端之间没有断线
    expect(lines).not.toContain(DISCONNECTED);
    expect(cli.stdout).toBe(turnOutput(text!));
    expect(cli.running).toBe(true);
    expectNoReplayErrors(agent);
  }, 30_000);
});
