// 场景测试：agent-session / 分叉对话
// 依据：openspec/changes/p1c-desktop-client/specs/agent-session/spec.md「分叉对话」（以及「同一个对话同时只有一个会话」
// 里"带 forkAt 时开的是一个新对话，不接到已有的会话上"、「默认系统提示和思考摘要」里"分叉也包括在内"）；
// design.md 决策 6「分叉」（openNew 先查 findConversation 再查 findMessage，任一查不到 NO_SUCH_CONVERSATION；
// 带 forkAt 不接到已有会话；新 ID 由中转端生成）、决策 7（session.open 的 forkAt）、决策 14（录制 fork-1、fork-2，
// startTestAgent 的 findMessage 注入）。
//
// 用到的录制（packages/test-kit/recordings/README.md）：
// - fork-1：两轮对话，SDK 依次写入 initialize → user → user；第一轮 assistant 的 uuid 就是 fork-2 的分叉点；
// - fork-2：以分叉方式启动（--resume=、--resume-session-at=、--fork-session、--session-id=），写入 initialize → user；
//   回放把录制里的对话 ID 换成这次启动参数里 --session-id 的值；
// - resume-2：以 --resume 接上，写入 initialize → user（"分叉后接上"的第三次启动用）；
// - interrupt：回复停在第一段增量之后，直到真的发来中断（"分叉正在回复的对话"里让 A 一直在回复）。
// 启动参数的写法按录制 fork-2 meta 行里的真实参数：都是一个参数 `--x=y`，`--fork-session` 不带值。
//
// 「分叉后还没发消息就休眠」：宿主机上由假 findConversation 对新 ID 返回 false 表示 claude 没写下记录；
// claude 真实是否写记录由第 16 组端到端测试覆盖（tasks.md 4.2）。
// 休眠靠把 reclaim.idleMs 配短（1000 毫秒，理由见 dormant.int.test.ts 文件头），用到它的用例显式断言前提。
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { ReplaySpawnSequence, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  UUID_PATTERN,
  claudeSessionIdOf,
  events,
  exited,
  expectNoReplayErrors,
  fails,
  fakeFindConversation,
  fakeFindMessage,
  getSession,
  initEvents,
  initializeRequest,
  isDelta,
  isDormant,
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
import type { Ev, FakeFindConversation, FakeFindMessage } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const IDLE_MS = 1000;

const DEFAULT_ARGS = ['--setting-sources=user,project,local', '--thinking=adaptive', '--thinking-display=summarized'];

/** 分叉方式启动的参数（规格「分叉对话」）。 */
function forkArgs(from: string, at: string, newId: string): string[] {
  return [`--resume=${from}`, `--resume-session-at=${at}`, '--fork-session', `--session-id=${newId}`];
}

const isAssistant = (e: Ev): boolean => e.msg?.type === 'assistant';

interface ConversationA {
  sid: string;
  id: string;
  /** 第一轮 assistant 消息的 uuid。 */
  forkAt: string;
}

/**
 * 用 fork-1 跑出对话 A 的两轮（A 保持空闲，不关闭），返回 A 的 sid、对话 ID 和第一轮 assistant 的 uuid。
 * 会话记录这时已经写进磁盘（宿主机上由假实现代替）：两个假实现都认得 A 和这条消息。
 * 断言前提：两轮期间 A 没有休眠，claude 只启动过一次。
 */
async function runConversationA(
  client: TestConnection,
  seq: ReplaySpawnSequence,
  cwd: string,
  records: FakeFindConversation,
  messages: FakeFindMessage,
): Promise<ConversationA> {
  const sid = await openSession(client, { cwd });
  const id = claudeSessionIdOf(sid);
  await subscribe(client, sid, 0);
  await send(client, sid, 'Remember the word walnut.');
  await waitForResults(client, sid, 1);
  await send(client, sid, 'Now also remember the word maple.');
  await waitForResults(client, sid, 2);
  const evs = events(client, sid);
  expect(evs.some(isDormant()), 'A went dormant during its two turns').toBe(false);
  expect(seq.spawns, 'claude was spawned more than once during A').toHaveLength(1);
  const firstResult = evs.find(isResult)!;
  const firstAssistant = evs.find((e) => isAssistant(e) && e.seq < firstResult.seq);
  expect(firstAssistant, 'A has no assistant message in its first turn').toBeDefined();
  const forkAt = firstAssistant!.msg.uuid as string;
  expect(forkAt).toMatch(UUID_PATTERN);
  records.known.add(id);
  messages.add(id, forkAt);
  return { sid, id, forkAt };
}

/** 断言 session.open 的结果是分叉出的新会话：新 sid（不同于 A），claudeSessionId 是不同于 A 的 UUID，attached 为 false。返回结果。 */
function expectForkResult(result: any, a: { sid: string; id: string }): { sid: string; claudeSessionId: string } {
  expect(result).toEqual({ sid: expect.any(String), claudeSessionId: expect.stringMatching(UUID_PATTERN), attached: false });
  expect(result.sid).not.toBe(a.sid);
  expect(result.claudeSessionId.toLowerCase()).not.toBe(a.id.toLowerCase());
  return result;
}

describe('agent-session / 分叉对话 / 分叉一个对话', () => {
  test('A 有两轮，以 A 的 cwd、claudeSessionId 作为 resume、第一轮 assistant 的 uuid 作为 forkAt 打开再发一条消息：新 sid，claudeSessionId 是不同于 A 的 UUID，attached 为 false；启动参数带 --resume、--resume-session-at、--fork-session、--session-id；初始化消息的 session_id 等于返回的 claudeSessionId', async () => {
    const seq = createReplaySpawnSequence([loadRecording('fork-1'), loadRecording('fork-2')]);
    const records = fakeFindConversation();
    const messages = fakeFindMessage();
    const { agent, client } = await setup(cleanups, { claude: seq, findConversation: records.find, findMessage: messages.find });
    const cwd = makeTempDir('fork-cwd');
    const a = await runConversationA(client, seq, cwd, records, messages);

    const b = expectForkResult(await ok(client, 'session.open', { cwd, resume: a.id, forkAt: a.forkAt }), a);

    // 启动前在这个工作目录下查了 resume 的会话记录和 forkAt 这条消息
    expect(records.calls).toContainEqual({ claudeSessionId: a.id, cwd: path.resolve(cwd) });
    expect(messages.calls).toContainEqual({ claudeSessionId: a.id, messageUuid: a.forkAt, cwd: path.resolve(cwd) });

    await subscribe(client, b.sid, 0);
    await send(client, b.sid, 'List every word I asked you to remember.');
    await waitForResults(client, b.sid, 1);
    expect(events(client, b.sid).filter(isResult)[0]!.msg.subtype).toBe('success');

    // 以分叉方式启动
    expect(seq.spawns).toHaveLength(2);
    const proc = seq.spawns[1]!.proc;
    for (const arg of forkArgs(a.id, a.forkAt, b.claudeSessionId)) expect(proc.args, `launch args should contain ${arg}`).toContain(arg);
    // 「默认系统提示和思考摘要」：分叉也包括在内
    for (const arg of DEFAULT_ARGS) expect(proc.args, `launch args should contain ${arg}`).toContain(arg);
    expect(Object.hasOwn(initializeRequest(proc), 'systemPrompt')).toBe(false);

    // 初始化消息的 session_id 等于返回的 claudeSessionId
    const inits = initEvents(client, b.sid);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.msg.session_id).toBe(b.claudeSessionId);

    // 原对话的会话不受影响：A 仍是空闲，claudeSessionId 不变；两个会话都在列表里
    expect(await getSession(client, a.sid)).toMatchObject({ state: 'idle', claudeSessionId: a.id });
    expect(await getSession(client, b.sid)).toMatchObject({ state: 'idle', claudeSessionId: b.claudeSessionId });
    expect((await listSessions(client)).map((s) => s.sid).sort()).toEqual([a.sid, b.sid].sort());
    // A 的 claude 进程没有被结束
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 分叉对话 / 分叉正在回复的对话', () => {
  test('A 正在回复时以 A 的 claudeSessionId 作为 resume、带 forkAt 打开：返回不同于 A 的新 sid，attached 为 false；A 的这一轮照常结束，A 的 claudeSessionId 不变', async () => {
    // interrupt 录制：A 的回复停在第一段增量之后，直到真的发来中断，所以 A 一直是 running
    const seq = createReplaySpawnSequence([loadRecording('interrupt'), loadRecording('fork-2')]);
    const records = fakeFindConversation();
    const messages = fakeFindMessage();
    const { agent, client } = await setup(cleanups, { claude: seq, findConversation: records.find, findMessage: messages.find });
    const cwd = makeTempDir('fork-running-cwd');

    const aSid = await openSession(client, { cwd });
    const a = { sid: aSid, id: claudeSessionIdOf(aSid) };
    await subscribe(client, a.sid, 0);
    await send(client, a.sid, 'count to 300');
    await waitForEvent(client, a.sid, isDelta);
    // 前提：A 确实正在回复
    expect(events(client, a.sid).some(isResult)).toBe(false);
    expect((await getSession(client, a.sid)).state).toBe('running');
    // A 的会话记录里有这条消息（宿主机上由假实现代替）
    const forkAt = randomUUID();
    records.known.add(a.id);
    messages.add(a.id, forkAt);

    const b = expectForkResult(await ok(client, 'session.open', { cwd, resume: a.id, forkAt }), a);

    // A 仍在回复，没有被接上、也没有被打断
    await sleep(200);
    expect(events(client, a.sid).some(isResult)).toBe(false);
    expect(await getSession(client, a.sid)).toMatchObject({ state: 'running', claudeSessionId: a.id });
    expect(exited(seq.spawns[0]!.proc)).toBe(false);

    // A 的这一轮照常结束（interrupt 录制里这一轮以中断结束），之后 claudeSessionId 不变
    expect(await ok(client, 'session.interrupt', { sid: a.sid })).toEqual({});
    await waitForResults(client, a.sid, 1);
    expect(await getSession(client, a.sid)).toMatchObject({ state: 'idle', claudeSessionId: a.id });
    expect(await getSession(client, b.sid)).toMatchObject({ claudeSessionId: b.claudeSessionId });
    expect(seq.spawns.length).toBeLessThanOrEqual(2);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 分叉对话 / 分叉后接上', () => {
  test('分叉出的会话发过一条消息之后休眠，再发一条消息：新的 claude 进程以接上新对话的方式启动，带 --resume=<新对话的 ID>，不带 --fork-session 和 --resume-session-at', async () => {
    const seq = createReplaySpawnSequence([loadRecording('fork-1'), loadRecording('fork-2'), loadRecording('resume-2')]);
    const records = fakeFindConversation();
    const messages = fakeFindMessage();
    const { agent, client } = await setup(cleanups, {
      claude: seq,
      findConversation: records.find,
      findMessage: messages.find,
      reclaim: { idleMs: IDLE_MS },
    });
    const cwd = makeTempDir('fork-resume-cwd');
    const a = await runConversationA(client, seq, cwd, records, messages);

    const b = expectForkResult(await ok(client, 'session.open', { cwd, resume: a.id, forkAt: a.forkAt }), a);
    await subscribe(client, b.sid, 0);
    await send(client, b.sid, 'List every word I asked you to remember.');
    await waitForResults(client, b.sid, 1);
    // 前提：B 第一轮结束前没有休眠，B 只启动过一次 claude（以分叉方式）
    const bEvents = events(client, b.sid);
    const bFirstResult = bEvents.find(isResult)!;
    expect(bEvents.filter((e) => e.seq < bFirstResult.seq).some(isDormant()), 'B went dormant before its first turn ended').toBe(false);
    expect(seq.spawns).toHaveLength(2);
    expect(seq.spawns[1]!.args).toContain('--fork-session');
    // 发过消息之后 claude 已为新对话写下会话记录（宿主机上由假实现代替）
    records.known.add(b.claudeSessionId);

    await waitForEvent(client, b.sid, isDormant('idle'), { timeoutMs: 3000 });
    await waitUntil(() => exited(seq.spawns[1]!.proc), 2000, 'forked claude exit');

    const from = client.frames.length;
    await send(client, b.sid, 'again');
    await waitForResults(client, b.sid, 1, { from });
    expect(events(client, b.sid, from).filter(isResult)[0]!.msg.subtype).toBe('success');
    expect(seq.spawns).toHaveLength(3);
    const args = seq.spawns[2]!.args;
    expect(argValue(args, '--resume')).toBe(b.claudeSessionId);
    expect(args).not.toContain('--fork-session');
    expect(args.some((x) => x === '--resume-session-at' || x.startsWith('--resume-session-at='))).toBe(false);
    // 初始化消息报告的仍是新对话的 ID
    expect(initEvents(client, b.sid, from).at(-1)!.msg.session_id).toBe(b.claudeSessionId);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 分叉对话 / 分叉后还没发消息就休眠', () => {
  test('分叉出的会话还没发过消息就休眠，claude 也没有为新对话写下会话记录，再发一条消息：新的 claude 进程仍以分叉方式启动，启动参数和第一次相同', async () => {
    const seq = createReplaySpawnSequence([loadRecording('fork-1'), loadRecording('fork-2'), loadRecording('fork-2')]);
    const records = fakeFindConversation();
    const messages = fakeFindMessage();
    const { agent, client } = await setup(cleanups, {
      claude: seq,
      findConversation: records.find,
      findMessage: messages.find,
      reclaim: { idleMs: IDLE_MS },
    });
    const cwd = makeTempDir('fork-dormant-cwd');
    const a = await runConversationA(client, seq, cwd, records, messages);

    const b = expectForkResult(await ok(client, 'session.open', { cwd, resume: a.id, forkAt: a.forkAt }), a);
    // 假 findConversation 不认得新 ID：claude 没有为新对话写下会话记录
    await subscribe(client, b.sid, 0);
    await waitForEvent(client, b.sid, isDormant('idle'), { timeoutMs: 3000 });
    // 前提：休眠之前 B 启动过一次 claude（以分叉方式），这个进程已退出
    expect(seq.spawns).toHaveLength(2);
    await waitUntil(() => exited(seq.spawns[1]!.proc), 2000, 'forked claude exit');
    const firstArgs = seq.spawns[1]!.args;
    for (const arg of forkArgs(a.id, a.forkAt, b.claudeSessionId)) expect(firstArgs, `first launch args should contain ${arg}`).toContain(arg);
    expect(records.known.has(b.claudeSessionId)).toBe(false);

    const from = client.frames.length;
    await send(client, b.sid, 'List every word I asked you to remember.');
    await waitForResults(client, b.sid, 1, { from });
    expect(events(client, b.sid, from).filter(isResult)[0]!.msg.subtype).toBe('success');
    expect(seq.spawns).toHaveLength(3);
    const args = seq.spawns[2]!.args;
    for (const arg of forkArgs(a.id, a.forkAt, b.claudeSessionId)) expect(args, `second launch args should contain ${arg}`).toContain(arg);
    expect(args).toEqual(firstArgs);
    expect(initEvents(client, b.sid, from).at(-1)!.msg.session_id).toBe(b.claudeSessionId);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 分叉对话 / 分叉点不在对话里', () => {
  test('以存在的对话作为 resume、以对话记录里没有的 UUID 作为 forkAt：返回 NO_SUCH_CONVERSATION，不启动 claude 进程，message 里不含工作目录的路径', async () => {
    const seq = createReplaySpawnSequence([loadRecording('fork-2')]);
    const resume = randomUUID();
    // 对话存在；这个对话的记录里没有任何假实现认得的消息
    const records = fakeFindConversation([resume]);
    const messages = fakeFindMessage();
    const { client } = await setup(cleanups, { claude: seq, findConversation: records.find, findMessage: messages.find });
    const cwd = makeTempDir('fork-noat-cwd');
    const forkAt = randomUUID();

    const error = await fails(client, 'session.open', { cwd, resume, forkAt }, 'NO_SUCH_CONVERSATION');
    // 确实是查过这条消息、查不到才拒绝的
    expect(messages.calls).toContainEqual({ claudeSessionId: resume, messageUuid: forkAt, cwd: path.resolve(cwd) });

    const message = String(error.message ?? '');
    const resolved = path.resolve(cwd);
    for (const p of [cwd, resolved, resolved.replace(/\\/g, '/'), path.basename(cwd)]) expect(message).not.toContain(p);
    expect(JSON.stringify(error)).not.toContain(path.basename(cwd));

    await sleep(200);
    expect(seq.spawns).toHaveLength(0);
    expect(seq.errors).toEqual([]);
    expect(await listSessions(client)).toEqual([]);
  });

  test('（需求正文）resume 在这个工作目录下没有会话记录、带 forkAt：返回 NO_SUCH_CONVERSATION，不启动 claude 进程，message 里不含工作目录的路径', async () => {
    const seq = createReplaySpawnSequence([loadRecording('fork-2')]);
    const resume = randomUUID();
    const forkAt = randomUUID();
    // 查会话记录的假实现不认得这个对话；查消息的假实现认得（被拒只能是因为对话不存在）
    const records = fakeFindConversation();
    const messages = fakeFindMessage();
    messages.add(resume, forkAt);
    const { client } = await setup(cleanups, { claude: seq, findConversation: records.find, findMessage: messages.find });
    const cwd = makeTempDir('fork-noconv-cwd');

    const error = await fails(client, 'session.open', { cwd, resume, forkAt }, 'NO_SUCH_CONVERSATION');
    expect(records.calls).toContainEqual({ claudeSessionId: resume, cwd: path.resolve(cwd) });
    const resolved = path.resolve(cwd);
    for (const p of [cwd, resolved, resolved.replace(/\\/g, '/'), path.basename(cwd)]) expect(String(error.message ?? '')).not.toContain(p);
    expect(JSON.stringify(error)).not.toContain(path.basename(cwd));

    await sleep(200);
    expect(seq.spawns).toHaveLength(0);
    expect(await listSessions(client)).toEqual([]);
  });
});

describe('agent-session / 分叉对话 / 分叉参数不合法', () => {
  test.each([
    ['带 forkAt 但不带 resume', () => ({ forkAt: randomUUID() })],
    ['forkAt 不是 UUID', () => ({ resume: randomUUID(), forkAt: 'not-a-uuid' })],
    ['forkAt 是 UUID 少一位', () => ({ resume: randomUUID(), forkAt: randomUUID().slice(0, -1) })],
    ['forkAt 不是字符串', () => ({ resume: randomUUID(), forkAt: 42 })],
  ])('%s：返回 BAD_REQUEST，不启动 claude 进程', async (_label, makeParams) => {
    const seq = createReplaySpawnSequence([loadRecording('fork-2')]);
    // 两个假实现认得任何对话和消息：被拒只能是因为参数
    const { client } = await setup(cleanups, { claude: seq, findConversation: async () => true, findMessage: async () => true });

    await fails(client, 'session.open', makeParams(), 'BAD_REQUEST');
    await sleep(200);
    expect(seq.spawns).toHaveLength(0);
    expect(await listSessions(client)).toEqual([]);
  });
});
