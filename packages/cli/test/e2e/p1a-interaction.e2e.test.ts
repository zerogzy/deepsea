// 端到端测试：P1a 会话交互（tasks 9.1，design.md 决策 11「端到端」）。在 P0 的端到端测试之外补这几项：
//   - 空闲回收后接上（session-idle-reclaim）；
//   - `default` 模式下允许一次 Bash（session-approval、agent-session「按会话选择权限模式」）；
//   - 回答一次 AskUserQuestion（session-approval「回答提问」）；
//   - 切模型（session-control「切换模型」）；
//   - resume 一个不存在的对话得到 NO_SUCH_CONVERSATION，以及关闭后用 claudeSessionId 接上旧对话（agent-session「接上一个旧对话」）。
// 后两项连同休眠后的接上，覆盖中转端 findConversation 的默认实现（SDK 的 getSessionInfo，design.md 决策 3）：
// 真实中转端不注入假的 findConversation，宿主机上的场景测试覆盖不到它。
// 依据：openspec/changes/p1a-session-interaction/specs/{session-idle-reclaim,session-approval,session-control,agent-session}，
// design.md 决策 3、6、7、10、11；接口：packages/protocol/src（方法、事件、错误码）、packages/cli/src/main.ts 文件头
// （chat --resume 和会话提示）、agent/src/config.ts 文件头（reclaim）、packages/test-kit/src/vm.ts（开发 VM 拓扑）。
//
// 拓扑：和 p0-acceptance.e2e.test.ts 相同。宿主机上跑测试网关（startTestGateway，假凭据）和 CLI 子进程；开发 VM 里跑
// 真实中转端和真实 claude（startVmAgent，经 ssh 反向隧道连网关）。大部分步骤走测试自己的原始协议连接
// （gw.connectClient），断言只看协议层的结果；接上旧对话那一步经 CLI 的 chat --resume。
//
// 中转端的空闲时长：startVmAgent 的 reclaim 选项经 scripts/lib/e2e-vm-agent.ts 写进 VM 里中转端的配置文件
// （{"reclaim":{"idleMs":IDLE_MS}}）。没有生效时「空闲回收后接上」会在等休眠时超时失败，不会悄悄通过。
//
// 额度：整个文件开 2 个会话（A 经历一次休眠，前后共 2 个 claude 进程；B 是关闭 A 之后以 resume 接上的），
// 发 5 条消息：A 里 Bash 一条、AskUserQuestion 一条、切模型后一条、休眠后一条，B 里一条。不存在的对话不启动 claude。
// 模型照 P0 文件不指定（用 VM 上 claude 的默认模型）；切模型切到 haiku，之后 A 的两条消息都用 haiku。提示词都要求简短回答。
//
// 和 claude 的不确定行为有关的地方（它是否真的调用 Bash、AskUserQuestion，问几道题），提示词写得明确，
// 断言只看协议层：出现 control_request、tool_name、回答后的 deepsea_request_settled 和 result，不断言回复的文字。
//
// 测试之间有先后依赖：前四项依次在同一个会话 A 上做（省额度）。A 上前面的一项失败后，后面的直接失败并说明原因，
// 不再耗额度、也不用等超时（统一审查第 1 轮功能-C8）。
// 等 result 期间出现的、不是这一步要回答的审批请求（claude 多调了一次工具）一律拒绝，免得这一轮卡到超时。
// 「空闲回收后接上」放在 A 的最后：它要求前面各项之间没有满 IDLE_MS 的空闲（各步都是收到 result 后立即进行下一步）。
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, onTestFailed, test } from 'vitest';
import { ID_PATTERN } from '@deepsea/protocol';
import { startTestGateway, startVmAgent, syncToVm, vmExec } from '../../../test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestGateway, VmAgent, VmAgentOptions } from '../../../test-kit/src/index.ts';
import {
  call,
  Cleanups,
  CLIENT,
  cliEnv,
  ok,
  runCli,
  userMessage,
  waitUntil,
  writeCaFile,
} from '../scenarios/cli-client/helpers.ts';
import type { ListedSession } from '../scenarios/cli-client/helpers.ts';

/** 经开发 VM 的 RPC 比本机慢，给足时间。 */
const RPC_TIMEOUT = 30_000;
/** session.open 要启动 claude（或先查会话记录），比一般 RPC 慢。 */
const OPEN_TIMEOUT = 120_000;
/** 一轮对话（含工具调用）从发出到出现 result。 */
const TURN_TIMEOUT = 180_000;

/**
 * 中转端的空闲时长。要比各步之间的间隔长得多（各步都是收到 result 后立即继续，间隔是几次 RPC 的往返），
 * 免得会话在「切模型」之前就休眠；又不能太长，免得白等。
 */
const IDLE_MS = 15_000;

/** 交给 startVmAgent 的选项：reclaim 写进中转端配置文件的 reclaim 字段（格式见 agent/src/config.ts 文件头）。 */
const AGENT_OPTIONS: VmAgentOptions = { reclaim: { idleMs: IDLE_MS } };

/** 切模型的目标。用 haiku：之后的两条消息最省额度。 */
const NEW_MODEL = 'haiku';

/**
 * Bash 这一步建的目录（VM 上，deepsea-test- 前缀，收尾删除）。用会改文件系统的命令：只读的命令 claude 在 default 模式下
 * 可能不经审批直接执行，那样测试会因为等不到请求而失败（统一审查第 1 轮功能-C3）。
 */
const BASH_DIR = `/tmp/deepsea-test-${randomUUID().slice(0, 8)}-e2ebash`;
const PROMPT_BASH =
  `请用 Bash 工具执行这一条命令：mkdir -p ${BASH_DIR} && echo deepsea-e2e-bash 。只调用一次 Bash，不要使用其他任何工具。` +
  '命令执行完后只回复 OK 两个字母。';
const PROMPT_ASK =
  '请调用 AskUserQuestion 工具问我一个单选问题：题目是“选哪个字母？”，两个选项 A 和 B。只问这一道题，不要使用其他任何工具。' +
  '得到回答后只回复我选的那个字母，不要输出其他内容。';
const PROMPT_SHORT = '只回复 OK 两个字母，不要输出其他任何内容，不要使用任何工具。';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Ev {
  seq: number;
  msg: any;
}

const isSessionFrame = (f: ReceivedFrame, sid: string): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid;

/** 连接上收到的 sid 的全部事件，按到达顺序。 */
const eventsOf = (conn: TestConnection, sid: string): Ev[] =>
  conn.frames.filter((f) => isSessionFrame(f, sid)).map((f) => ({ seq: f.seq as number, msg: f.msg }));

/** 连接上已收到的 sid 的最大序号（还没有事件时为 0）。 */
const lastSeqOf = (conn: TestConnection, sid: string): number => Math.max(0, ...eventsOf(conn, sid).map((e) => e.seq));

/** 等连接上出现 sid 的、序号大于 afterSeq 且满足条件的第一条事件。 */
async function nextEvent(conn: TestConnection, sid: string, afterSeq: number, pred: (msg: any) => boolean, timeoutMs: number, what: string): Promise<Ev> {
  const find = (): Ev | undefined => eventsOf(conn, sid).find((e) => e.seq > afterSeq && pred(e.msg));
  await waitUntil(() => find() !== undefined, timeoutMs, what);
  return find()!;
}

async function listSessions(conn: TestConnection): Promise<ListedSession[]> {
  return (await ok(conn, 'session.list', {}, RPC_TIMEOUT)).sessions as ListedSession[];
}

async function findListed(conn: TestConnection, sid: string): Promise<ListedSession | undefined> {
  return (await listSessions(conn)).find((s) => s.sid === sid);
}

const isResult = (m: any): boolean => m?.type === 'result';
const isInit = (m: any): boolean => m?.type === 'system' && m?.subtype === 'init';
const isPermissionRequest = (m: any): boolean => m?.type === 'control_request' && m?.request?.subtype === 'can_use_tool';
const isSettled = (requestId: string) => (m: any): boolean => m?.type === 'deepsea_request_settled' && m?.request_id === requestId;

/** user 事件里是否带着 toolUseId 这次工具调用的结果。 */
const hasToolResult = (m: any, toolUseId: string): boolean =>
  m?.type === 'user' &&
  Array.isArray(m?.message?.content) &&
  m.message.content.some((c: any) => c?.type === 'tool_result' && c?.tool_use_id === toolUseId);

describe('P1a 端到端：审批、提问、控制指令、空闲回收、接上旧对话', () => {
  const cleanups = new Cleanups();
  let gw: TestGateway;
  let agent: VmAgent;
  let connArgs: string[];
  let env: NodeJS.ProcessEnv;
  /** 测试自己的原始协议连接：开会话 A，从头订阅它，回答请求、发控制指令。 */
  let raw: TestConnection;
  /** 本文件打开、还没关闭的会话，收尾时关闭（只关自己开的）。 */
  const openSids = new Set<string>();

  // 会话 A，由第一个用到它的测试打开
  let sidA: string | undefined;
  let conversationA: string | undefined;
  /** 会话 A 上已经有一项失败了。 */
  let brokenA: string | undefined;
  /** 正在进行的是会话 A 上的第几项：上一项超时后还在轮询的 resultAfter 不再替这一项拒绝请求。 */
  let currentStep = 0;
  /** 已经处理过（预期中的或者拒绝了的）审批请求。 */
  const handledRequests = new Set<string>();

  /** 会话 A 上的一项：前面有一项失败时直接失败；自己失败时记下（含 vitest 的测试超时，所以用 onTestFailed）。 */
  const stepA = (name: string, fn: () => Promise<void>) => async (): Promise<void> => {
    currentStep++;
    onTestFailed(() => {
      brokenA ??= name;
    });
    expect(brokenA, `an earlier step on session A failed (${brokenA}), skipping the rest of session A`).toBeUndefined();
    await fn();
  };

  /** 等 sid 序号大于 afterSeq 的 result；期间没处理过的审批请求都拒绝（claude 多调用的工具）。 */
  async function resultAfter(sid: string, afterSeq: number, what: string): Promise<Ev> {
    const step = currentStep;
    const find = (): Ev | undefined => {
      for (const e of eventsOf(raw, sid)) {
        // 这一项已经结束（超时）、下一项开始了：不替下一项拒绝它的请求
        if (step !== currentStep) break;
        if (e.seq <= afterSeq || !isPermissionRequest(e.msg) || handledRequests.has(e.msg.request_id)) continue;
        handledRequests.add(e.msg.request_id);
        void call(raw, 'session.answer', {
          sid,
          requestId: e.msg.request_id,
          response: { behavior: 'deny', message: 'not expected by the e2e test' },
        }, RPC_TIMEOUT).catch(() => {});
      }
      return eventsOf(raw, sid).find((e) => e.seq > afterSeq && isResult(e.msg));
    };
    await waitUntil(() => find() !== undefined, TURN_TIMEOUT, what);
    return find()!;
  }

  beforeAll(async () => {
    await syncToVm();
    gw = await startTestGateway();
    cleanups.add(() => gw.close());
    agent = await startVmAgent(gw, AGENT_OPTIONS);
    cleanups.add(() => agent.stop());
    const caFile = writeCaFile(gw.ca);
    connArgs = ['--url', `${gw.url}/client`, '--ca', caFile];
    env = cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) });
    raw = await gw.connectClient(CLIENT);
    cleanups.add(async () => void (await raw.close()));
    cleanups.add(async () => {
      for (const sid of openSids) await call(raw, 'session.close', { sid }, RPC_TIMEOUT).catch(() => {});
    });
    // Bash 这一步建的目录
    cleanups.add(async () => void (await vmExec(`rm -rf ${BASH_DIR}`).catch(() => {})));
  }, 900_000);

  afterAll(() => cleanups.run(), 120_000);

  /** 发一条消息并等这一轮的 result，返回这一轮的事件（发出前最后一条之后的，到 result 为止）。 */
  async function turn(sid: string, prompt: string, what: string): Promise<Ev[]> {
    const base = lastSeqOf(raw, sid);
    expect(await ok(raw, 'session.send', { sid, message: userMessage(prompt) }, RPC_TIMEOUT)).toEqual({});
    const result = await resultAfter(sid, base, `result of ${what}`);
    return eventsOf(raw, sid).filter((e) => e.seq > base && e.seq <= result.seq);
  }

  /** 会话 A 的 sid；还没打开时以 default 模式打开并从头订阅。 */
  async function sessionA(): Promise<string> {
    if (sidA !== undefined) return sidA;
    const opened = await ok(raw, 'session.open', { permissionMode: 'default' }, OPEN_TIMEOUT);
    expect(opened.attached).toBe(false);
    expect(opened.claudeSessionId).toMatch(UUID);
    sidA = opened.sid as string;
    conversationA = opened.claudeSessionId as string;
    openSids.add(sidA);
    expect(await ok(raw, 'session.subscribe', { sid: sidA, afterSeq: 0 }, RPC_TIMEOUT)).toEqual({});
    return sidA;
  }

  // agent-session / 接上一个旧对话 / 对话不存在
  // 不启动 claude、不耗额度，放在最前面。真实中转端用 SDK 的 getSessionInfo 查 VM 里的会话记录。
  test('agent-session / 接上一个旧对话 / 对话不存在：随机 UUID 作 resume，返回 NO_SUCH_CONVERSATION，不开会话，错误信息不含路径', async () => {
    const before = await listSessions(raw);
    const res = await call(raw, 'session.open', { resume: randomUUID() }, OPEN_TIMEOUT);
    expect(res.result).toBeUndefined();
    expect(res.error?.code, JSON.stringify(res.error)).toBe('NO_SUCH_CONVERSATION');
    // 错误信息里不出现工作目录的路径（不带 cwd 时是中转端的工作目录，即 VM 里用户的家目录）
    const home = await vmExec('printf %s "$HOME"');
    expect(home.code, home.stderr).toBe(0);
    expect(home.stdout).toMatch(/^\/\S+$/);
    expect(String(res.error?.message)).not.toContain(home.stdout);
    // 没有开出会话
    expect((await listSessions(raw)).map((s) => s.sid).sort()).toEqual(before.map((s) => s.sid).sort());
  }, 180_000);

  // session-approval / 审批和提问请求合成为事件 / 执行命令请求批准
  // session-approval / 回答请求 / 允许
  // session-approval / 请求结束时通知所有订阅者 / 回答后通知
  // agent-session / 按会话选择权限模式 / 默认模式下执行命令要先批准
  // agent-session / 列出会话 / 有待回答的请求
  test('default 模式下允许一次 Bash：出现 Bash 的 control_request，允许后出现工具结果，这一轮以 result 正常结束', stepA('Bash', async () => {
    const sid = await sessionA();
    const base = lastSeqOf(raw, sid);
    expect(await ok(raw, 'session.send', { sid, message: userMessage(PROMPT_BASH) }, RPC_TIMEOUT)).toEqual({});

    const req = await nextEvent(raw, sid, base, isPermissionRequest, TURN_TIMEOUT, 'Bash permission request');
    expect(req.msg.request.tool_name).toBe('Bash');
    expect(typeof req.msg.request.input?.command).toBe('string');
    expect(req.msg.request_id).toMatch(ID_PATTERN);
    const requestId = req.msg.request_id as string;
    handledRequests.add(requestId);
    const toolUseId = req.msg.request.tool_use_id as string;
    expect(typeof toolUseId).toBe('string');

    // 待回答时：会话为 running，pending 为 1；还没有这次工具调用的结果
    expect(await findListed(raw, sid)).toMatchObject({ state: 'running', pending: 1 });
    expect(eventsOf(raw, sid).some((e) => hasToolResult(e.msg, toolUseId)), 'tool result before the answer').toBe(false);

    expect(await ok(raw, 'session.answer', { sid, requestId, response: { behavior: 'allow' } }, RPC_TIMEOUT)).toEqual({});
    const settled = await nextEvent(raw, sid, req.seq, isSettled(requestId), RPC_TIMEOUT, 'request settled');
    expect(settled.msg.outcome).toBe('answered');

    const result = await resultAfter(sid, req.seq, 'result after the answer');
    expect(result.msg.subtype).toBe('success');
    // 命令确实执行了
    expect((await vmExec(`test -d ${BASH_DIR}`)).code, `${BASH_DIR} created by the allowed Bash call`).toBe(0);
    // 允许之后，事件流里有这次工具调用的结果，排在 result 之前
    const toolResult = eventsOf(raw, sid).find((e) => e.seq > req.seq && hasToolResult(e.msg, toolUseId));
    expect(toolResult, 'tool result after the answer').toBeDefined();
    expect(toolResult!.seq).toBeLessThan(result.seq);
    // 每个请求恰好一条 deepsea_request_settled
    expect(eventsOf(raw, sid).filter((e) => isSettled(requestId)(e.msg))).toHaveLength(1);

    expect(await findListed(raw, sid)).toMatchObject({ state: 'idle', pending: 0 });
  }), 600_000);

  // session-approval / 审批和提问请求合成为事件 / 提问
  // session-approval / 回答请求 / 回答提问
  test('回答一次 AskUserQuestion：出现 AskUserQuestion 的 control_request，以 answers 允许后这一轮以 result 正常结束', stepA('AskUserQuestion', async () => {
    const sid = await sessionA();
    const base = lastSeqOf(raw, sid);
    expect(await ok(raw, 'session.send', { sid, message: userMessage(PROMPT_ASK) }, RPC_TIMEOUT)).toEqual({});

    const req = await nextEvent(raw, sid, base, isPermissionRequest, TURN_TIMEOUT, 'AskUserQuestion request');
    handledRequests.add(req.msg.request_id);
    expect(req.msg.request.tool_name).toBe('AskUserQuestion');
    const input = req.msg.request.input as Record<string, any>;
    expect(Array.isArray(input.questions)).toBe(true);
    expect(input.questions.length).toBeGreaterThan(0);
    // 每道题选第一个选项（题目数和选项由 claude 定，这里按协议给出的结构回答，不依赖具体文字）
    const answers: Record<string, string> = {};
    for (const q of input.questions) {
      expect(typeof q?.question).toBe('string');
      expect(Array.isArray(q?.options) && q.options.length > 0, JSON.stringify(q)).toBe(true);
      expect(typeof q.options[0]?.label).toBe('string');
      answers[q.question as string] = q.options[0].label as string;
    }
    const requestId = req.msg.request_id as string;
    expect(
      await ok(raw, 'session.answer', { sid, requestId, response: { behavior: 'allow', updatedInput: { ...input, answers } } }, RPC_TIMEOUT),
    ).toEqual({});
    const settled = await nextEvent(raw, sid, req.seq, isSettled(requestId), RPC_TIMEOUT, 'question settled');
    expect(settled.msg.outcome).toBe('answered');

    const result = await resultAfter(sid, req.seq, 'result after answering the question');
    expect(result.msg.subtype).toBe('success');
    expect(await findListed(raw, sid)).toMatchObject({ state: 'idle', pending: 0 });
  }), 600_000);

  // session-control / 切换模型 / 切换模型
  // session-control / 控制指令的结果和错误（claude 确认后返回 {}）
  test('切模型：session.setModel 返回 {}，之后的回复正常结束，回复的消息来自新模型', stepA('setModel', async () => {
    const sid = await sessionA();
    expect(await ok(raw, 'session.setModel', { sid, model: NEW_MODEL }, RPC_TIMEOUT)).toEqual({});
    const evs = await turn(sid, PROMPT_SHORT, 'turn after setModel');
    expect(evs[evs.length - 1]!.msg.subtype).toBe('success');
    // assistant 消息的 message.model 是 claude 实际用的模型（协议元数据，不是回复文字）
    const assistants = evs.filter((e) => e.msg.type === 'assistant');
    expect(assistants.length).toBeGreaterThan(0);
    for (const a of assistants) expect(String(a.msg.message?.model)).toMatch(/haiku/i);
  }), 600_000);

  // session-idle-reclaim / 空闲的会话安静一段时间后休眠 / 空闲满时长后休眠、有订阅者照样休眠
  // session-idle-reclaim / 休眠的会话收到消息时自动接上 / 休眠后发消息
  // session-control / 休眠时的设置保留到下次接上（接上时沿用休眠前的模型）
  // agent-session / 多轮对话复用同一个 claude 进程（休眠后的下一条消息才启动新进程，初始化消息再出现一次）
  test('空闲回收后接上：空闲满 idleMs 后出现 dormant 事件、状态为 dormant；再发一条消息，以 resume 接上并正常回复', stepA('idle reclaim', async () => {
    const sid = await sessionA();
    const base = lastSeqOf(raw, sid);

    // raw 一直订阅着，会话照样休眠（等待时长：空闲时长加上关进程的时间，不是靠放宽来让测试通过）
    const dormant = await nextEvent(raw, sid, base, (m) => m?.type === 'deepsea_session_state', IDLE_MS + 60_000, 'dormant event (is reclaim.idleMs passed to the VM agent?)');
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    expect(await findListed(raw, sid)).toMatchObject({ state: 'dormant', pending: 0, claudeSessionId: conversationA });
    expect(raw.isOpen, 'subscription connection stays open').toBe(true);

    // 休眠后发消息：RPC 成功，新进程接续同一个 Claude 对话，事件序号接着休眠事件往后编
    expect(lastSeqOf(raw, sid), 'no events after the dormant event before the next message').toBe(dormant.seq);
    const evs = await turn(sid, PROMPT_SHORT, 'turn after dormant');
    expect(evs[0]!.seq).toBe(dormant.seq + 1);
    expect(evs[evs.length - 1]!.msg.subtype).toBe('success');
    const init = evs.find((e) => isInit(e.msg));
    expect(init, 'init message of the new claude process').toBeDefined();
    expect(init!.msg.session_id).toBe(conversationA);
    // 新进程沿用休眠前切换的模型
    expect(String(init!.msg.model)).toMatch(/haiku/i);

    // 序号从 1 起连续，没有跳号和重复
    const seqs = eventsOf(raw, sid).map((e) => e.seq);
    expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    expect(await findListed(raw, sid)).toMatchObject({ state: 'idle', pending: 0 });
  }), 600_000);

  // agent-session / 关闭会话（结束事件）
  // agent-session / 接上一个旧对话 / 接上一个已关闭的对话（经 CLI 的 chat --resume）
  test('agent-session / 接上一个旧对话 / 接上一个已关闭的对话：关闭 A 后 chat --resume 它的 claudeSessionId，新 sid、同一个对话，回复正常', stepA('resume after close', async () => {
    const sid = await sessionA();
    const conversation = conversationA!;
    const base = lastSeqOf(raw, sid);
    expect(await ok(raw, 'session.close', { sid }, RPC_TIMEOUT)).toEqual({});
    openSids.delete(sid);
    const ended = await nextEvent(raw, sid, base, (m) => m?.type === 'deepsea_session_state', RPC_TIMEOUT, 'ended event');
    expect(ended.msg).toEqual({ type: 'deepsea_session_state', state: 'ended', reason: 'closed' });

    // 和 A 一样不带 --cwd：同一个工作目录下查得到 A 的会话记录
    const cli = runCli(['chat', ...connArgs, '--resume', conversation], env, cleanups);
    const prompt = await cli.sessionPrompt(OPEN_TIMEOUT);
    expect(prompt.claudeSessionId).toBe(conversation);
    expect(prompt.attached).toBe(false);
    expect(prompt.sid).not.toBe(sid);
    openSids.add(prompt.sid);

    // 测试自己的连接也从头订阅新会话，核对初始化消息和 result
    expect(await ok(raw, 'session.subscribe', { sid: prompt.sid, afterSeq: 0 }, RPC_TIMEOUT)).toEqual({});
    cli.writeLine(PROMPT_SHORT);
    await cli.waitEndMarks(1, TURN_TIMEOUT);
    const result = await nextEvent(raw, prompt.sid, 0, isResult, RPC_TIMEOUT, 'result of the resumed session');
    expect(result.msg.subtype).toBe('success');
    const init = eventsOf(raw, prompt.sid).find((e) => isInit(e.msg));
    expect(init, 'init message of the resumed session').toBeDefined();
    expect(init!.msg.session_id).toBe(conversation);

    // 标准输入结束：没有进行中的轮次，以 0 退出
    cli.endInput();
    expect(await cli.waitExit(30_000), cli.describe()).toEqual({ code: 0, signal: null });
    expect(await findListed(raw, prompt.sid)).toMatchObject({ state: 'idle', claudeSessionId: conversation });
  }), 600_000);
});
