// 场景测试：agent-session / 开会话、多轮对话复用同一个 claude 进程、发送消息
// 依据：specs/agent-session/spec.md 和 p1a-session-interaction 的 delta spec；p1a design.md 决策 1、8、11；
// 接口 agent/src/agent.ts。
// 真实 WSS（test-kit 网关）+ 真实中转端，claude 换成按录制回放的模拟进程。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  call,
  claudeMessages,
  events,
  expectConsecutive,
  expectNewSessionResult,
  expectNoReplayErrors,
  fails,
  getSession,
  claudeSessionIdOf,
  initEvents,
  isResult,
  listSessions,
  ok,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  userMessage,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-session / 开会话 / 开一个新会话', () => {
  test('不带参数调用 session.open：返回 {sid, claudeSessionId, attached}，claudeSessionId 是 UUID，attached 为 false，会话为空闲，可以接收消息；初始化消息的 session_id 等于 claudeSessionId', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { client } = await setup(cleanups, { claude: seq });

    // 不带 params 字段
    const res = await call(client, 'session.open');
    expect(res.error).toBeUndefined();
    const sid = expectNewSessionResult(res.result);
    const claudeSessionId = claudeSessionIdOf(sid);

    const s = await getSession(client, sid);
    expect(s.state).toBe('idle');
    expect(s.lastSeq).toBe(0);

    // 可以接收消息：发一条，能收到这一轮的 result
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);
    expect(events(client, sid).filter(isResult).at(-1)!.msg.subtype).toBe('success');

    // 事件流里 claude 的初始化消息报告的对话 ID 就是 claudeSessionId
    const inits = initEvents(client, sid);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.msg.session_id).toBe(claudeSessionId);
    // design.md 决策 1：新对话的 ID 由中转端生成，以 sessionId 交给 claude（--session-id），不是 resume
    expect(seq.spawns).toHaveLength(1);
    expect(argValue(seq.spawns[0]!.args, '--session-id')).toBe(claudeSessionId);
    expect(argValue(seq.spawns[0]!.args, '--resume')).toBeUndefined();
    expect(seq.errors).toEqual([]);
    expect(seq.spawns[0]!.proc.errors).toEqual([]);
  });

  test('会话 ID 由中转端生成，各不相同；各会话的 claudeSessionId 也各不相同', async () => {
    const { client } = await setup(cleanups, { claude: loadRecording('single') });
    const sids = [await openSession(client), await openSession(client, {}), await openSession(client)];
    expect(new Set(sids).size).toBe(3);
    expect(new Set(sids.map(claudeSessionIdOf)).size).toBe(3);
    const listed = await listSessions(client);
    expect(listed.map((s) => s.sid).sort()).toEqual([...sids].sort());
    for (const s of listed) expect(s.state).toBe('idle');
  });
});

describe('agent-session / 开会话 / 工作目录不存在', () => {
  test('cwd 指向不存在的目录：返回 BAD_REQUEST，不启动 claude 进程', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const missing = path.join(makeTempDir('session-cwd'), 'does-not-exist');

    await fails(client, 'session.open', { cwd: missing }, 'BAD_REQUEST');
    // 给异步启动留一点时间，确认确实没有启动
    await sleep(200);
    expect(agent.claudes).toHaveLength(0);
    expect(await listSessions(client)).toEqual([]);
  });
});

describe('agent-session / 开会话 / 带模型和 effort', () => {
  test('带 model 为 haiku、effort 为 low：claude 进程以模型 haiku、effort low 启动', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { client } = await setup(cleanups, { claude: seq });
    const sid = await openSession(client, { model: 'haiku', effort: 'low' });

    // claude 在开会话时启动（接口：session.open 启动一次 query()）
    await waitUntil(() => seq.spawns.length >= 1, 5000, 'claude spawn');
    const args = seq.spawns[0]!.args;
    expect(argValue(args, '--model')).toBe('haiku');
    expect(argValue(args, '--effort')).toBe('low');

    // 会话照常可用
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expect(seq.spawns[0]!.proc.errors).toEqual([]);
  });
});

describe('agent-session / 开会话 / 参数取值不合法', () => {
  test.each([
    ['permissionMode 不在允许的取值里', { permissionMode: 'yolo' }],
    ['permissionMode 大小写不对', { permissionMode: 'BypassPermissions' }],
    ['permissionMode 不是字符串', { permissionMode: 1 }],
    ['effort 不在允许的取值里', { effort: 'extreme' }],
    ['effort 大小写不对', { effort: 'LOW' }],
    ['effort 不是字符串', { effort: 2 }],
    ['resume 不是 UUID', { resume: 'not-a-uuid' }],
    ['resume 是空字符串', { resume: '' }],
    ['resume 是 UUID 多一个字符', { resume: '00000000-0000-4000-8000-0000000000011' }],
    ['resume 不是字符串', { resume: 42 }],
  ])('%s：返回 BAD_REQUEST，不启动 claude 进程', async (_label, params) => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    // 查会话记录的假实现认得任何对话：resume 被拒只能是因为格式
    const { client } = await setup(cleanups, { claude: seq, findConversation: async () => true });

    await fails(client, 'session.open', params, 'BAD_REQUEST');
    // 给异步启动留一点时间，确认确实没有启动
    await sleep(200);
    expect(seq.spawns).toHaveLength(0);
    expect(await listSessions(client)).toEqual([]);
  });
});

describe('agent-session / 多轮对话复用同一个 claude 进程 / 连续两轮对话', () => {
  test('同一会话先后两轮都正常结束（期间没有回收），会话期间只启动过一次 claude 进程', async () => {
    // 多出来的启动会用到 sequence 之外，以 1 退出并记进 seq.errors
    const seq = createReplaySpawnSequence([loadRecording('two-turn')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);

    await send(client, sid, 'first');
    await waitForResults(client, sid, 1);
    await send(client, sid, 'second');
    await waitForResults(client, sid, 2);

    const results = events(client, sid).filter(isResult);
    expect(results.map((e) => e.msg.subtype)).toEqual(['success', 'success']);
    // 只启动过一次 claude，两条用户消息都进了这一个进程
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expect(agent.claudes).toHaveLength(1);
    const userInputs = agent.claudes[0]!.inputs.map((l) => JSON.parse(l)).filter((o) => o.type === 'user');
    expect(userInputs).toHaveLength(2);
    expect(agent.claudes[0]!.exitCode).toBeNull();
    expect((await getSession(client, sid)).state).toBe('idle');
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 发送消息 / 发一条消息并收到回复', () => {
  test('RPC 返回成功；事件流依次出现这一轮的 claude 输出，并以 result 结束', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);

    expect(await ok(client, 'session.send', { sid, message: userMessage('ping') })).toEqual({});
    await waitForResults(client, sid, 1);
    // result 之后这一轮不再有 claude 的输出
    await sleep(200);

    const evs = events(client, sid);
    expectConsecutive(evs, 1);
    expect(evs.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));
    expect(evs.at(-1)!.msg.type).toBe('result');
    expect(evs.filter(isResult)).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 发送消息 / 会话不存在', () => {
  test('向不存在的 sid 发消息：返回 NO_SUCH_SESSION', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    await fails(client, 'session.send', { sid: 'no-such-session', message: userMessage('x') }, 'NO_SUCH_SESSION');
    // 有别的会话时同样如此
    await openSession(client);
    await fails(client, 'session.send', { sid: 'no-such-session', message: userMessage('x') }, 'NO_SUCH_SESSION');
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 发送消息 / 消息格式不对', () => {
  test('message 不是合法的用户消息：返回 BAD_REQUEST，消息不进入队列', async () => {
    // single 录制只接受一条用户消息：非法消息要是进了队列，后面那条合法消息就会让回放报错
    const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);

    const bad: unknown[] = [
      'just text',
      null,
      {},
      { type: 'user' },
      { type: 'assistant', message: { role: 'user', content: 'x' } },
      { type: 'user', message: { role: 'assistant', content: 'x' } },
      { type: 'user', message: { role: 'user' } },
      { type: 'user', message: { role: 'user', content: 42 } },
      { type: 'user', message: { role: 'user', content: [{ text: 'no type' }] } },
    ];
    for (const message of bad) await fails(client, 'session.send', { sid, message }, 'BAD_REQUEST');

    // 会话没有因此开始一轮
    const s = await getSession(client, sid);
    expect(s.state).toBe('idle');
    expect(s.lastSeq).toBe(0);
    expect(events(client, sid)).toEqual([]);

    // 之后的合法消息照常处理，claude 只收到这一条用户消息
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);
    const userInputs = agent.claudes.flatMap((p) => p.inputs.map((l) => JSON.parse(l)).filter((o) => o.type === 'user'));
    expect(userInputs).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});
