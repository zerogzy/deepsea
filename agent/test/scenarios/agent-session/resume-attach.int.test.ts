// 场景测试：agent-session / 接上一个旧对话、同一个对话同时只有一个会话
// 依据：p1a-session-interaction 的 delta spec（agent-session）；p1a design.md 决策 1（claudeSessionId、接上已有会话）、
// 决策 3（resume 之前先查会话记录，findConversation 可注入）、决策 11（回放会把对话 ID 换成启动参数里的）。
// 「打开一个已休眠的对话」在第 6 组测。
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  claudeSessionIdOf,
  events,
  exited,
  expectNoReplayErrors,
  fails,
  fakeFindConversation,
  getSession,
  initEvents,
  isDelta,
  isResult,
  listSessions,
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

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-session / 接上一个旧对话 / 接上一个已关闭的对话', () => {
  test('A 关闭后以相同 cwd、A 的 claudeSessionId 作为 resume 打开：新 sid，claudeSessionId 等于 resume，attached 为 false；claude 以 resume 启动，回复正常，初始化消息的 session_id 等于 resume', async () => {
    // resume-1：第一个进程跑一轮；resume-2：第二个进程以 resume 接上再跑一轮（写入顺序都是 initialize → user）
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const records = fakeFindConversation();
    const { agent, client } = await setup(cleanups, { claude: seq, findConversation: records.find });
    const cwd = makeTempDir('resume-cwd');

    const a = await openSession(client, { cwd });
    const idA = claudeSessionIdOf(a);
    await subscribe(client, a, 0);
    await send(client, a, 'remember 42');
    await waitForResults(client, a, 1);
    expect(await ok(client, 'session.close', { sid: a })).toEqual({});
    await waitUntil(() => exited(seq.spawns[0]!.proc), 5000, 'first claude exit');
    // 会话记录这时已经写进磁盘（宿主机上由假实现代替）
    records.known.add(idA);

    const result = await ok(client, 'session.open', { cwd, resume: idA });
    expect(result).toEqual({ sid: expect.any(String), claudeSessionId: idA, attached: false });
    const b = result.sid as string;
    expect(b).not.toBe(a);

    // 先在这个工作目录下查了这个对话的会话记录
    expect(records.calls).toContainEqual({ claudeSessionId: idA, cwd: path.resolve(cwd) });

    // claude 以接续该对话的方式启动：第二次启动带 --resume=<A 的 claudeSessionId>
    await waitUntil(() => seq.spawns.length >= 2, 5000, 'second claude spawn');
    expect(argValue(seq.spawns[0]!.args, '--session-id')).toBe(idA);
    expect(argValue(seq.spawns[1]!.args, '--resume')).toBe(idA);

    // 发一条消息后正常得到回复；初始化消息的 session_id 等于 resume
    await subscribe(client, b, 0);
    await send(client, b, 'what number?');
    await waitForResults(client, b, 1);
    expect(events(client, b).filter(isResult).at(-1)!.msg.subtype).toBe('success');
    const inits = initEvents(client, b);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.msg.session_id).toBe(idA);

    // A 仍是已结束；B 空闲；列表里两个会话的 claudeSessionId 都是 idA
    expect(await getSession(client, a)).toMatchObject({ state: 'ended', claudeSessionId: idA });
    expect(await getSession(client, b)).toMatchObject({ state: 'idle', claudeSessionId: idA, pending: 0 });
    expect(seq.spawns).toHaveLength(2);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 接上一个旧对话 / 对话不存在', () => {
  test('以该 cwd 下没有会话记录的 UUID 作为 resume：返回 NO_SUCH_CONVERSATION，不启动 claude 进程，message 里不含工作目录的路径', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    // 假实现什么对话都不认得
    const records = fakeFindConversation();
    const { client } = await setup(cleanups, { claude: seq, findConversation: records.find });
    const cwd = makeTempDir('noconv-cwd');
    const resume = randomUUID();

    const error = await fails(client, 'session.open', { cwd, resume }, 'NO_SUCH_CONVERSATION');
    // 确实是查过会话记录、查不到才拒绝的
    expect(records.calls).toContainEqual({ claudeSessionId: resume, cwd: path.resolve(cwd) });

    // 错误信息里不出现路径：完整路径（两种分隔符写法）和末段目录名都不出现
    const message = String(error.message ?? '');
    const resolved = path.resolve(cwd);
    for (const p of [cwd, resolved, resolved.replace(/\\/g, '/'), path.basename(cwd)]) {
      expect(message).not.toContain(p);
    }
    expect(JSON.stringify(error)).not.toContain(path.basename(cwd));

    // 给异步启动留一点时间，确认确实没有启动
    await sleep(200);
    expect(seq.spawns).toHaveLength(0);
    expect(seq.errors).toEqual([]);
    expect(await listSessions(client)).toEqual([]);
  });
});

describe('agent-session / 同一个对话同时只有一个会话 / 打开一个正在回复的对话', () => {
  // 规格没有说接上已有会话之前要查会话记录：假实现认得或不认得这个对话，结果都应当一样
  test.each([
    ['查会话记录的假实现认得这个对话', true],
    ['查会话记录的假实现不认得这个对话', false],
  ])('A 正在回复时以 A 的 claudeSessionId 作为 resume 打开（%s）：返回 A 的 sid，attached 为 true，没有再启动 claude，A 的这一轮照常结束', async (_label, knows) => {
    // interrupt 录制：回复停在第一段增量之后，直到真的发来中断，所以 A 一直是 running。
    // sequence 只有一份：中转端要是再启动 claude，那次启动以 1 退出并记进 seq.errors
    const seq = createReplaySpawnSequence([loadRecording('interrupt')]);
    const records = fakeFindConversation();
    const { agent, client } = await setup(cleanups, { claude: seq, findConversation: records.find });

    const a = await openSession(client);
    const idA = claudeSessionIdOf(a);
    if (knows) records.known.add(idA);
    await subscribe(client, a, 0);
    await send(client, a, 'count to 300');
    await waitForEvent(client, a, isDelta);
    // 前提：A 确实正在回复
    expect(events(client, a).some(isResult)).toBe(false);
    expect((await getSession(client, a)).state).toBe('running');

    expect(await ok(client, 'session.open', { resume: idA })).toEqual({ sid: a, claudeSessionId: idA, attached: true });

    // 没有再启动 claude，也没有多出会话；A 仍在回复
    await sleep(200);
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    const sessions = await listSessions(client);
    expect(sessions.map((s) => s.sid)).toEqual([a]);
    expect(sessions[0]).toMatchObject({ state: 'running', claudeSessionId: idA });
    expect(events(client, a).some(isResult)).toBe(false);

    // A 的这一轮照常结束（interrupt 录制里这一轮以中断结束），之后照常可用
    expect(await ok(client, 'session.interrupt', { sid: a })).toEqual({});
    await waitForResults(client, a, 1);
    expect((await getSession(client, a)).state).toBe('idle');
    await send(client, a, 'again');
    await waitForResults(client, a, 2);
    expect(events(client, a).filter(isResult)[1]!.msg.subtype).toBe('success');
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
