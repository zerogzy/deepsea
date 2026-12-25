// 端到端测试：P1c 中转端（tasks 16.1「中转端」），真实 claude（haiku），走测试自己的原始协议连接：
//   - 工作目录的 CLAUDE.md 要求回复末尾带 DEEPSEA-CLAUDE-MD，回复里有它（默认系统提示和 project 设置生效）；
//   - appendSystemPrompt 要求带 DEEPSEA-APPEND，回复里有它；
//   - 思考文本非空；
//   - 中途插话后会话能休眠；
//   - 后台任务完成后 claude 自己开的一轮显示为 running；
//   - stopTasks 停掉真实的后台任务；
//   - 分叉：真实的 getSessionMessages 找得到分叉点、找不到时报 NO_SUCH_CONVERSATION；分叉后还没发消息就休眠，再发消息能正常回复；
//   - 工作目录的 .mcp.json 配一个 stdio 测试 MCP 服务器，disabledMcpServers 禁用它后 init.tools 里没有它的工具，另一个对话里有。
// 依据：openspec/changes/p1c-desktop-client/specs/agent-session（P1c 的启动参数、分叉、停止、禁用 MCP），design.md 决策 6；
// 接口：packages/protocol/src/methods.ts（session.open 的 appendSystemPrompt、disabledMcpServers、forkAt，session.interrupt 的
// stopTasks，session.list 的 backgroundTasks）；agent/src/sessions.ts（状态、回收、分叉的启动方式）；
// scripts/sdk-spike.ts（midturn、bg-after、thinking、fork、stop-tasks 的提示词，在开发 VM 上实测过）。
//
// 拓扑：和 p1a-interaction.e2e.test.ts 相同。宿主机上跑测试网关（startTestGateway，假凭据）；开发 VM 里跑真实中转端和真实
// claude（startVmAgent，经 ssh 反向隧道连网关）。断言只看协议层：事件、RPC 结果、VM 上的进程。
//
// 中转端的空闲时长 IDLE_MS 经 startVmAgent 的 reclaim 写进 VM 里中转端的配置（同 P1a）：没有生效时等休眠的两项超时失败。
//
// VM 上的工作目录：/tmp/deepsea-test-<运行编号>-e2ep1c-<随机>/ 下的 md（放 CLAUDE.md）、plain、fork、mcp（放 .mcp.json 和
// .claude/settings.local.json），由 beforeAll 用 vmExec 建，收尾删除；claude 为这些目录写的会话记录
// （<配置目录>/projects/-tmp-deepsea-test-<运行编号>-e2ep1c-<随机>-*）收尾一并删除。
// MCP 服务器是 packages/cli/test/e2e/fixtures/deepsea-test-mcp-server.mjs，随 syncToVm 同步到 ~/deepsea-e2e/work，用 VM 上的 node 启动。
//
// 额度：全部用 haiku。开 9 个会话、发 13 条消息：CLAUDE.md 1 条；附加说明和思考 2 条；中途插话 2 条；后台任务 1 条
// （claude 自己再开 1 轮）；停后台任务 1 条；分叉的原对话 2 条、分叉出的 1 条；MCP 两个对话各 1 条。
// 找不到分叉点那一项不启动 claude。
//
// 和 claude 的不确定行为有关的地方（是否照提示词把命令放到后台、在前台等、调用 Bash），先断言进入了要测的状态，
// 没进入就以说明原因的消息失败，不会悄悄通过（lessons：探测先断言进入了要测的状态）。
// 这些会话都用 bypassPermissions：不出现审批请求，不需要回答。
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, onTestFailed, test } from 'vitest';
import { getRunId, startTestGateway, startVmAgent, syncToVm, vmExec } from '../../../test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestGateway, VmAgent, VmAgentOptions } from '../../../test-kit/src/index.ts';
import { call, Cleanups, CLIENT, ok, userMessage, waitUntil } from '../scenarios/cli-client/helpers.ts';

/** 经开发 VM 的 RPC 比本机慢，给足时间。 */
const RPC_TIMEOUT = 30_000;
/** session.open 要启动 claude（或先查会话记录），比一般 RPC 慢。 */
const OPEN_TIMEOUT = 120_000;
/** 一轮对话（含工具调用和前台等待）从发出到出现 result。 */
const TURN_TIMEOUT = 180_000;

/** 中转端的空闲时长（同 P1a）：各步都是收到 result 后立即继续，间隔远小于它。 */
const IDLE_MS = 15_000;
const AGENT_OPTIONS: VmAgentOptions = { reclaim: { idleMs: IDLE_MS } };
/** 等休眠事件：空闲时长加上关进程的时间。 */
const DORMANT_TIMEOUT = IDLE_MS + 60_000;

const MODEL = 'haiku';

/**
 * VM 上的临时目录（绝对路径，deepsea-test- 前缀）。运行编号只含小写字母和数字，整个路径只含 [a-z0-9/-]，
 * 可以直接放进 vmExec 的命令。
 */
const REMOTE = `/tmp/deepsea-test-${getRunId()}-e2ep1c-${randomUUID().slice(0, 8)}`;
const DIR_MD = `${REMOTE}/md`;
const DIR_PLAIN = `${REMOTE}/plain`;
const DIR_FORK = `${REMOTE}/fork`;
const DIR_MCP = `${REMOTE}/mcp`;
/** claude 给这些目录的会话记录所在的目录名前缀（路径里的非字母数字换成 -）。 */
const TRANSCRIPT_PREFIX = REMOTE.replace(/[^A-Za-z0-9]/g, '-');

const MARK_CLAUDE_MD = 'DEEPSEA-CLAUDE-MD';
const MARK_APPEND = 'DEEPSEA-APPEND';
const CLAUDE_MD = `# DeepSea end-to-end test\n\nEnd every reply with a final line that contains exactly this token: ${MARK_CLAUDE_MD}\n`;
const APPEND_PROMPT = `End every reply with a final line that contains exactly this token: ${MARK_APPEND}`;
const PROMPT_HELLO = 'Say hello in one short sentence. Do not use any tools.';
const PROMPT_THINK = 'What is 3847 * 2963? Think it through step by step before answering, then reply with just the number.';

/** VM 上 python3 前台等待 n 秒的命令（claude 会拦下单独的 sleep，见 lessons）。 */
const pyWait = (n: number): string => `python3 -c "import time; time.sleep(${n})"`;
const PROMPT_MIDTURN_1 = `Use the Bash tool to run exactly this command in the foreground: ${pyWait(8)} — then reply with just: waited`;
const PROMPT_MIDTURN_2 = 'Also, after that, reply with the word: extra';
const PROMPT_BG_AFTER =
  'Use the Bash tool with run_in_background set to true to run exactly: sleep 10 — do not wait for it. Then immediately reply with just: started again. ' +
  `Later, when you are notified that this background command has finished, first use the Bash tool to run exactly this command in the foreground: ${pyWait(20)} — and only then reply with: finished`;
/** 停后台任务那一项的 sleep 秒数：每次运行随机，VM 上按完整命令行找这个进程，不会认错别的 sleep。 */
const BG_SECONDS = 600 + Math.floor(Math.random() * 99);
const PROMPT_BG_STOP = `Use the Bash tool with run_in_background set to true to run exactly: sleep ${BG_SECONDS} — do not wait for it. Then reply with just: started`;
const PROMPT_FORK_1 = 'Remember the word walnut. Reply with exactly the word: ok';
const PROMPT_FORK_2 = 'Now also remember the word maple. Reply with exactly the word: ok';
const PROMPT_FORK_ASK = 'List every word I asked you to remember, separated by spaces. Reply with just the words.';
const PROMPT_OK = 'Reply with exactly the word: ok. Do not use any tools.';

/** .mcp.json 里的服务器名和它的工具在 claude 里的名字前缀（mcp__<规范化的服务器名>__）。 */
const MCP_SERVER = 'deepsea-test-mcp';
const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER}__`;
/** fixtures 下的 MCP 服务器同步到 VM 后相对 ~/deepsea-e2e/work 的路径。 */
const MCP_SCRIPT_REL = 'packages/cli/test/e2e/fixtures/deepsea-test-mcp-server.mjs';

interface Ev {
  seq: number;
  msg: any;
}

const isSessionFrame = (f: ReceivedFrame, sid: string): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid;
const eventsOf = (conn: TestConnection, sid: string): Ev[] =>
  conn.frames.filter((f) => isSessionFrame(f, sid)).map((f) => ({ seq: f.seq as number, msg: f.msg }));
const lastSeqOf = (conn: TestConnection, sid: string): number => Math.max(0, ...eventsOf(conn, sid).map((e) => e.seq));

async function nextEvent(conn: TestConnection, sid: string, afterSeq: number, pred: (msg: any) => boolean, timeoutMs: number, what: string): Promise<Ev> {
  const find = (): Ev | undefined => eventsOf(conn, sid).find((e) => e.seq > afterSeq && pred(e.msg));
  await waitUntil(() => find() !== undefined, timeoutMs, what);
  return find()!;
}

const isResult = (m: any): boolean => m?.type === 'result';
const isInit = (m: any): boolean => m?.type === 'system' && m?.subtype === 'init';
const isStateEvent = (m: any): boolean => m?.type === 'deepsea_session_state';
const isTasksChanged = (m: any): boolean => m?.type === 'system' && m?.subtype === 'background_tasks_changed' && Array.isArray(m?.tasks);

/** assistant 消息里某类内容块（text 的 text、thinking 的 thinking）拼起来。 */
function blocksText(evs: Ev[], type: 'text' | 'thinking'): string {
  let out = '';
  for (const e of evs) {
    if (e.msg?.type !== 'assistant' || !Array.isArray(e.msg?.message?.content)) continue;
    for (const b of e.msg.message.content) if (b?.type === type && typeof b[type] === 'string') out += b[type];
  }
  return out;
}

/** 这些事件里有没有在前台（不是 run_in_background）执行、命令里含 needle 的 Bash 调用。 */
const hasForegroundBash = (m: any, needle: string): boolean =>
  m?.type === 'assistant' &&
  Array.isArray(m?.message?.content) &&
  m.message.content.some(
    (b: any) => b?.type === 'tool_use' && b?.name === 'Bash' && String(b?.input?.command ?? '').includes(needle) && b?.input?.run_in_background !== true,
  );

/** 到 uptoSeq 为止最后一次报告的、非 ambient 的后台任务（agent/src/sessions.ts 的 observe 同样不算 ambient 的）。 */
function currentTasks(evs: Ev[], uptoSeq: number): any[] {
  let tasks: any[] = [];
  for (const e of evs) if (e.seq <= uptoSeq && isTasksChanged(e.msg)) tasks = e.msg.tasks;
  return tasks.filter((t) => t?.ambient !== true);
}

/** 把文本写成 VM 上的文件（经 base64 传，内容只来自本文件的常量）。 */
async function vmWrite(file: string, content: string): Promise<void> {
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const r = await vmExec(`printf %s '${b64}' | base64 -d > '${file}'`);
  expect(r.code, r.stderr).toBe(0);
}

/** VM 上完整命令行正好是 cmd 的进程个数。 */
async function vmProcessCount(cmd: string): Promise<number> {
  const r = await vmExec(`pgrep -x -f '${cmd}' | wc -l`);
  expect(r.code, r.stderr).toBe(0);
  return Number(r.stdout.trim());
}

describe('P1c 端到端：中转端的启动参数、后台任务、分叉、禁用 MCP', () => {
  const cleanups = new Cleanups();
  let gw: TestGateway;
  let agent: VmAgent;
  /** 测试自己的原始协议连接：开会话、从头订阅、发消息和控制指令。 */
  let raw: TestConnection;
  const openSids = new Set<string>();

  beforeAll(async () => {
    await syncToVm();
    gw = await startTestGateway();
    cleanups.add(() => gw.close());
    // 先登记清理再建：建到一半失败也删。会话记录在中转端（claude）的配置目录下。
    // 登记在 startVmAgent 之前：清理按登记的倒序执行，这两条在中转端（连同它的 claude）停下之后才执行，
    // 不会删到 claude 还在写的会话记录和工作目录
    cleanups.add(async () => void (await vmExec(`rm -rf -- ${REMOTE}`).catch(() => {})));
    cleanups.add(async () => void (await vmExec(`rm -rf -- "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/"${TRANSCRIPT_PREFIX}-*`).catch(() => {})));
    agent = await startVmAgent(gw, AGENT_OPTIONS);
    cleanups.add(() => agent.stop());
    raw = await gw.connectClient(CLIENT);
    cleanups.add(async () => void (await raw.close()));
    cleanups.add(async () => {
      for (const sid of openSids) await call(raw, 'session.close', { sid }, RPC_TIMEOUT).catch(() => {});
    });

    const mk = await vmExec(`mkdir -m 700 -- ${REMOTE} && mkdir -- ${DIR_MD} ${DIR_PLAIN} ${DIR_FORK} ${DIR_MCP} ${DIR_MCP}/.claude`);
    expect(mk.code, mk.stderr).toBe(0);
    await vmWrite(`${DIR_MD}/CLAUDE.md`, CLAUDE_MD);

    // MCP：VM 上 node 和服务器脚本的绝对路径
    const where = await vmExec(`command -v node && printf '%s\\n' "${'$'}HOME/deepsea-e2e/work/${MCP_SCRIPT_REL}"`);
    expect(where.code, where.stderr).toBe(0);
    const [nodePath, scriptPath] = where.stdout.trim().split('\n');
    expect(nodePath, 'node on the VM').toMatch(/^\/[A-Za-z0-9/._-]+$/);
    // 这个路径要放进 vmExec 的单引号里和 .mcp.json：只接受不需要转义的字符
    expect(scriptPath, 'MCP server script on the VM').toMatch(/^\/[A-Za-z0-9/._-]+$/);
    const present = await vmExec(`test -f '${scriptPath}'`);
    expect(present.code, `${scriptPath} synced to the VM`).toBe(0);
    await vmWrite(`${DIR_MCP}/.mcp.json`, JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: nodePath, args: [scriptPath] } } }, null, 2));
    // 项目的 .mcp.json 里的服务器要经用户同意才启用：在 local 设置里同意（中转端带 local 设置源）
    await vmWrite(`${DIR_MCP}/.claude/settings.local.json`, JSON.stringify({ enableAllProjectMcpServers: true, enabledMcpjsonServers: [MCP_SERVER] }, null, 2));
  }, 900_000);

  afterAll(() => cleanups.run(), 120_000);

  /** 开一个会话并从头订阅。 */
  async function open(params: Record<string, unknown>): Promise<{ sid: string; claudeSessionId: string }> {
    const opened = await ok(raw, 'session.open', { model: MODEL, permissionMode: 'bypassPermissions', ...params }, OPEN_TIMEOUT);
    expect(opened.attached).toBe(false);
    const sid = opened.sid as string;
    openSids.add(sid);
    expect(await ok(raw, 'session.subscribe', { sid, afterSeq: 0 }, RPC_TIMEOUT)).toEqual({});
    return { sid, claudeSessionId: opened.claudeSessionId as string };
  }

  async function listed(sid: string): Promise<any> {
    const sessions = (await ok(raw, 'session.list', {}, RPC_TIMEOUT)).sessions as any[];
    return sessions.find((s) => s.sid === sid);
  }

  /** 发一条消息，等这一轮的 result，返回这一轮的事件（发出前最后一条之后的，到 result 为止）。 */
  async function turn(sid: string, prompt: string, what: string): Promise<Ev[]> {
    const base = lastSeqOf(raw, sid);
    expect(await ok(raw, 'session.send', { sid, message: userMessage(prompt) }, RPC_TIMEOUT)).toEqual({});
    const result = await nextEvent(raw, sid, base, isResult, TURN_TIMEOUT, `result of ${what}`);
    return eventsOf(raw, sid).filter((e) => e.seq > base && e.seq <= result.seq);
  }

  // ---------- 默认系统提示、三处设置、附加说明、思考 ----------

  // agent-session：启动时带默认系统提示和 user、project、local 三处设置（CLAUDE.md 属于 project）
  test('工作目录的 CLAUDE.md 生效：要求回复末尾带 DEEPSEA-CLAUDE-MD，回复里有它', async () => {
    const { sid } = await open({ cwd: DIR_MD });
    const evs = await turn(sid, PROMPT_HELLO, 'hello in the CLAUDE.md directory');
    expect(evs.at(-1)!.msg.subtype).toBe('success');
    const text = blocksText(evs, 'text');
    expect(text, 'reply text').toContain(MARK_CLAUDE_MD);
    // 这个会话没带附加说明
    expect(text).not.toContain(MARK_APPEND);
  }, 300_000);

  // appendSystemPrompt 和思考在同一个会话里：思考那一轮只看思考块，不看回复文字
  let appendSid: string | undefined;
  let appendBroken: string | undefined;

  // agent-session：session.open 的 appendSystemPrompt 加在默认系统提示后面
  test('appendSystemPrompt 生效：要求带 DEEPSEA-APPEND，回复里有它', async () => {
    onTestFailed(() => {
      appendBroken ??= 'appendSystemPrompt';
    });
    const { sid } = await open({ cwd: DIR_PLAIN, appendSystemPrompt: APPEND_PROMPT });
    appendSid = sid;
    const evs = await turn(sid, PROMPT_HELLO, 'hello with appendSystemPrompt');
    expect(evs.at(-1)!.msg.subtype).toBe('success');
    const text = blocksText(evs, 'text');
    expect(text, 'reply text').toContain(MARK_APPEND);
    // plain 目录里没有 CLAUDE.md
    expect(text).not.toContain(MARK_CLAUDE_MD);
  }, 300_000);

  // agent-session：启动时开思考摘要（thinking adaptive、display summarized）
  test('思考文本非空：要求逐步推理的一轮里，assistant 消息带非空的 thinking 块', async () => {
    expect(appendBroken, `the session of an earlier test failed (${appendBroken})`).toBeUndefined();
    expect(appendSid).toBeDefined();
    const evs = await turn(appendSid!, PROMPT_THINK, 'thinking');
    expect(evs.at(-1)!.msg.subtype).toBe('success');
    expect(blocksText(evs, 'thinking').trim(), 'thinking text').not.toBe('');
  }, 300_000);

  // ---------- 中途插话、后台任务 ----------

  // session-idle-reclaim、agent-session：中途插话的消息并进同一轮，这一轮结束后没有进行中的轮次，会话照常休眠
  test('中途插话后会话能休眠：前台等待时再发一条，这一轮结束后空闲满 idleMs 出现 dormant 事件', async () => {
    const { sid } = await open({ cwd: DIR_PLAIN });
    const base = lastSeqOf(raw, sid);
    expect(await ok(raw, 'session.send', { sid, message: userMessage(PROMPT_MIDTURN_1) }, RPC_TIMEOUT)).toEqual({});
    // 进入要测的状态：前台的等待调用已经发出，这一轮的 result 还没到
    const fg = await nextEvent(raw, sid, base, (m) => hasForegroundBash(m, 'time.sleep(8)') || isResult(m), TURN_TIMEOUT, 'foreground wait call');
    expect(isResult(fg.msg), 'the turn ended before claude ran the foreground wait; the mid-turn message could not be sent').toBe(false);
    expect(await ok(raw, 'session.send', { sid, message: userMessage(PROMPT_MIDTURN_2) }, RPC_TIMEOUT)).toEqual({});
    expect(eventsOf(raw, sid).some((e) => e.seq > base && isResult(e.msg)), 'the second message was sent while the turn was still running').toBe(false);

    const result = await nextEvent(raw, sid, fg.seq, isResult, TURN_TIMEOUT, 'result of the interrupted-by-message turn');
    expect(result.msg.subtype).toBe('success');
    const dormant = await nextEvent(raw, sid, result.seq, isStateEvent, DORMANT_TIMEOUT, 'dormant event after the mid-turn message');
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    expect(await listed(sid)).toMatchObject({ state: 'dormant', pending: 0, backgroundTasks: 0 });
  }, 600_000);

  // agent-session：result 之后又出现 system/init 是 claude 自己开的新一轮，会话显示为 running
  test('后台任务完成后 claude 自己开的一轮显示为 running，这一轮结束后回到 idle', async () => {
    const { sid } = await open({ cwd: DIR_PLAIN });
    const evs = await turn(sid, PROMPT_BG_AFTER, 'turn starting a background command');
    const first = evs.at(-1)!;
    expect(first.msg.subtype).toBe('success');
    // 进入要测的状态：这一轮结束时正好有一个在跑的后台任务
    expect(currentTasks(eventsOf(raw, sid), first.seq).length, 'claude did not leave exactly one background task running').toBe(1);

    // 后台任务结束后 claude 自己开一轮（前台再等 20 秒），一出现 system/init 就查状态
    const init = await nextEvent(raw, sid, first.seq, isInit, TURN_TIMEOUT, 'system/init of the turn claude starts by itself');
    expect(eventsOf(raw, sid).some((e) => e.seq > first.seq && e.seq < init.seq && isResult(e.msg)), 'no result between the two turns').toBe(false);
    expect(await listed(sid)).toMatchObject({ state: 'running' });
    const own = await nextEvent(raw, sid, init.seq, isResult, TURN_TIMEOUT, 'result of the turn claude started by itself');
    expect(own.msg.subtype).toBe('success');
    // 前台等待那一步确实在这一轮里（这一轮不是一出现就结束的）
    expect(eventsOf(raw, sid).some((e) => e.seq > init.seq && e.seq < own.seq && hasForegroundBash(e.msg, 'time.sleep(20)')), 'foreground wait in the own turn').toBe(true);
    expect(await listed(sid)).toMatchObject({ state: 'idle' });
  }, 600_000);

  // agent-session：session.interrupt 带 stopTasks 时逐个停掉在跑的后台任务（这一轮已经结束，只停任务）
  test('stopTasks 停掉真实的后台任务：任务的结束通知为 stopped，VM 上的进程没了，backgroundTasks 归零', async () => {
    const { sid } = await open({ cwd: DIR_PLAIN });
    const evs = await turn(sid, PROMPT_BG_STOP, 'turn starting a long background command');
    const result = evs.at(-1)!;
    expect(result.msg.subtype).toBe('success');
    // 进入要测的状态：正好一个后台任务，VM 上有这个 sleep 进程，session.list 报告 1 个
    const tasks = currentTasks(eventsOf(raw, sid), result.seq);
    expect(tasks.length, 'claude did not leave exactly one background task running').toBe(1);
    const taskId = tasks[0]!.task_id as string;
    expect(typeof taskId).toBe('string');
    expect(await vmProcessCount(`sleep ${BG_SECONDS}`), `sleep ${BG_SECONDS} running on the VM`).toBeGreaterThan(0);
    expect(await listed(sid)).toMatchObject({ state: 'idle', backgroundTasks: 1 });

    const base = lastSeqOf(raw, sid);
    expect(await ok(raw, 'session.interrupt', { sid, stopTasks: true }, RPC_TIMEOUT)).toEqual({});
    const note = await nextEvent(
      raw,
      sid,
      base,
      (m) => m?.type === 'system' && m?.subtype === 'task_notification' && m?.task_id === taskId,
      RPC_TIMEOUT,
      'task_notification of the stopped task',
    );
    expect(note.msg.status).toBe('stopped');
    // 进程在 VM 上没了；会话不再报告后台任务
    await expect
      .poll(() => vmProcessCount(`sleep ${BG_SECONDS}`), { timeout: RPC_TIMEOUT, interval: 1_000, message: `sleep ${BG_SECONDS} still running on the VM` })
      .toBe(0);
    await waitUntil(() => currentTasks(eventsOf(raw, sid), Number.MAX_SAFE_INTEGER).length === 0, RPC_TIMEOUT, 'background_tasks_changed without the task');
    expect(await listed(sid)).toMatchObject({ backgroundTasks: 0 });
  }, 600_000);

  // ---------- 分叉 ----------

  // 原对话：两轮（walnut、maple），分叉点是第一轮最后一条 assistant 消息
  let forkSource: { sid: string; claudeSessionId: string; at: string } | undefined;
  let forked: { sid: string; claudeSessionId: string } | undefined;
  let forkBroken: string | undefined;
  const forkStep = (name: string, fn: () => Promise<void>) => async (): Promise<void> => {
    onTestFailed(() => {
      forkBroken ??= name;
    });
    expect(forkBroken, `an earlier fork step failed (${forkBroken}), skipping the rest of the fork steps`).toBeUndefined();
    await fn();
  };

  async function source(): Promise<NonNullable<typeof forkSource>> {
    if (forkSource !== undefined) return forkSource;
    const { sid, claudeSessionId } = await open({ cwd: DIR_FORK });
    const t1 = await turn(sid, PROMPT_FORK_1, 'fork source turn 1');
    expect(t1.at(-1)!.msg.subtype).toBe('success');
    const assistants = t1.filter((e) => e.msg?.type === 'assistant' && typeof e.msg?.uuid === 'string');
    expect(assistants.length, 'assistant messages in turn 1').toBeGreaterThan(0);
    const at = assistants.at(-1)!.msg.uuid as string;
    const t2 = await turn(sid, PROMPT_FORK_2, 'fork source turn 2');
    expect(t2.at(-1)!.msg.subtype).toBe('success');
    forkSource = { sid, claudeSessionId, at };
    return forkSource;
  }

  // agent-session：从对话的某条消息分叉，分叉点由中转端用 SDK 的 getSessionMessages 在会话记录里找
  test('分叉：真实的 getSessionMessages 找得到分叉点，开出新对话', forkStep('fork found', async () => {
    const src = await source();
    const opened = await ok(raw, 'session.open', { cwd: DIR_FORK, model: MODEL, permissionMode: 'bypassPermissions', resume: src.claudeSessionId, forkAt: src.at }, OPEN_TIMEOUT);
    expect(opened.attached).toBe(false);
    expect(opened.claudeSessionId).not.toBe(src.claudeSessionId);
    expect(opened.sid).not.toBe(src.sid);
    openSids.add(opened.sid);
    forked = { sid: opened.sid, claudeSessionId: opened.claudeSessionId };
    expect(await ok(raw, 'session.subscribe', { sid: forked.sid, afterSeq: 0 }, RPC_TIMEOUT)).toEqual({});
  }), 600_000);

  // agent-session：分叉点不在原对话里时报 NO_SUCH_CONVERSATION，错误信息不带工作目录和对话 ID，不开会话
  test('分叉：找不到分叉点时报 NO_SUCH_CONVERSATION，错误信息不带路径和 ID，不开会话', async () => {
    expect(forkSource, 'the fork source conversation was not created (see the previous test)').toBeDefined();
    const before = ((await ok(raw, 'session.list', {}, RPC_TIMEOUT)).sessions as any[]).map((s) => s.sid).sort();
    const res = await call(raw, 'session.open', { cwd: DIR_FORK, model: MODEL, resume: forkSource!.claudeSessionId, forkAt: randomUUID() }, OPEN_TIMEOUT);
    expect(res.result).toBeUndefined();
    expect(res.error?.code, JSON.stringify(res.error)).toBe('NO_SUCH_CONVERSATION');
    expect(String(res.error?.message)).not.toContain(DIR_FORK);
    expect(String(res.error?.message)).not.toContain(forkSource!.claudeSessionId);
    expect(((await ok(raw, 'session.list', {}, RPC_TIMEOUT)).sessions as any[]).map((s) => s.sid).sort()).toEqual(before);
  }, 180_000);

  // agent-session、session-idle-reclaim：分叉出的会话还没发消息就休眠，之后发消息仍以分叉方式启动，回复只记得分叉点之前的内容
  test('分叉后还没发消息就休眠，再发消息能正常回复：新对话 ID，只记得分叉点之前的 walnut', forkStep('fork dormant then send', async () => {
    expect(forked, 'the forked session was not opened (see the fork test)').toBeDefined();
    const { sid, claudeSessionId } = forked!;
    const dormant = await nextEvent(raw, sid, 0, isStateEvent, DORMANT_TIMEOUT, 'dormant event of the forked session');
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    expect(await listed(sid)).toMatchObject({ state: 'dormant', claudeSessionId });

    const evs = await turn(sid, PROMPT_FORK_ASK, 'first message of the forked session');
    expect(evs.at(-1)!.msg.subtype).toBe('success');
    const init = evs.find((e) => isInit(e.msg));
    expect(init, 'init message of the forked session').toBeDefined();
    expect(init!.msg.session_id).toBe(claudeSessionId);
    const text = blocksText(evs, 'text');
    expect(text).toMatch(/walnut/i);
    expect(text).not.toMatch(/maple/i);
  }), 600_000);

  // ---------- 禁用 MCP ----------

  /** 在 mcp 目录开会话、发一条消息，返回这一轮的 system/init。 */
  async function mcpInit(params: Record<string, unknown>, what: string): Promise<any> {
    const { sid } = await open({ cwd: DIR_MCP, ...params });
    const evs = await turn(sid, PROMPT_OK, what);
    expect(evs.at(-1)!.msg.subtype).toBe('success');
    const init = evs.find((e) => isInit(e.msg));
    expect(init, `init message (${what})`).toBeDefined();
    expect(Array.isArray(init!.msg.tools), 'init.tools').toBe(true);
    return init!.msg;
  }

  // agent-session：session.open 的 disabledMcpServers 让这个对话不用这些 MCP 服务器（--disallowedTools mcp__<名字>）
  test('disabledMcpServers：工作目录 .mcp.json 里的测试服务器，禁用它的对话 init.tools 里没有它的工具，另一个对话里有', async () => {
    // 对照：不禁用时服务器连上，工具在列表里（没有这一步，"没有"可能只是服务器没配上）
    const on = await mcpInit({}, 'MCP enabled');
    const onTools = (on.tools as unknown[]).map(String).filter((t) => t.startsWith(MCP_TOOL_PREFIX));
    expect(onTools, `tools of ${MCP_SERVER}; mcp_servers: ${JSON.stringify(on.mcp_servers)}`).toContain(`${MCP_TOOL_PREFIX}deepsea_echo`);

    const off = await mcpInit({ disabledMcpServers: [MCP_SERVER] }, 'MCP disabled');
    const offTools = (off.tools as unknown[]).map(String).filter((t) => t.startsWith(MCP_TOOL_PREFIX));
    expect(offTools).toEqual([]);
    // 其他工具照常在（禁用的只是这个服务器）
    expect((off.tools as unknown[]).map(String)).toContain('Bash');
  }, 600_000);
});
