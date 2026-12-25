// 场景测试：cli-client / 交互式对话
// 依据：openspec/changes/p1a-session-interaction/specs/cli-client/spec.md（MODIFIED「交互式对话」）；
// p0 design.md 决策 14（以 text_delta 为准，按消息 ID 去重）；p1a design.md 决策 1（sid 和 claudeSessionId 分开、
// resume 接上未结束的会话时 attached）、决策 3（findConversation）、决策 4（休眠）、决策 10（CLI 的参数和提示：
// --resume、--permission-mode；会话提示 "deepsea: session <sid> conversation <claudeSessionId>"，接上已有会话时末尾加
// " (attached)"；休眠提示 "deepsea: session dormant (<reason>)"）、决策 11（createReplaySpawnSequence 记下启动参数，
// SDK 写成 --name=<值>）。
// 接口 packages/cli/src/main.ts 文件头（标准输出只放回复文字和结束标记 "[end]"，提示写在标准错误）。
//
// 「会话休眠」：中转端注入 reclaim.idleMs = 1000。会话刚打开、还没发第一条消息时按规格就是空闲的
// （见 agent/test/scenarios/session-idle-reclaim/idle.int.test.ts 文件头），时长太短会在第一条消息之前就休眠，
// 第一条消息就会以 resume 启动第二个进程，测试前提不成立。CLI 打开会话到测试写入第一行之间只有几个本机 RPC，
// 1000 毫秒比它大得多；并在第一轮结束后显式断言前提（还没有休眠提示、只启动过一次 claude）。
//
// 故障注入（在真实录制基础上修改）：「发一条消息」在 single 录制的 result 行之前加 500 ms 延迟。
// 依据：真实 claude 在流式增量和 result 之间本来就有间隔（录制里第 10 行增量到第 16 行 result 约 46 ms），
// 回放默认不等待，测试来不及看到"文字已显示、这一轮还没结束"的中间状态；放大这段间隔只改时间，不改消息内容。
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording, withFaults } from '../../../../test-kit/src/index.ts';
import {
  Cleanups,
  END_MARK,
  events,
  expectNoReplayErrors,
  fakeFindConversation,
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
    // 会话提示带 sid 和 Claude 对话 ID；开的是新会话，不带 (attached)
    const prompt = await cli.sessionPrompt();
    const sid = prompt.sid;
    expect(prompt.attached).toBe(false);
    // 开的是一个新会话，留在中转端上；提示里的对话 ID 就是中转端记下的那个
    const listedSession = (await listSessions(client)).find((s) => s.sid === sid);
    expect(listedSession).toBeDefined();
    expect(prompt.claudeSessionId).toBe(listedSession!.claudeSessionId);

    cli.writeLine('hello deepsea');

    // 边生成边显示：文字出现时这一轮还没结束（result 还没产生），也还没有结束标记
    await cli.waitStdout((s) => s.includes(text!), 5000, 'reply text on stdout');
    const proc = agent.claudes[0]!;
    expect(proc.outputs.some((l) => JSON.parse(l).type === 'result')).toBe(false);
    expect(cli.stdout).not.toContain(END_MARK);

    // 这一轮结束后出现结束标记；标准输出只有回复文字和结束标记
    await cli.waitStdout((s) => s.includes(END_MARK), 5000, 'end mark');
    expect(cli.stdout).toBe(turnOutput(text!));

    // 提示里的对话 ID 就是交给 claude 的 --session-id
    expect(argValue(proc.args, '--session-id')).toBe(prompt.claudeSessionId);

    // 发出去的就是输入的这一行
    expect(received(proc, (m) => m.type === 'user' && JSON.stringify(m.message).includes('hello deepsea'))).toBe(true);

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
    const opened = await ok(client, 'session.open', {});
    const sid = opened.sid as string;
    await ok(client, 'session.subscribe', { sid, afterSeq: 0 });
    await ok(client, 'session.send', { sid, message: userMessage('first') });
    await waitUntil(() => events(client, sid).some((e) => e.msg?.type === 'result'), 5000, 'first turn result');

    const cli = runCli(['chat', '--session', sid, ...connArgs], env, cleanups);
    // 接上已有会话：提示这个会话的 sid 和对话 ID，末尾加 (attached)
    expect(await cli.sessionPrompt()).toEqual({ sid, claudeSessionId: opened.claudeSessionId, attached: true });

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

describe('cli-client / 交互式对话 / 按对话 ID 接上旧对话', () => {
  test('--resume 指定已关闭会话的对话 ID：以 resume 打开，提示新的会话 ID 和这个对话 ID；之后输入的消息正常得到回复', async () => {
    const first = loadRecording('resume-1');
    const second = loadRecording('resume-2');
    const [firstText] = turnTexts(first);
    const [secondText] = turnTexts(second);
    expect(firstText).toBe('ok');
    expect(secondText).toBe('walnut');
    const seq = createReplaySpawnSequence([first, second]);
    const conversations = fakeFindConversation();
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: seq, findConversation: conversations.find });

    // 用测试自己的连接跑完第一个进程的一轮，然后关闭会话
    const opened = await ok(client, 'session.open', {});
    const oldSid = opened.sid as string;
    const claudeSessionId = opened.claudeSessionId as string;
    conversations.known.add(claudeSessionId);
    await ok(client, 'session.subscribe', { sid: oldSid, afterSeq: 0 });
    await ok(client, 'session.send', { sid: oldSid, message: userMessage('remember walnut') });
    await waitUntil(() => events(client, oldSid).some((e) => e.msg?.type === 'result'), 5000, 'first process turn result');
    await ok(client, 'session.close', { sid: oldSid });
    expect((await listSessions(client)).find((s) => s.sid === oldSid)?.state).toBe('ended');

    const cli = runCli(['chat', '--resume', claudeSessionId, ...connArgs], env, cleanups);
    // 提示新的会话 ID 和这个对话 ID；旧会话已结束，不是"接上已有会话"，不带 (attached)
    const prompt = await cli.sessionPrompt();
    expect(prompt.sid).not.toBe(oldSid);
    expect(prompt.claudeSessionId).toBe(claudeSessionId);
    expect(prompt.attached).toBe(false);

    // 之后输入的消息正常得到回复
    cli.writeLine('what word?');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(secondText!));

    // 以 resume 打开：第二个进程带 --resume=<这个对话 ID>
    expect(seq.spawns).toHaveLength(2);
    expect(argValue(seq.spawns[1]!.args, '--resume')).toBe(claudeSessionId);
    expect(seq.errors).toEqual([]);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);

  test('--resume 的对话还在一个未结束的会话里：接上那个会话，提示它的 sid，末尾加 (attached)，不另起进程', async () => {
    const script = loadRecording('two-turn');
    const texts = turnTexts(script);
    expect(texts).toHaveLength(2);
    const seq = createReplaySpawnSequence([script]);
    const conversations = fakeFindConversation();
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: seq, findConversation: conversations.find });

    const opened = await ok(client, 'session.open', {});
    const sid = opened.sid as string;
    conversations.known.add(opened.claudeSessionId as string);
    await ok(client, 'session.subscribe', { sid, afterSeq: 0 });
    await ok(client, 'session.send', { sid, message: userMessage('first') });
    await waitUntil(() => events(client, sid).some((e) => e.msg?.type === 'result'), 5000, 'first turn result');

    const cli = runCli(['chat', '--resume', opened.claudeSessionId as string, ...connArgs], env, cleanups);
    expect(await cli.sessionPrompt()).toEqual({ sid, claudeSessionId: opened.claudeSessionId, attached: true });

    // 接上的是同一个会话：先显示历史，再接着显示新的一轮
    await cli.waitEndMarks(1, 5000);
    cli.writeLine('second');
    await cli.waitEndMarks(2, 5000);
    expect(cli.stdout).toBe(turnOutput(texts[0]!) + turnOutput(texts[1]!));
    expect(seq.spawns).toHaveLength(1);
    expect((await listSessions(client)).map((s) => s.sid)).toEqual([sid]);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});

describe('cli-client / 交互式对话 / 指定权限模式', () => {
  test('--permission-mode default 打开新会话：会话以 default 权限模式打开', async () => {
    const script = loadRecording('single');
    const [text] = turnTexts(script);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    const prompt = await cli.sessionPrompt();
    expect(prompt.attached).toBe(false);
    cli.writeLine('ping');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));

    // 交给 claude 的启动参数里权限模式为 default（不带时中转端显式传 auto，见 design.md 决策 8）
    expect(agent.claudes).toHaveLength(1);
    expect(argValue(agent.claudes[0]!.args, '--permission-mode')).toBe('default');

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});

describe('cli-client / 交互式对话 / 会话休眠', () => {
  test('会话因空闲休眠：提示会话已休眠和原因，不退出；之后输入一条消息，照常得到回复并出现结束标记', async () => {
    // 见文件头：T 远大于"打开会话到第一条消息"的空档
    const T = 1000;
    const first = loadRecording('resume-1');
    const second = loadRecording('resume-2');
    const [firstText] = turnTexts(first);
    const [secondText] = turnTexts(second);
    const seq = createReplaySpawnSequence([first, second]);
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    const prompt = await cli.sessionPrompt();
    cli.writeLine('remember walnut');
    await cli.waitEndMarks(1, 5000);

    // 前提：第一轮结束前没有休眠过，只启动过一次 claude
    expect(cli.stderrLines().some((l) => l.startsWith('deepsea: session dormant')), 'session went dormant before its first turn ended').toBe(false);
    expect(seq.spawns, 'claude was spawned more than once before the first turn ended').toHaveLength(1);

    // 空闲满 T 后休眠：提示会话已休眠和原因，不退出
    await cli.waitStderrLine('deepsea: session dormant (idle)', T + 5000);
    expect((await listSessions(client)).find((s) => s.sid === prompt.sid)?.state).toBe('dormant');
    await sleep(200);
    expect(cli.running).toBe(true);

    // 之后输入一条消息：照常得到回复并出现结束标记（中转端以 resume 接上）
    cli.writeLine('what word?');
    await cli.waitEndMarks(2, 10_000);
    expect(cli.stdout).toBe(turnOutput(firstText!) + turnOutput(secondText!));
    expect(seq.spawns).toHaveLength(2);
    expect(argValue(seq.spawns[1]!.args, '--resume')).toBe(prompt.claudeSessionId);
    expect(seq.errors).toEqual([]);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 30_000);
});
