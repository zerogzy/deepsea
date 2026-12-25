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
import { fakeAgentEnv, msgs, reply, replyError, request } from '../../fake-agent.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const DISCONNECTED = 'deepsea: disconnected, reconnecting';
const RECONNECTED = 'deepsea: reconnected';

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

    await cli.waitStderrLine(`deepsea: events lost, resuming from seq ${oldestSeq}`, 10_000);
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

    await cli.waitStderrLine('deepsea: events lost, resuming from seq 120', 10_000);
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
    expect(cli.countStderr('deepsea: events lost, resuming from seq 120')).toBe(1);
    expect(cli.stderrLines()).not.toContain(DISCONNECTED);

    cli.endInput();
    expect((await cli.waitExit(10_000)).code).toBe(0);
  }, 30_000);
});

// 以下四个场景（p1b-followups design.md 决策 2、3）同样用测试自己的连接当中转端（../../fake-agent.ts），
// 序号、oldestSeq 和消息内容都由测试决定。缺口之后的事件从 oldestSeq 起发。
const GAP_120 = 'deepsea: events lost, resuming from seq 120';
const GAP_150 = 'deepsea: events lost, resuming from seq 150';

describe('cli-client / 断线自动重连并补发 / 接着订阅时又超出保留范围', () => {
  test('订阅返回 STREAM_GAP（oldestSeq 120），以 afterSeq 119 接着订阅又返回 STREAM_GAP（oldestSeq 150）：再提示一次（seq 150），以 afterSeq 149 接着订阅，继续显示后续事件，不退出', async () => {
    const { agent, args, env } = await fakeAgentEnv(cleanups);
    const cli = runCli(['chat', ...args], env, cleanups);

    const open = await request(agent, 'session.open');
    reply(agent, open, { sid: 's1', claudeSessionId: '00000000-0000-4000-8000-000000000001', attached: false });

    const sub1 = await request(agent, 'session.subscribe');
    expect(sub1.params).toMatchObject({ sid: 's1', afterSeq: 0 });
    replyError(agent, sub1, 'STREAM_GAP', 'events lost', { oldestSeq: 120 });

    await cli.waitStderrLine(GAP_120, 10_000);
    const sub2 = await request(agent, 'session.subscribe');
    expect(sub2.params).toMatchObject({ sid: 's1', afterSeq: 119 });
    replyError(agent, sub2, 'STREAM_GAP', 'events lost', { oldestSeq: 150 });

    await cli.waitStderrLine(GAP_150, 10_000);
    const sub3 = await request(agent, 'session.subscribe');
    expect(sub3.params).toMatchObject({ sid: 's1', afterSeq: 149 });
    reply(agent, sub3, {});
    const ev = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: sub3.cid, msg });

    // 两行提示，依次是 120、150
    const lines = cli.stderrLines();
    expect(cli.countStderr(GAP_120)).toBe(1);
    expect(cli.countStderr(GAP_150)).toBe(1);
    expect(lineIndex(lines, GAP_120)).toBeLessThan(lineIndex(lines, GAP_150));

    // 继续显示后续事件（从 oldestSeq 150 起）
    ev(150, msgs.start('m1'));
    ev(151, msgs.delta('after gaps'));
    ev(152, msgs.assistant('m1', 'after gaps'));
    ev(153, msgs.stop());
    ev(154, msgs.result());
    await cli.waitEndMarks(1, 10_000);
    await sleep(300);
    expect(cli.stdout).toBe(turnOutput('after gaps'));

    // 不退出，之后的轮次照常
    expect(cli.running).toBe(true);
    cli.writeLine('again');
    const send = await request(agent, 'session.send');
    reply(agent, send, {});
    ev(155, msgs.start('m2'));
    ev(156, msgs.delta('second'));
    ev(157, msgs.assistant('m2', 'second'));
    ev(158, msgs.stop());
    ev(159, msgs.result());
    await cli.waitEndMarks(2, 10_000);
    expect(cli.stdout).toBe(turnOutput('after gaps') + turnOutput('second'));
    expect(cli.countStderr(GAP_120)).toBe(1);
    expect(cli.countStderr(GAP_150)).toBe(1);
    expect(cli.stderrLines()).not.toContain(DISCONNECTED);

    cli.endInput();
    expect((await cli.waitExit(10_000)).code).toBe(0);
  }, 30_000);
});

describe('cli-client / 断线自动重连并补发 / 收到事件丢失的通知后接着订阅又超出保留范围', () => {
  test('subscription_lost（oldestSeq 120）后以 afterSeq 119 重新订阅返回 STREAM_GAP（oldestSeq 150）：再提示一次（seq 150），以 afterSeq 149 接着订阅，继续显示后续事件，不退出', async () => {
    const { agent, args, env } = await fakeAgentEnv(cleanups);
    const cli = runCli(['chat', ...args], env, cleanups);

    const open = await request(agent, 'session.open');
    reply(agent, open, { sid: 's1', claudeSessionId: '00000000-0000-4000-8000-000000000001', attached: false });
    const sub = await request(agent, 'session.subscribe');
    expect(sub.params).toMatchObject({ sid: 's1', afterSeq: 0 });
    reply(agent, sub, {});
    const ev1 = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: sub.cid, msg });

    cli.writeLine('hi');
    const send = await request(agent, 'session.send');
    reply(agent, send, {});
    ev1(1, msgs.start('m1'));
    ev1(2, msgs.delta('before '));
    await cli.waitStdout((s) => s === 'before ', 10_000, 'text before the loss');

    agent.send({ ch: 'ctl', type: 'subscription_lost', cid: sub.cid, sid: 's1', oldestSeq: 120 });

    await cli.waitStderrLine(GAP_120, 10_000);
    const resub1 = await request(agent, 'session.subscribe');
    expect(resub1.params).toMatchObject({ sid: 's1', afterSeq: 119 });
    replyError(agent, resub1, 'STREAM_GAP', 'events lost', { oldestSeq: 150 });

    await cli.waitStderrLine(GAP_150, 10_000);
    const resub2 = await request(agent, 'session.subscribe');
    expect(resub2.params).toMatchObject({ sid: 's1', afterSeq: 149 });
    reply(agent, resub2, {});
    const ev = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: resub2.cid, msg });

    const lines = cli.stderrLines();
    expect(cli.countStderr(GAP_120)).toBe(1);
    expect(cli.countStderr(GAP_150)).toBe(1);
    expect(lineIndex(lines, GAP_120)).toBeLessThan(lineIndex(lines, GAP_150));

    // 继续显示后续事件：保留范围从一条新消息的开头开始（m1 剩下的部分丢了）
    ev(150, msgs.start('m2'));
    ev(151, msgs.delta('after'));
    ev(152, msgs.assistant('m2', 'after'));
    ev(153, msgs.stop());
    ev(154, msgs.result());
    await cli.waitEndMarks(1, 10_000);
    await sleep(300);
    expect(cli.stdout).toBe(turnOutput('before after'));

    // 不退出，之后的轮次照常
    expect(cli.running).toBe(true);
    cli.writeLine('again');
    const send2 = await request(agent, 'session.send');
    reply(agent, send2, {});
    ev(155, msgs.start('m3'));
    ev(156, msgs.delta('second'));
    ev(157, msgs.assistant('m3', 'second'));
    ev(158, msgs.stop());
    ev(159, msgs.result());
    await cli.waitEndMarks(2, 10_000);
    expect(cli.stdout).toBe(turnOutput('before after') + turnOutput('second'));
    expect(cli.countStderr(GAP_120)).toBe(1);
    expect(cli.countStderr(GAP_150)).toBe(1);
    expect(cli.stderrLines()).not.toContain(DISCONNECTED);

    cli.endInput();
    expect((await cli.waitExit(10_000)).code).toBe(0);
  }, 30_000);
});

describe('cli-client / 断线自动重连并补发 / 补发从一条消息的中间开始', () => {
  test('接上已有会话，订阅返回 STREAM_GAP，接着订阅后先收到消息中间的增量（没有 message_start）：完整内容到来前不显示，到来后全部文字只显示一次', async () => {
    const TEXT = 'The quick brown fox';
    const { agent, args, env } = await fakeAgentEnv(cleanups);
    const cli = runCli(['chat', '--session', 's1', ...args], env, cleanups);

    // 会话正在回复，最新序号 121；最早保留的是 120（这条消息的 message_start 和前面的增量已不在保留范围里）
    const list = await request(agent, 'session.list');
    reply(agent, list, { sessions: [{ sid: 's1', state: 'running', lastSeq: 121, claudeSessionId: '00000000-0000-4000-8000-000000000001', pending: 0, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 }] });
    const sub = await request(agent, 'session.subscribe');
    expect(sub.params).toMatchObject({ sid: 's1' });
    replyError(agent, sub, 'STREAM_GAP', 'events lost', { oldestSeq: 120 });

    await cli.waitStderrLine(GAP_120, 10_000);
    const resub = await request(agent, 'session.subscribe');
    expect(resub.params).toMatchObject({ sid: 's1', afterSeq: 119 });
    reply(agent, resub, {});
    const ev = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: resub.cid, msg });

    // 测试数据的形态：两段增量是这条消息的后半段，不是开头
    expect(TEXT.endsWith('brown fox')).toBe(true);
    expect(TEXT.startsWith('brown')).toBe(false);

    ev(120, msgs.delta('brown '));
    ev(121, msgs.delta('fox'));
    await sleep(300);
    // 完整内容到来之前，增量的文字没有显示
    expect(cli.stdout).toBe('');

    ev(122, msgs.assistant('m1', TEXT));
    ev(123, msgs.stop());
    ev(124, msgs.result());
    await cli.waitEndMarks(1, 10_000);
    await sleep(300);
    // 这条消息的全部文字只显示一次，后面是结束标记
    expect(cli.stdout).toBe(turnOutput(TEXT));
    expect(cli.running).toBe(true);

    cli.endInput();
    expect((await cli.waitExit(10_000)).code).toBe(0);
  }, 30_000);
});

describe('cli-client / 断线自动重连并补发 / 缺口落在一条消息的中间', () => {
  test('显示了 Hel 后收到 subscription_lost，重新订阅后增量 lo 已被挤出、只收到 wor、ld，之后是完整消息：输出正好是 Hello world，没有重复也没有缺失', async () => {
    const TEXT = 'Hello world';
    // 测试数据的形态：被挤出的是 seq 3 的 'lo '；已显示的 'Hel' 加上补发的增量 'world' 不是完整文字的前缀，
    // 确认中间确实丢了一段（没丢的话，不处理缺口输出也是对的，测不出东西）
    expect('Hel' + 'lo ' + 'wor' + 'ld').toBe(TEXT);
    expect(TEXT.startsWith('Hel' + 'wor' + 'ld')).toBe(false);

    const { agent, args, env } = await fakeAgentEnv(cleanups);
    const cli = runCli(['chat', ...args], env, cleanups);

    const open = await request(agent, 'session.open');
    reply(agent, open, { sid: 's1', claudeSessionId: '00000000-0000-4000-8000-000000000001', attached: false });
    const sub = await request(agent, 'session.subscribe');
    expect(sub.params).toMatchObject({ sid: 's1', afterSeq: 0 });
    reply(agent, sub, {});
    const ev1 = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: sub.cid, msg });

    cli.writeLine('hi');
    const send = await request(agent, 'session.send');
    reply(agent, send, {});
    ev1(1, msgs.start('m1'));
    ev1(2, msgs.delta('Hel'));
    await cli.waitStdout((s) => s === 'Hel', 10_000, 'first part of the message');

    // seq 3（'lo '）被挤出，最早保留的是 4
    agent.send({ ch: 'ctl', type: 'subscription_lost', cid: sub.cid, sid: 's1', oldestSeq: 4 });
    await cli.waitStderrLine('deepsea: events lost, resuming from seq 4', 10_000);
    const resub = await request(agent, 'session.subscribe');
    expect(resub.params).toMatchObject({ sid: 's1', afterSeq: 3 });
    reply(agent, resub, {});
    const ev = (seq: number, msg: object): void => agent.send({ ch: 'session', sid: 's1', seq, cid: resub.cid, msg });

    ev(4, msgs.delta('wor'));
    ev(5, msgs.delta('ld'));
    ev(6, msgs.assistant('m1', TEXT));
    ev(7, msgs.stop());
    ev(8, msgs.result());
    await cli.waitEndMarks(1, 10_000);
    await sleep(300);
    expect(cli.stdout).toBe(turnOutput(TEXT));
    expect(cli.running).toBe(true);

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
    await cli.waitStderrLine('deepsea: agent offline', 5000);
    await cli.waitStderrLine('deepsea: agent online', 10_000);
    await cli.waitStdout((s) => s.includes(END_MARK), 10_000, 'end mark after agent is back');
    await sleep(300);

    const lines = cli.stderrLines();
    expect(lineIndex(lines, 'deepsea: agent offline')).toBeLessThan(lineIndex(lines, 'deepsea: agent online'));
    // 使用端和管理端之间没有断线
    expect(lines).not.toContain(DISCONNECTED);
    expect(cli.stdout).toBe(turnOutput(text!));
    expect(cli.running).toBe(true);
    expectNoReplayErrors(agent);
  }, 30_000);
});
