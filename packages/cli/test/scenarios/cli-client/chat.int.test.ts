// 场景测试：cli-client / 交互式对话
// 依据：specs/cli-client/spec.md；design.md 决策 14（以 text_delta 为准，按消息 ID 去重）；
// 接口 packages/cli/src/main.ts 文件头（标准输出只放回复文字和结束标记 "[end]"，sid 写在标准错误）。
//
// 故障注入（在真实录制基础上修改）：「发一条消息」在 single 录制的 result 行之前加 500 ms 延迟。
// 依据：真实 claude 在流式增量和 result 之间本来就有间隔（录制里第 10 行增量到第 16 行 result 约 46 ms），
// 回放默认不等待，测试来不及看到"文字已显示、这一轮还没结束"的中间状态；放大这段间隔只改时间，不改消息内容。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, withFaults } from '../../../../test-kit/src/index.ts';
import {
  Cleanups,
  END_MARK,
  events,
  expectNoReplayErrors,
  listSessions,
  ok,
  outLine,
  received,
  runCli,
  setup,
  sleep,
  turnOutput,
  turnTexts,
  userMessage,
  waitUntil,
} from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('cli-client / 交互式对话 / 发一条消息', () => {
  test('输入一行回车：回复文字边生成边显示，这一轮结束后出现结束标记，客户端等待下一行输入', async () => {
    const base = loadRecording('single');
    const [text] = turnTexts(base);
    expect(text).toBe('pong');
    const resultLine = outLine(base, (m) => m.type === 'result');
    const script = withFaults(base, [{ kind: 'delay', beforeLine: resultLine, ms: 500 }]);
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    const sid = await cli.sessionId();
    // 开的是一个新会话，留在中转端上
    expect((await listSessions(client)).map((s) => s.sid)).toContain(sid);

    cli.writeLine('hello moor');

    // 边生成边显示：文字出现时这一轮还没结束（result 还没产生），也还没有结束标记
    await cli.waitStdout((s) => s.includes(text!), 5000, 'reply text on stdout');
    const proc = agent.claudes[0]!;
    expect(proc.outputs.some((l) => JSON.parse(l).type === 'result')).toBe(false);
    expect(cli.stdout).not.toContain(END_MARK);

    // 这一轮结束后出现结束标记；标准输出只有回复文字和结束标记
    await cli.waitStdout((s) => s.includes(END_MARK), 5000, 'end mark');
    expect(cli.stdout).toBe(turnOutput(text!));

    // 发出去的就是输入的这一行
    expect(received(proc, (m) => m.type === 'user' && JSON.stringify(m.message).includes('hello moor'))).toBe(true);

    // 等待下一行输入：没有退出
    await sleep(300);
    expect(cli.running).toBe(true);

    // 标准输入结束后正常退出，会话不关闭
    cli.endInput();
    const exit = await cli.waitExit(5000);
    expect(exit.code).toBe(0);
    const s = (await listSessions(client)).find((x) => x.sid === sid);
    expect(s?.state).toBe('idle');
    expectNoReplayErrors(agent);
  }, 20_000);

  test('空行不作为消息发送', async () => {
    const script = loadRecording('single');
    const [text] = turnTexts(script);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionId();
    // single 录制只能接一条用户消息：空行如果被发出去，下一行就会对不上录制
    cli.writeLine('');
    cli.writeLine('ping');
    await cli.waitStdout((s) => s.includes(END_MARK), 5000, 'end mark');
    expect(cli.stdout).toBe(turnOutput(text!));
    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
    expect(agent.claudes[0]!.inputs.filter((l) => JSON.parse(l).type === 'user')).toHaveLength(1);
  }, 20_000);
});

describe('cli-client / 交互式对话 / 接上已有会话', () => {
  test('指定已有会话的 ID：先显示保留范围内的历史，再接着显示新事件', async () => {
    const script = loadRecording('two-turn');
    const texts = turnTexts(script);
    expect(texts).toHaveLength(2);
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: script });

    // 用测试自己的连接开会话、完成第一轮
    const sid = (await ok(client, 'session.open', {})).sid as string;
    await ok(client, 'session.subscribe', { sid, afterSeq: 0 });
    await ok(client, 'session.send', { sid, message: userMessage('first') });
    await waitUntil(() => events(client, sid).some((e) => e.msg?.type === 'result'), 5000, 'first turn result');

    const cli = runCli(['chat', '--session', sid, ...connArgs], env, cleanups);
    expect(await cli.sessionId()).toBe(sid);

    // 先显示历史：第一轮的文字和结束标记，正好一次
    await cli.waitStdout((s) => s.includes(END_MARK), 5000, 'history end mark');
    await sleep(200);
    expect(cli.stdout).toBe(turnOutput(texts[0]!));

    // 再接着显示新事件：经 CLI 发第二条消息
    cli.writeLine('second');
    await cli.waitStdout((s) => s.split(END_MARK).length - 1 >= 2, 5000, 'second end mark');
    expect(cli.stdout).toBe(turnOutput(texts[0]!) + turnOutput(texts[1]!));

    // 接上的是同一个会话、同一个 claude 进程，没有开新会话
    expect(agent.claudes).toHaveLength(1);
    expect((await listSessions(client)).map((s) => s.sid)).toEqual([sid]);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);

  test('别的连接在这个会话里产生的新事件也接着显示', async () => {
    const script = loadRecording('two-turn');
    const texts = turnTexts(script);
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: script });

    const sid = (await ok(client, 'session.open', {})).sid as string;
    await ok(client, 'session.subscribe', { sid, afterSeq: 0 });
    await ok(client, 'session.send', { sid, message: userMessage('first') });
    await waitUntil(() => events(client, sid).some((e) => e.msg?.type === 'result'), 5000, 'first turn result');

    const cli = runCli(['chat', '--session', sid, ...connArgs], env, cleanups);
    await cli.sessionId();
    await cli.waitStdout((s) => s.includes(END_MARK), 5000, 'history end mark');

    // 第二轮由测试自己的连接发起
    await ok(client, 'session.send', { sid, message: userMessage('second') });
    await cli.waitStdout((s) => s.split(END_MARK).length - 1 >= 2, 5000, 'second end mark');
    expect(cli.stdout).toBe(turnOutput(texts[0]!) + turnOutput(texts[1]!));

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});
