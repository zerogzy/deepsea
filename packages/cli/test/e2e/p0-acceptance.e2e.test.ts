// 端到端测试：P0 验收项（tasks 10.2，design.md「目标」：发消息、流式收回复、中途中断、断线重连后补发、执行一条 exec），
// 外加「中转端不开放端口」。
// 依据：specs/cli-client、specs/agent-session、specs/session-event-stream、specs/agent-connection、specs/agent-exec；
// 接口：packages/cli/src/main.ts 文件头（用法、输出约定）、packages/protocol/src（帧和方法）、
// packages/test-kit/src/vm.ts（开发 VM 拓扑）。
//
// 拓扑：宿主机上跑测试网关（startTestGateway，假凭据）和 CLI 子进程；开发 VM 里跑真实中转端和真实 claude
// （startVmAgent，经 ssh 反向隧道连网关）。测试另开原始协议连接（gw.connectClient）发中断、核对事件流。
//
// 额度：整个文件只开 1 个会话、发 3 条消息（数到 200、数到 300 后立即中断、只回复 OK），不让 claude 调用工具。
//
// 中断用原始协议的 session.interrupt，不用 CLI 的 Ctrl+C：CLI 在宿主机（Windows）上跑，child.kill('SIGINT')
// 会直接结束进程，收不到信号（CLI 的 Ctrl+C 行为由 packages/cli/test/scenarios/cli-client/ctrl-c.linux.test.ts 覆盖）。
//
// 断线用 gw.restart(downMs)：管理端关掉所有连接、停一会儿再起来，CLI 和 VM 里的中转端都断开并各自自动重连；
// 断线期间 claude 继续输出，事件记在中转端的事件流里，恢复后由 CLI 按最后收到的序号重新订阅补发。
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startTestGateway, startVmAgent, syncToVm, vmExec } from '../../../test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestGateway, VmAgent } from '../../../test-kit/src/index.ts';
import {
  Cleanups,
  CLIENT,
  cliEnv,
  END_MARK,
  isTextDelta,
  ok,
  runCli,
  turnOutput,
  userMessage,
  waitUntil,
  writeCaFile,
} from '../scenarios/cli-client/helpers.ts';
import type { ListedSession } from '../scenarios/cli-client/helpers.ts';

/** 经开发 VM 的 RPC 比本机慢，给足时间。 */
const RPC_TIMEOUT = 30_000;

const PROMPT_LONG = '从 1 数到 200，每行一个阿拉伯数字，不要输出其他任何内容，不要使用任何工具。';
const PROMPT_INTERRUPTED = '从 1 数到 300，每行一个阿拉伯数字，不要输出其他任何内容，不要使用任何工具。';
const PROMPT_SHORT = '只回复 OK 两个字母，不要输出其他任何内容，不要使用任何工具。';

const DISCONNECTED = 'deepsea: disconnected, reconnecting';
const RECONNECTED = 'deepsea: reconnected';

interface Ev {
  seq: number;
  msg: any;
}

const isSessionFrame = (f: ReceivedFrame, sid: string): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid;

/** 一段事件里全部 text_delta 的文字按顺序拼起来。 */
const deltaText = (evs: Ev[]): string => evs.filter((e) => isTextDelta(e.msg)).map((e) => e.msg.event.delta.text as string).join('');

/**
 * 一段事件的类型摘要（失败说明用，不含正文）：assistant 写出内容块类型，stream_event 写出事件类型和 delta 类型，
 * 例如 `3:stream_event/content_block_delta/thinking_delta 7:assistant[thinking]`。
 */
function typeSummary(evs: Ev[]): string {
  return evs
    .map((e, i) => {
      const m = e.msg;
      if (m?.type === 'assistant') {
        const blocks = Array.isArray(m.message?.content) ? m.message.content.map((b: any) => String(b?.type)) : [];
        return `${i}:assistant[${blocks.join(',')}]`;
      }
      if (m?.type === 'stream_event') return `${i}:stream_event/${String(m.event?.type)}${m.event?.delta?.type ? `/${String(m.event.delta.type)}` : ''}`;
      return `${i}:${String(m?.type)}${m?.subtype ? `/${String(m.subtype)}` : ''}`;
    })
    .join(' ');
}

async function listSessions(conn: TestConnection): Promise<ListedSession[]> {
  return (await ok(conn, 'session.list', {}, RPC_TIMEOUT)).sessions as ListedSession[];
}

/** 新开一条使用端连接，从头订阅 sid，收齐 1..lastSeq 的事件后关闭连接。 */
async function readAllEvents(gw: TestGateway, sid: string): Promise<{ lastSeq: number; events: Ev[] }> {
  const conn = await gw.connectClient(CLIENT);
  try {
    const s = (await listSessions(conn)).find((x) => x.sid === sid);
    expect(s, `session ${sid} in session.list`).toBeDefined();
    const lastSeq = s!.lastSeq;
    await ok(conn, 'session.subscribe', { sid, afterSeq: 0 }, RPC_TIMEOUT);
    const got = (): Ev[] => conn.frames.filter((f) => isSessionFrame(f, sid)).map((f) => ({ seq: f.seq as number, msg: f.msg }));
    await waitUntil(() => got().some((e) => e.seq >= lastSeq), RPC_TIMEOUT, `replay up to seq ${lastSeq}`);
    return { lastSeq, events: got().filter((e) => e.seq <= lastSeq) };
  } finally {
    await conn.close();
  }
}

/** 按 result 把事件切成轮次（每轮含它的 result）。 */
function splitTurns(evs: Ev[]): Ev[][] {
  const turns: Ev[][] = [];
  let cur: Ev[] = [];
  for (const e of evs) {
    cur.push(e);
    if (e.msg.type === 'result') {
      turns.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) turns.push(cur);
  return turns;
}

const countEndMarks = (stdout: string): number => stdout.split('\n').filter((l) => l === END_MARK).length;

describe('P0 端到端验收', () => {
  const cleanups = new Cleanups();
  let gw: TestGateway;
  let agent: VmAgent;
  let caFile: string;
  let connArgs: string[];
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    await syncToVm();
    gw = await startTestGateway();
    cleanups.add(() => gw.close());
    agent = await startVmAgent(gw);
    cleanups.add(() => agent.stop());
    caFile = writeCaFile(gw.ca);
    connArgs = ['--url', `${gw.url}/client`, '--ca', caFile];
    env = cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) });
  }, 900_000);

  afterAll(() => cleanups.run(), 60_000);

  // cli-client / 执行命令 / 执行一条命令
  // （同时覆盖 agent-exec / 执行一条命令 / 执行成功 在真实 VM 上的链路）
  test('cli-client / 执行命令 / 执行一条命令：exec uname -a 打印 VM 的输出，退出码 0', async () => {
    const cli = runCli(['exec', ...connArgs, '--', 'uname', '-a'], env, cleanups);
    const exit = await cli.waitExit(60_000);
    expect(exit, cli.describe()).toEqual({ code: 0, signal: null });
    expect(cli.stdout).toMatch(/^Linux \S+.*\n$/);
  }, 90_000);

  // cli-client / 执行命令 / 远端命令失败（不消耗额度，顺带核对非 0 退出码和标准错误的分流）
  test('cli-client / 执行命令 / 远端命令失败：远端以 3 退出，客户端退出码为 3，远端标准错误写到本地标准错误', async () => {
    const cli = runCli(['exec', ...connArgs, '--', 'echo oops >&2; exit 3'], env, cleanups);
    const exit = await cli.waitExit(60_000);
    expect(exit, cli.describe()).toEqual({ code: 3, signal: null });
    expect(cli.stdout).toBe('');
    expect(cli.stderr).toContain('oops\n');
  }, 90_000);

  // 一个会话里依次验证：
  // - cli-client / 交互式对话 / 发一条消息（边生成边显示、结束标记、等待下一行）
  // - cli-client / 断线自动重连并补发 / 回复过程中断线
  // - agent-connection / 断线不影响会话运行 / 回复过程中断线
  // - agent-connection / 断线后按退避自动重连 / 管理端重启（中转端重新连上，此前打开的会话仍然存在）
  // - session-event-stream / 按序号订阅并补发 / 断线重连后接着订阅（经 CLI：显示不重复、不缺失）
  // - session-event-stream / 会话事件连续编号 / 一轮回复的事件
  // - agent-session / 中断当前轮次 / 回复进行中中断
  test('发消息、流式收回复、断线重连后补发、中途中断、中断后继续对话', async () => {
    const cli = runCli(['chat', ...connArgs], env, cleanups);
    const sid = await cli.sessionId(120_000);

    // 测试自己的原始连接先从头订阅：记下断线前送达的最大序号，用来证明断线确实落在回复中途
    const pre = await gw.connectClient(CLIENT);
    cleanups.add(async () => void (await pre.close()));
    await ok(pre, 'session.subscribe', { sid, afterSeq: 0 }, RPC_TIMEOUT);

    // ---- 第 1 轮：发消息，回复显示到一半时管理端重启 ----
    cli.writeLine(PROMPT_LONG);
    // 边生成边显示：已经有文字，这一轮还没结束
    await cli.waitStdout((s) => /\d/.test(s), 120_000, 'first reply text');
    expect(cli.stdout, 'reply shown before the turn ends').not.toContain(END_MARK);

    const onlineBefore = gw.logs().filter((e) => e.event === 'agent_online' && e['agentId'] === 'agent-a').length;
    await gw.restart(3000);

    await cli.waitStderrLine(DISCONNECTED, 30_000);
    // 断线时 CLI 已显示的内容：这一轮还没结束
    const atDisconnect = cli.stdout;
    expect(atDisconnect, 'turn 1 not finished on the CLI when it disconnected').not.toContain(END_MARK);

    // 断线前原始连接收到的事件：最大序号 n0，且这一轮的 result 还没送达
    await pre.closed;
    const preEvents = pre.frames.filter((f) => isSessionFrame(f, sid)).map((f) => ({ seq: f.seq as number, msg: f.msg }));
    expect(preEvents.length, 'events delivered before the disconnect').toBeGreaterThan(0);
    expect(preEvents.some((e) => e.msg?.type === 'result'), 'turn 1 result must not be delivered before the disconnect').toBe(false);
    const n0 = Math.max(...preEvents.map((e) => e.seq));

    await cli.waitStderrLine(RECONNECTED, 60_000);
    // 中转端按退避重新连上
    await waitUntil(
      () => gw.logs().filter((e) => e.event === 'agent_online' && e['agentId'] === 'agent-a').length > onlineBefore,
      60_000,
      'agent back online after gateway restart',
    );
    // 断线期间会话又产生了事件（没有送达过任何使用端）
    {
      const c = await gw.connectClient(CLIENT);
      cleanups.add(async () => void (await c.close()));
      const s = (await listSessions(c)).find((x) => x.sid === sid);
      expect(s, 'session survives gateway restart').toBeDefined();
      expect(s!.lastSeq, `events produced after the last delivered seq ${n0}`).toBeGreaterThan(n0);
      await c.close();
    }
    await cli.waitStdout((s) => countEndMarks(s) === 1, 180_000, 'end mark of turn 1 after reconnect');
    const lines = cli.stderrLines();
    expect(lines.indexOf(DISCONNECTED)).toBeLessThan(lines.indexOf(RECONNECTED));
    expect(cli.running).toBe(true);

    // ---- 第 2 轮：原始协议发消息，回复进行中中断 ----
    const raw = await gw.connectClient(CLIENT);
    cleanups.add(async () => void (await raw.close()));
    const s1 = (await listSessions(raw)).find((x) => x.sid === sid);
    // 管理端重启前打开的会话仍然存在
    expect(s1, 'session survives gateway restart').toBeDefined();
    expect(s1!.state).toBe('idle');
    await ok(raw, 'session.subscribe', { sid, afterSeq: s1!.lastSeq }, RPC_TIMEOUT);
    await ok(raw, 'session.send', { sid, message: userMessage(PROMPT_INTERRUPTED) }, RPC_TIMEOUT);
    await raw.next((f) => isSessionFrame(f, sid) && isTextDelta(f.msg), 120_000);
    await ok(raw, 'session.interrupt', { sid }, RPC_TIMEOUT);
    // 这一轮停止并结束
    await raw.next((f) => isSessionFrame(f, sid) && f.msg?.type === 'result', 60_000);
    await cli.waitStdout((s) => countEndMarks(s) === 2, 60_000, 'end mark of interrupted turn 2');

    // ---- 第 3 轮：中断后再发一条消息，能正常得到回复（经 CLI 发） ----
    cli.writeLine(PROMPT_SHORT);
    await cli.waitStdout((s) => countEndMarks(s) === 3, 120_000, 'end mark of turn 3');

    // 标准输入结束：当前没有进行中的轮次，以 0 退出，不关闭会话
    cli.endInput();
    const exit = await cli.waitExit(30_000);
    expect(exit, cli.describe()).toEqual({ code: 0, signal: null });

    // ---- 核对事件流 ----
    const { lastSeq, events } = await readAllEvents(gw, sid);
    // 序号从 1 开始连续，不跳号、不重复
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: lastSeq }, (_, i) => i + 1));
    const turns = splitTurns(events);
    expect(turns, 'three turns, each ending with result').toHaveLength(3);
    for (const t of turns) expect(t[t.length - 1]!.msg.type).toBe('result');
    const [t1, t2, t3] = turns as [Ev[], Ev[], Ev[]];

    // 一轮回复的事件：文字先以流式增量到，再到含这段文字的完整回复消息，最后 result。
    // claude 开着 thinking（sessions.ts 的 thinking: adaptive）时，只含 thinking 块的完整 assistant 消息会先于第一条文字增量，
    // 它不算"完整的回复消息"：按内容块类型分，比的是第一条含 text 块的 assistant 消息
    const hasTextBlock = (m: any): boolean => m.type === 'assistant' && Array.isArray(m.message?.content) && m.message.content.some((b: any) => b?.type === 'text');
    const firstDelta = t1.findIndex((e) => isTextDelta(e.msg));
    const firstAssistant = t1.findIndex((e) => hasTextBlock(e.msg));
    expect(firstDelta, typeSummary(t1)).toBeGreaterThanOrEqual(0);
    expect(firstAssistant, typeSummary(t1)).toBeGreaterThan(firstDelta);
    // 第一条文字增量之前的完整 assistant 消息都不含 text 块（文字没有先以完整消息到）
    expect(t1.slice(0, firstDelta).filter((e) => hasTextBlock(e.msg)), typeSummary(t1)).toEqual([]);
    expect(t1.findIndex((e) => e.msg.type === 'result')).toBe(t1.length - 1);

    // 断线重连后补发：CLI 显示的第 1 轮文字与事件流里的增量完全一致，没有重复也没有缺失
    const text1 = deltaText(t1);
    const text2 = deltaText(t2);
    const text3 = deltaText(t3);
    expect(text1).not.toBe('');
    expect(cli.stdout.startsWith(turnOutput(text1) + text2), cli.describe()).toBe(true);
    // 断线后 CLI 接着显示了剩下的文字（断线时显示的是这一轮的前一部分）
    expect(text1.startsWith(atDisconnect), 'text shown before the disconnect is a prefix of turn 1').toBe(true);
    expect(text1.length).toBeGreaterThan(atDisconnect.length);

    // 断线不影响会话运行：claude 完成了这一轮（正常结束，数到了 200）
    expect(t1[t1.length - 1]!.msg.subtype).toBe('success');
    expect((text1.match(/\d+/g) ?? []).map(Number)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));

    // 中断：这一轮被中断结束（不是正常结束），也没有数完
    // （真实录制 packages/test-kit/recordings/interrupt.jsonl 里被中断的一轮 subtype 为 error_during_execution）
    expect(t2[t2.length - 1]!.msg.subtype).not.toBe('success');
    expect(text2).not.toMatch(/(^|\D)300(\D|$)/);

    // 中断后的下一轮正常结束
    expect(t3[t3.length - 1]!.msg.subtype).toBe('success');
    expect(text3).not.toBe('');
    expect(cli.stdout.endsWith(turnOutput(text3)), cli.describe()).toBe(true);
    expect(countEndMarks(cli.stdout)).toBe(3);

    // 会话仍在中转端上，空闲
    const conn = await gw.connectClient(CLIENT);
    cleanups.add(async () => void (await conn.close()));
    const s3 = (await listSessions(conn)).find((x) => x.sid === sid);
    expect(s3).toMatchObject({ state: 'idle', lastSeq });
  }, 900_000);

  // agent-connection / 中转端主动连接管理端 / 中转端不开放端口
  // 放在对话之后跑：这时中转端已经连过网关、开过会话（claude 进程在运行），各种功能的代码都走过一遍。
  test('agent-connection / 中转端主动连接管理端 / 中转端不开放端口：VM 里没有由中转端进程监听的端口', async () => {
    expect(agent.exited).toBe(false);
    // 对照：ss -p 能看到中转端进程的 socket（它连隧道端口的那条连接），保证下面"没有监听"的断言不是因为看不到它
    const established = await vmExec('ss -tnpH state established');
    expect(established.code, established.stderr).toBe(0);
    expect(established.stdout).toContain(`pid=${agent.pid},`);
    // TCP 和 UDP 的监听 socket 里都没有中转端进程
    const listening = await vmExec('ss -ltnupH');
    expect(listening.code, listening.stderr).toBe(0);
    const owned = listening.stdout.split('\n').filter((l) => l.includes(`pid=${agent.pid},`));
    expect(owned).toEqual([]);
  }, 120_000);
});
