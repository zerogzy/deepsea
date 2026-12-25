// 场景测试：agent-session / 默认系统提示和思考摘要、附加系统提示、按对话禁用 Skill、按对话禁用 MCP 服务器
// 依据：openspec/changes/p1c-desktop-client/specs/agent-session/spec.md 的这四条需求；
// design.md 决策 6「参数校验」「SessionSettings」「startRun 每次都传」、决策 7（session.open 的新参数）、
// 决策 14（录制 thinking；回放能拿到启动参数 ReplayProcess.args 和 SDK 写入的每一行 inputs）。
// 接口：@deepsea/protocol 的 MethodSpec['session.open']（appendSystemPrompt、disabledSkills、disabledMcpServers）、
// MAX_APPEND_SYSTEM_PROMPT_BYTES、MAX_DISABLED_ENTRIES、MAX_DISABLED_NAME_LENGTH。
//
// 启动参数的写法按录制 meta 行里的真实参数（thinking.jsonl 等）和 SDK 0.3.330 的 sdk.mjs 核对过：
// - 选项写成一个参数 `--x=y`：`--setting-sources=user,project,local`、`--thinking=adaptive`、`--thinking-display=summarized`；
// - disallowedTools 写成一个参数 `--disallowedTools=<值1>,<值2>`（session-helpers 的 disallowedToolsArg 拆开）；
// - 系统提示走 initialize 控制请求：preset 时请求里没有 systemPrompt 字段，带 append 时有 appendSystemPrompt 字段。
//
// "休眠后唤醒/接上"的场景把 reclaim.idleMs 配短让会话休眠，再发消息，断言第二次启动的参数和初始化请求。
// idleMs 取 1000 毫秒的理由见 dormant.int.test.ts 文件头；第一轮结束后用 expectAwakeThroughFirstTurn 断言前提。
// 录制 resume-1、resume-2 的写入顺序都是 initialize → user（recordings/README.md）。
// 参数校验的细节（边界值、规范化）在 packages/protocol/test/scenarios/agent-session/open-params.test.ts；
// 这里只按场景断言中转端返回 BAD_REQUEST、不启动 claude 进程。
import { afterEach, describe, expect, test } from 'vitest';
import { MAX_APPEND_SYSTEM_PROMPT_BYTES, MAX_DISABLED_ENTRIES, MAX_DISABLED_NAME_LENGTH } from '@deepsea/protocol';
import { argValue, createReplaySpawnSequence, loadRecording, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayProcess, ReplaySpawnSequence, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  claudeSessionIdOf,
  disallowedToolsArg,
  events,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  fails,
  fakeFindConversation,
  initializeRequest,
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
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const IDLE_MS = 1000;

/** 规格「默认系统提示和思考摘要」要求每次启动都带的参数（按 SDK 的写法，一个参数 `--x=y`）。 */
const DEFAULT_ARGS = ['--setting-sources=user,project,local', '--thinking=adaptive', '--thinking-display=summarized'];

/** 断言这次启动满足「默认系统提示和思考摘要」：启动参数带三个默认参数；初始化请求里没有 systemPrompt。 */
function expectDefaultStart(proc: ReplayProcess): void {
  for (const a of DEFAULT_ARGS) expect(proc.args, `launch args should contain ${a}`).toContain(a);
  expect(Object.hasOwn(initializeRequest(proc), 'systemPrompt'), 'initialize request should not carry systemPrompt').toBe(false);
}

/** 订阅、跑一轮（断言这一轮结束前没休眠过、只启动过一次 claude）、等它因空闲休眠、等第一个 claude 退出。 */
async function runUntilDormant(client: TestConnection, sid: string, seq: ReplaySpawnSequence): Promise<void> {
  await subscribe(client, sid, 0);
  await send(client, sid, 'remember 42');
  await waitForResults(client, sid, 1);
  expectAwakeThroughFirstTurn(client, sid, seq);
  await waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
  await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'first claude exit');
}

/** 向已休眠的会话发一条消息，等这一轮结束，断言唤醒时启动了第二个 claude，返回它。 */
async function wakeWithMessage(client: TestConnection, sid: string, seq: ReplaySpawnSequence): Promise<ReplayProcess> {
  const from = client.frames.length;
  await send(client, sid, 'what number?');
  await waitForResults(client, sid, 1, { from });
  expect(events(client, sid, from).filter(isResult)[0]!.msg.subtype).toBe('success');
  expect(seq.spawns).toHaveLength(2);
  return seq.spawns[1]!.proc;
}

/** 开一个会话、发一条消息、等这一轮结束，返回 claude 进程（只启动过一次）。 */
async function openAndRunOneTurn(client: TestConnection, seq: ReplaySpawnSequence, params?: Record<string, unknown>): Promise<ReplayProcess> {
  const sid = await openSession(client, params);
  await subscribe(client, sid, 0);
  await send(client, sid, 'ping');
  await waitForResults(client, sid, 1);
  expect(events(client, sid).filter(isResult).at(-1)!.msg.subtype).toBe('success');
  expect(seq.spawns).toHaveLength(1);
  return seq.spawns[0]!.proc;
}

/** 断言 session.open 以 BAD_REQUEST 失败，且没有启动 claude 进程、没有留下会话。 */
async function expectRejectedWithoutSpawn(params: Record<string, unknown>): Promise<void> {
  const seq = createReplaySpawnSequence([loadRecording('single')]);
  const { client } = await setup(cleanups, { claude: seq, findConversation: async () => true, findMessage: async () => true });
  await fails(client, 'session.open', params, 'BAD_REQUEST');
  // 给异步启动留一点时间，确认确实没有启动
  await sleep(200);
  expect(seq.spawns).toHaveLength(0);
  expect(await listSessions(client)).toEqual([]);
}

// ---- 默认系统提示和思考摘要 ----

describe('agent-session / 默认系统提示和思考摘要 / 开新对话', () => {
  test('不带 appendSystemPrompt 开会话再发一条消息：启动参数有 --setting-sources=user,project,local、--thinking=adaptive、--thinking-display=summarized；初始化请求里没有 systemPrompt，也没有 appendSystemPrompt', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const proc = await openAndRunOneTurn(client, seq);

    expectDefaultStart(proc);
    expect(Object.hasOwn(initializeRequest(proc), 'appendSystemPrompt')).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 默认系统提示和思考摘要 / 休眠后唤醒', () => {
  test('会话休眠后发一条消息：新的 claude 进程的启动参数和初始化请求同样满足「开新对话」的要求', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client);
    await runUntilDormant(client, sid, seq);

    const proc = await wakeWithMessage(client, sid, seq);
    // 前提：确实是唤醒（接上同一个对话），不是又开了新对话
    expect(argValue(proc.args, '--resume')).toBe(claudeSessionIdOf(sid));
    expectDefaultStart(proc);
    expect(Object.hasOwn(initializeRequest(proc), 'appendSystemPrompt')).toBe(false);
    // 第一次启动也满足
    expectDefaultStart(seq.spawns[0]!.proc);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 默认系统提示和思考摘要 / （需求正文）接上旧对话也包括在内', () => {
  test('以 resume 接上一个已关闭的对话：claude 的启动参数和初始化请求满足「开新对话」的要求', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const records = fakeFindConversation();
    const { agent, client } = await setup(cleanups, { claude: seq, findConversation: records.find });
    const cwd = makeTempDir('defaults-resume-cwd');
    const a = await openSession(client, { cwd });
    const idA = claudeSessionIdOf(a);
    await subscribe(client, a, 0);
    await send(client, a, 'remember 42');
    await waitForResults(client, a, 1);
    expect(await ok(client, 'session.close', { sid: a })).toEqual({});
    await waitUntil(() => exited(seq.spawns[0]!.proc), 5000, 'first claude exit');
    records.known.add(idA);

    const b = (await ok(client, 'session.open', { cwd, resume: idA })).sid as string;
    await subscribe(client, b, 0);
    await send(client, b, 'what number?');
    await waitForResults(client, b, 1);
    expect(seq.spawns).toHaveLength(2);
    const proc = seq.spawns[1]!.proc;
    expect(argValue(proc.args, '--resume')).toBe(idA);
    expectDefaultStart(proc);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 默认系统提示和思考摘要 / 收到思考摘要', () => {
  test('claude 在一轮里输出思考摘要：事件流里 assistant 消息带 thinking 内容块，思考文本非空', async () => {
    // thinking 录制：要求逐步推理的乘法题，assistant 里有非空的 thinking 块（recordings/README.md）。
    // 回放不管启动参数都会吐出思考块，所以同时断言启动参数要求了思考摘要（真实 claude 输出摘要的前提）。
    const seq = createReplaySpawnSequence([loadRecording('thinking')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'What is 3847 * 2963? Think it through step by step.');
    await waitForResults(client, sid, 1);

    expect(seq.spawns[0]!.args).toContain('--thinking=adaptive');
    expect(seq.spawns[0]!.args).toContain('--thinking-display=summarized');
    const thinkingBlocks = events(client, sid)
      .filter((e: Ev) => e.msg?.type === 'assistant' && Array.isArray(e.msg?.message?.content))
      .flatMap((e) => e.msg.message.content as any[])
      .filter((c) => c?.type === 'thinking');
    expect(thinkingBlocks.length).toBeGreaterThan(0);
    expect(thinkingBlocks.some((c) => typeof c.thinking === 'string' && c.thinking.trim() !== '')).toBe(true);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

// ---- 附加系统提示 ----

describe('agent-session / 附加系统提示 / 带附加系统提示', () => {
  test('以 appendSystemPrompt 为「请用中文回答」开会话再发一条消息：初始化请求里 appendSystemPrompt 为「请用中文回答」，没有 systemPrompt', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const proc = await openAndRunOneTurn(client, seq, { appendSystemPrompt: '请用中文回答' });

    const init = initializeRequest(proc);
    expect(init.appendSystemPrompt).toBe('请用中文回答');
    expect(Object.hasOwn(init, 'systemPrompt')).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 附加系统提示 / （需求正文）空字符串等同于不带', () => {
  test('以 appendSystemPrompt 为空字符串开会话再发一条消息：初始化请求里没有 appendSystemPrompt，也没有 systemPrompt', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const proc = await openAndRunOneTurn(client, seq, { appendSystemPrompt: '' });

    const init = initializeRequest(proc);
    expect(Object.hasOwn(init, 'appendSystemPrompt')).toBe(false);
    expect(Object.hasOwn(init, 'systemPrompt')).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 附加系统提示 / 休眠后接上仍带同一份', () => {
  test('带 appendSystemPrompt 开的会话休眠后发一条消息：新的 claude 进程的初始化请求里 appendSystemPrompt 和开会话时带的相同', async () => {
    const append = '请用中文回答。\n回答尽量简短。';
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client, { appendSystemPrompt: append });
    await runUntilDormant(client, sid, seq);
    expect(initializeRequest(seq.spawns[0]!.proc).appendSystemPrompt).toBe(append);

    const proc = await wakeWithMessage(client, sid, seq);
    expect(argValue(proc.args, '--resume')).toBe(claudeSessionIdOf(sid));
    const init = initializeRequest(proc);
    expect(init.appendSystemPrompt).toBe(append);
    expect(Object.hasOwn(init, 'systemPrompt')).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 附加系统提示 / 附加系统提示不合法', () => {
  test.each([
    ['按 UTF-8 超过 32768 字节（ASCII）', { appendSystemPrompt: 'a'.repeat(MAX_APPEND_SYSTEM_PROMPT_BYTES + 1) }],
    // 每个「中」3 字节：字符数不到 32768，字节数超过
    ['按 UTF-8 超过 32768 字节（多字节字符）', { appendSystemPrompt: '中'.repeat(Math.floor(MAX_APPEND_SYSTEM_PROMPT_BYTES / 3) + 1) }],
    ['含 NUL 字符', { appendSystemPrompt: '请用中文\u0000回答' }],
    ['不是字符串（数字）', { appendSystemPrompt: 1 }],
    ['不是字符串（数组）', { appendSystemPrompt: ['请用中文回答'] }],
    ['不是字符串（null）', { appendSystemPrompt: null }],
  ])('appendSystemPrompt %s：返回 BAD_REQUEST，不启动 claude 进程', async (_label, params) => {
    await expectRejectedWithoutSpawn(params);
  });
});

// ---- 按对话禁用 Skill ----

describe('agent-session / 按对话禁用 Skill / 禁用两个 Skill', () => {
  test('以 disabledSkills 为 ["design:ux-copy","pdf"] 开会话再发一条消息：启动参数的 --disallowedTools 里有 Skill(design:ux-copy) 和 Skill(pdf)', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const proc = await openAndRunOneTurn(client, seq, { disabledSkills: ['design:ux-copy', 'pdf'] });

    expect(disallowedToolsArg(proc.args)).toEqual(expect.arrayContaining(['Skill(design:ux-copy)', 'Skill(pdf)']));
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 按对话禁用 Skill / 休眠后接上仍禁用', () => {
  test('带 disabledSkills 开的会话休眠后发一条消息：新的 claude 进程启动参数的 --disallowedTools 里仍有这些 Skill(<名字>)', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client, { disabledSkills: ['design:ux-copy', 'pdf'] });
    await runUntilDormant(client, sid, seq);
    expect(disallowedToolsArg(seq.spawns[0]!.args)).toEqual(expect.arrayContaining(['Skill(design:ux-copy)', 'Skill(pdf)']));

    const proc = await wakeWithMessage(client, sid, seq);
    expect(argValue(proc.args, '--resume')).toBe(claudeSessionIdOf(sid));
    expect(disallowedToolsArg(proc.args)).toEqual(expect.arrayContaining(['Skill(design:ux-copy)', 'Skill(pdf)']));
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 按对话禁用 Skill / Skill 名不合法', () => {
  test.each([
    ['有 a,b', { disabledSkills: ['pdf', 'a,b'] }],
    ['有 x)', { disabledSkills: ['x)'] }],
    ['有空字符串', { disabledSkills: [''] }],
    ['有超过 128 个字符的名字', { disabledSkills: ['s'.repeat(MAX_DISABLED_NAME_LENGTH + 1)] }],
    ['超过 256 项', { disabledSkills: Array.from({ length: MAX_DISABLED_ENTRIES + 1 }, (_, i) => `skill-${i}`) }],
    ['不是数组', { disabledSkills: 'pdf' }],
  ])('disabledSkills %s：返回 BAD_REQUEST，不启动 claude 进程', async (_label, params) => {
    await expectRejectedWithoutSpawn(params);
  });
});

// ---- 按对话禁用 MCP 服务器 ----

describe('agent-session / 按对话禁用 MCP 服务器 / 禁用两个 MCP 服务器', () => {
  test('以 disabledMcpServers 为 ["plugin:design:slack","my-db"] 开会话再发一条消息：启动参数的 --disallowedTools 里有 mcp__plugin_design_slack 和 mcp__my-db', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const proc = await openAndRunOneTurn(client, seq, { disabledMcpServers: ['plugin:design:slack', 'my-db'] });

    expect(disallowedToolsArg(proc.args)).toEqual(expect.arrayContaining(['mcp__plugin_design_slack', 'mcp__my-db']));
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 按对话禁用 MCP 服务器 / 同时禁用 Skill 和 MCP 服务器', () => {
  test('以 disabledSkills 为 ["pdf"]、disabledMcpServers 为 ["my-db"] 开会话再发一条消息：--disallowedTools 里同时有 Skill(pdf) 和 mcp__my-db', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const proc = await openAndRunOneTurn(client, seq, { disabledSkills: ['pdf'], disabledMcpServers: ['my-db'] });

    expect(disallowedToolsArg(proc.args)).toEqual(expect.arrayContaining(['Skill(pdf)', 'mcp__my-db']));
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 按对话禁用 MCP 服务器 / 休眠后接上仍禁用', () => {
  test('带 disabledMcpServers 开的会话休眠后发一条消息：新的 claude 进程启动参数的 --disallowedTools 里仍有这些 mcp__<名字>', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client, { disabledMcpServers: ['plugin:design:slack', 'my-db'] });
    await runUntilDormant(client, sid, seq);
    expect(disallowedToolsArg(seq.spawns[0]!.args)).toEqual(expect.arrayContaining(['mcp__plugin_design_slack', 'mcp__my-db']));

    const proc = await wakeWithMessage(client, sid, seq);
    expect(argValue(proc.args, '--resume')).toBe(claudeSessionIdOf(sid));
    expect(disallowedToolsArg(proc.args)).toEqual(expect.arrayContaining(['mcp__plugin_design_slack', 'mcp__my-db']));
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 按对话禁用 MCP 服务器 / 服务器名不合法', () => {
  test.each([
    ['有 ::（规范化后含 __）', { disabledMcpServers: ['::'] }],
    ['有 a__b', { disabledMcpServers: ['my-db', 'a__b'] }],
    ['有「 x」（规范化后以 _ 开头）', { disabledMcpServers: [' x'] }],
    ['有含换行的名字', { disabledMcpServers: ['my\ndb'] }],
    ['有空字符串', { disabledMcpServers: [''] }],
    ['有超过 128 个字符的名字', { disabledMcpServers: ['m'.repeat(MAX_DISABLED_NAME_LENGTH + 1)] }],
    ['超过 256 项', { disabledMcpServers: Array.from({ length: MAX_DISABLED_ENTRIES + 1 }, (_, i) => `server-${i}`) }],
    ['不是数组', { disabledMcpServers: 'my-db' }],
  ])('disabledMcpServers %s：返回 BAD_REQUEST，不启动 claude 进程', async (_label, params) => {
    await expectRejectedWithoutSpawn(params);
  });
});

