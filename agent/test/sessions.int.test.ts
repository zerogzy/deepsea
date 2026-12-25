// 会话实现的集成测试（tasks 8.3、8.4），补场景测试覆盖不到的实现细节。
//
// 经真实网关看不出中转端这一侧的订阅是否取消（网关自己也按订阅状态过滤事件），
// 所以这里让中转端连一个最小的假管理端（真实 WSS，测试 CA），直接看中转端发出的事件帧。
import { randomUUID } from 'node:crypto';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../manager/src/tls.ts';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { createReplaySpawn, createReplaySpawnSequence, loadFaultScript, loadRecording, makeTempDir, testShell, withFaults } from '../../packages/test-kit/src/index.ts';
import type { ReplayProcess } from '../../packages/test-kit/src/index.ts';
import { startAgent } from '../src/agent.ts';
import { RpcFailure } from '../src/connection.ts';
import { REPLAY_PAUSE_BYTES } from '../src/events.ts';
import { backlogOnlyFlow } from '../src/flow-control.ts';
import { MAX_ENDED_SESSIONS, SessionManager } from '../src/sessions.ts';
import {
  call,
  Cleanups,
  controlRequestsGiven,
  disallowedToolsArg,
  events,
  expectNoReplayErrors,
  fails,
  fakeFindConversation,
  fakeFindMessage,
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
} from './scenarios/session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const FAKE_AGENT_TOKEN = 'deepsea-fake-agent-token-0000000000000000';

async function startFakeManager() {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server, path: '/agent' });
  const conns: WebSocket[] = [];
  const frames: any[] = [];
  wss.on('connection', (ws) => {
    conns.push(ws);
    ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.add(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  let n = 0;
  const rpc = async (cid: string, method: string, params: unknown): Promise<any> => {
    const id = `m${++n}`;
    conns.at(-1)!.send(JSON.stringify({ ch: 'rpc', id, cid, method, params }));
    let res: any;
    await waitUntil(() => (res = frames.find((f) => f.ch === 'rpc' && f.id === id)) !== undefined, 5000, `response ${id}`);
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    return res.result;
  };
  return { port: (server.address() as AddressInfo).port, ca: ca.certPem, conns, frames, rpc };
}

// agent.ts 文件头：与管理端的连接断开时取消全部订阅。管理端重启后 cid 会被重新分配，
// 旧订阅不能留到新连接上，否则事件会发给碰巧拿到同一 cid、却从没订阅过的连接。
test('与管理端断开后取消全部订阅：重连后旧 cid 收不到事件', async () => {
  const mgr = await startFakeManager();
  const sh = testShell();
  const agent = startAgent({
    managerUrl: `wss://localhost:${mgr.port}/agent`,
    ca: mgr.ca,
    token: FAKE_AGENT_TOKEN,
    shell: sh.path,
    shellArgs: sh.args,
    spawnClaudeCodeProcess: createReplaySpawn(loadRecording('single')),
    backoff: { initialMs: 50, maxMs: 200, jitter: 0 },
  });
  cleanups.add(() => agent.close());
  await waitUntil(() => mgr.conns.length === 1 && agent.connection.connected, 5000, 'connected');

  const { sid } = await mgr.rpc('c1', 'session.open', {});
  await mgr.rpc('c1', 'session.subscribe', { sid, afterSeq: 0 });

  mgr.conns[0]!.terminate();
  await waitUntil(() => mgr.conns.length === 2 && agent.connection.connected, 5000, 'reconnected');

  await mgr.rpc('c2', 'session.subscribe', { sid, afterSeq: 0 });
  await mgr.rpc('c2', 'session.send', {
    sid,
    message: { type: 'user', message: { role: 'user', content: 'hi' }, parent_tool_use_id: null },
  });
  await waitUntil(() => mgr.frames.some((f) => f.ch === 'session' && f.cid === 'c2' && f.msg?.type === 'result'), 5000, 'result');
  await sleep(200);
  expect(mgr.frames.filter((f) => f.ch === 'session' && f.cid === 'c1')).toEqual([]);
});

// 审查意见（统一审查第 1 轮 功能-1）：管理端先转发 session.subscribe、紧接着发这个 cid 的 client_gone，
// 两帧在同一次读取里到达时，订阅不能在 client_gone 之后才登记。
test('subscribe 和 client_gone 在同一次读取里到达：订阅随即取消，之后的事件不再发给这个 cid', async () => {
  const mgr = await startFakeManager();
  const sh = testShell();
  const agent = startAgent({
    managerUrl: `wss://localhost:${mgr.port}/agent`,
    ca: mgr.ca,
    token: FAKE_AGENT_TOKEN,
    shell: sh.path,
    shellArgs: sh.args,
    spawnClaudeCodeProcess: createReplaySpawn(loadRecording('single')),
    backoff: { initialMs: 50, maxMs: 200, jitter: 0 },
  });
  cleanups.add(() => agent.close());
  await waitUntil(() => mgr.conns.length === 1 && agent.connection.connected, 5000, 'connected');
  const { sid } = await mgr.rpc('c1', 'session.open', {});
  await mgr.rpc('c2', 'session.subscribe', { sid, afterSeq: 0 });

  // 两帧放进同一次 TCP 写入
  const ws = mgr.conns[0]! as WebSocket & { _socket: { cork(): void; uncork(): void } };
  ws._socket.cork();
  ws.send(JSON.stringify({ ch: 'rpc', id: 'gone-sub', cid: 'cGone', method: 'session.subscribe', params: { sid, afterSeq: 0 } }));
  ws.send(JSON.stringify({ ch: 'ctl', type: 'client_gone', cid: 'cGone' }));
  ws._socket.uncork();
  await waitUntil(() => mgr.frames.some((f) => f.ch === 'rpc' && f.id === 'gone-sub'), 5000, 'subscribe response');

  await mgr.rpc('c2', 'session.send', {
    sid,
    message: { type: 'user', message: { role: 'user', content: 'hi' }, parent_tool_use_id: null },
  });
  await waitUntil(() => mgr.frames.some((f) => f.ch === 'session' && f.cid === 'c2' && f.msg?.type === 'result'), 5000, 'result');
  await sleep(200);
  expect(mgr.frames.filter((f) => f.ch === 'session' && f.cid === 'cGone')).toEqual([]);
});

// design.md 决策 9「资源的最小防护」：已结束的会话最多保留 16 个，再有会话结束时释放结束得最早的那个。
test('已结束的会话最多保留 16 个，释放最早结束的；进行中的会话不受影响', async () => {
  expect(MAX_ENDED_SESSIONS).toBe(16);
  const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
  const live = await openSession(client);
  const sids: string[] = [];
  for (let i = 0; i <= MAX_ENDED_SESSIONS; i++) sids.push(await openSession(client));

  // 前 16 个依次关闭：都还在
  for (const sid of sids.slice(0, MAX_ENDED_SESSIONS)) await ok(client, 'session.close', { sid });
  let listed = await listSessions(client);
  expect(listed.map((s) => s.sid).sort()).toEqual([live, ...sids].sort());
  await subscribe(client, sids[0]!, 0);

  // 第 17 个结束：最早结束的 sids[0] 被释放，其余的保留
  await ok(client, 'session.close', { sid: sids[MAX_ENDED_SESSIONS]! });
  listed = await listSessions(client);
  expect(listed.map((s) => s.sid).sort()).toEqual([live, ...sids.slice(1)].sort());
  expect(listed.find((s) => s.sid === live)!.state).toBe('idle');
  for (const method of ['session.subscribe', 'session.send', 'session.interrupt', 'session.close'] as const) {
    const params =
      method === 'session.subscribe'
        ? { sid: sids[0], afterSeq: 0 }
        : method === 'session.send'
          ? { sid: sids[0], message: { type: 'user', message: { role: 'user', content: 'hi' }, parent_tool_use_id: null } }
          : { sid: sids[0] };
    await fails(client, method, params, 'NO_SUCH_SESSION');
  }
  // 第二个结束的仍能订阅和补发
  await subscribe(client, sids[1]!, 0);
  expect(agent.logs.some((l) => l.event === 'session_released' && l.fields?.['sid'] === sids[0])).toBe(true);
});

// p1a design.md 决策 2：会话记录写进磁盘，resume 靠它（P0 决策 8 关掉它的理由不再成立）。
test('启动 claude 时不关闭会话记录（没有 --no-session-persistence）', async () => {
  const { agent, client } = await setup(cleanups, { claude: loadRecording('single') });
  await openSession(client);
  await waitUntil(() => agent.claudes.length === 1, 5000, 'claude spawned');
  expect(agent.claudes[0]!.spawnOptions.args).not.toContain('--no-session-persistence');
});

// p1a 任务 4.3：NO_SUCH_CONVERSATION 的 message 里不含工作目录的路径，也不含对话 ID。
test('resume 一个没有会话记录的对话：NO_SUCH_CONVERSATION，message 不含路径和对话 ID，不启动 claude', async () => {
  const cwd = makeTempDir('no-conv');
  const seen: Array<[string, string]> = [];
  const { agent, client } = await setup(cleanups, {
    claude: loadRecording('single'),
    findConversation: async (id, dir) => {
      seen.push([id, dir]);
      return false;
    },
  });
  const id = '0bc7bd41-0935-4050-906d-a5142bbae68e';
  const err = await fails(client, 'session.open', { cwd, resume: id }, 'NO_SUCH_CONVERSATION');
  expect(err.message).not.toContain(cwd);
  expect(err.message).not.toContain(path.basename(cwd));
  expect(err.message).not.toContain(id);
  expect(seen).toEqual([[id, path.resolve(cwd)]]);
  expect(agent.claudes).toHaveLength(0);
});

// p1a 任务 4.3：大小写不同的同一个对话 ID 也接上已有会话，不另起进程。
test('resume 的对话 ID 大小写不同时同样接上已有会话', async () => {
  const seq = createReplaySpawnSequence([loadRecording('single')]);
  const { client } = await setup(cleanups, { claude: seq, findConversation: async () => true });
  const opened = await ok(client, 'session.open', {});
  const again = await ok(client, 'session.open', { resume: (opened.claudeSessionId as string).toUpperCase() });
  expect(again).toEqual({ sid: opened.sid, claudeSessionId: opened.claudeSessionId, attached: true });
  expect(seq.spawns).toHaveLength(1);
});

// p1a 任务 4.3：两个 open 同时 resume 同一个对话，只开出一个会话。
test('同时以同一个 resume 打开两次：第二次接上第一次开出的会话，只启动一个 claude', async () => {
  const seq = createReplaySpawnSequence([loadRecording('single')]);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { client } = await setup(cleanups, {
    claude: seq,
    findConversation: async () => {
      await gate;
      return true;
    },
  });
  const id = '0bc7bd41-0935-4050-906d-a5142bbae68e';
  const first = call(client, 'session.open', { resume: id });
  const second = call(client, 'session.open', { resume: id });
  await sleep(100);
  release();
  const [a, b] = await Promise.all([first, second]);
  expect(a.error).toBeUndefined();
  expect(b.error).toBeUndefined();
  const results = [a.result, b.result].sort((x, y) => Number(x.attached) - Number(y.attached));
  expect(results[0]).toEqual({ sid: expect.any(String), claudeSessionId: id, attached: false });
  expect(results[1]).toEqual({ sid: results[0].sid, claudeSessionId: id, attached: true });
  expect(seq.spawns).toHaveLength(1);
});

// 统一审查第 3 轮功能-2：补发停着等积压时会话被释放，这个订阅请求回 NO_SUCH_SESSION，不回成功。
test('补发中的会话被释放：订阅请求以 NO_SUCH_SESSION 失败', async () => {
  let backlog = 0;
  const sent: unknown[] = [];
  const noop = () => {};
  const mgr = new SessionManager({
    spawnClaudeCodeProcess: createReplaySpawn(loadRecording('single'), { timeScale: 0 }),
    eventBufferSize: 100,
    interruptTimeoutMs: 5000,
    closeTimeoutMs: 5000,
    controlTimeoutMs: 5000,
    reclaim: { idleMs: 0, unattendedMs: 0 },
    sendEvent: (e) => sent.push(e),
    flow: backlogOnlyFlow(() => backlog),
    sendSubscriptionLost: noop,
    logger: { info: noop, warn: noop, error: noop },
  });
  cleanups.add(() => mgr.closeAll());
  const sids: string[] = [];
  for (let i = 0; i <= MAX_ENDED_SESSIONS; i++) sids.push((await mgr.open({})).sid);
  await mgr.close({ sid: sids[0]! });
  expect(mgr.list().sessions.find((s) => s.sid === sids[0])).toMatchObject({ state: 'ended', lastSeq: 1 });

  backlog = REPLAY_PAUSE_BYTES;
  const sub = mgr.subscribe({ sid: sids[0]!, afterSeq: 0 }, 'c1');
  const outcome = sub.then(
    () => 'resolved',
    (e: unknown) => e,
  );
  await sleep(20);
  expect(sent).toEqual([]); // 前提：补发确实停着

  for (const sid of sids.slice(1)) await mgr.close({ sid });
  const err = await outcome;
  expect(err).toBeInstanceOf(RpcFailure);
  expect((err as RpcFailure).error.code).toBe('NO_SUCH_SESSION');
  expect(mgr.list().sessions.some((s) => s.sid === sids[0])).toBe(false);
});

// ---- 审批和提问（tasks 5.2，design.md 决策 6）----

/** 把模拟 claude 的输出攒起来一次写出：前面的消息和 control_request 落在同一块里，SDK 读到 control_request 时它们还排在内部队列里。 */
function coalescingSpawn(script: ReturnType<typeof loadRecording>, procs: ReplayProcess[]) {
  const inner = createReplaySpawn(script, { timeScale: 0, onSpawn: (p) => procs.push(p) });
  return (spawnOptions: SpawnOptions): SpawnedProcess => {
    const proc = inner(spawnOptions);
    const out = new PassThrough();
    let buf: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    const flush = () => {
      timer = undefined;
      if (buf.length > 0) out.write(Buffer.concat(buf));
      buf = [];
    };
    proc.stdout.on('data', (c: Buffer) => {
      buf.push(c);
      timer ??= setTimeout(flush, 30);
    });
    proc.stdout.on('end', () => {
      if (timer !== undefined) clearTimeout(timer);
      flush();
      out.end();
    });
    return new Proxy(proc, {
      get(t, k) {
        if (k === 'stdout') return out;
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
  };
}

function approvalManager(
  spawn: (o: SpawnOptions) => SpawnedProcess,
  reclaim = { idleMs: 0, unattendedMs: 0 },
  extra: Partial<ConstructorParameters<typeof SessionManager>[0]> = {},
) {
  const sent: any[] = [];
  const logs: unknown[] = [];
  const log = (...a: unknown[]) => logs.push(a);
  const mgr = new SessionManager({
    spawnClaudeCodeProcess: spawn,
    eventBufferSize: 1000,
    interruptTimeoutMs: 5000,
    closeTimeoutMs: 5000,
    controlTimeoutMs: 5000,
    reclaim,
    sendEvent: (e) => sent.push(e),
    flow: backlogOnlyFlow(() => 0),
    sendSubscriptionLost: () => {},
    logger: { info: (...a: unknown[]) => (log(...a), onInfo?.(a[0])), warn: log, error: log },
    ...extra,
  });
  cleanups.add(() => mgr.closeAll());
  let onInfo: ((event: unknown) => void) | undefined;
  return { mgr, sent, logs, onInfo: (f: (event: unknown) => void) => (onInfo = f) };
}

async function openAndAskWithId(mgr: SessionManager, sent: any[]) {
  const { sid, claudeSessionId } = await mgr.open({ permissionMode: 'default' });
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: { type: 'user', message: { role: 'user', content: 'run it' } } } as never);
  let req: any;
  await waitUntil(() => (req = sent.find((e) => e.msg?.type === 'control_request')) !== undefined, 5000, 'control_request');
  return { sid, req, claudeSessionId };
}

async function openAndAsk(mgr: SessionManager, sent: any[]) {
  const { sid } = await mgr.open({ permissionMode: 'default' });
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: { type: 'user', message: { role: 'user', content: 'run it' } } } as never);
  let req: any;
  await waitUntil(() => (req = sent.find((e) => e.msg?.type === 'control_request')) !== undefined, 5000, 'control_request');
  return { sid, req };
}

const settledOf = (sent: any[], requestId: string) =>
  sent.filter((e) => e.msg?.type === 'deepsea_request_settled' && e.msg.request_id === requestId);

test('审批请求排在它之前的 claude 消息后面：claude 的输出整块到达时也一样', async () => {
  const procs: ReplayProcess[] = [];
  const { mgr, sent, logs } = approvalManager(coalescingSpawn(loadRecording('perm-allow'), procs));
  const { req } = await openAndAsk(mgr, sent);
  const proc = procs[0]!;
  const idx = proc.outputs.findIndex((l) => {
    const o = JSON.parse(l);
    return o.type === 'control_request' && o.request?.subtype === 'can_use_tool';
  });
  const before = proc.outputs
    .slice(0, idx)
    .map((l) => JSON.parse(l))
    .filter((o) => o.type !== 'control_response' && o.sdk_host_only !== true);
  // 前提：前面确实有好几条消息，而且和请求是同一块写出的
  expect(before.length).toBeGreaterThan(3);
  const published = sent.filter((e) => e.seq < req.seq).map((e) => e.msg);
  expect(published).toEqual(before);
  expect(req.seq).toBe(before.length + 1);
  // 真实 SDK 上找得到排序依赖的内部字段（升级 SDK 后变了，这里会失败）
  expect(JSON.stringify(logs)).not.toContain('approval_order_unavailable');
});

test('回答在先、关闭在后：只有回答生效，只发一条 settled', async () => {
  const procs: ReplayProcess[] = [];
  const { mgr, sent } = approvalManager(createReplaySpawn(loadRecording('perm-allow'), { timeScale: 0, onSpawn: (p) => procs.push(p) }));
  const { sid, req } = await openAndAsk(mgr, sent);
  const id = req.msg.request_id;
  expect(mgr.answer({ sid, requestId: id, response: { behavior: 'allow' } })).toEqual({});
  await mgr.close({ sid });
  expect(settledOf(sent, id).map((e) => e.msg.outcome)).toEqual(['answered']);
  const answers = procs[0]!.inputMessages.filter((m: any) => m?.type === 'control_response');
  expect(answers).toHaveLength(1);
  expect((answers[0] as any).response.response.behavior).toBe('allow');
});

test('关闭在先、回答在后：回答返回 NO_SUCH_REQUEST，只发一条 cancelled，settled 排在结束事件之前', async () => {
  const { mgr, sent } = approvalManager(createReplaySpawn(loadRecording('perm-allow'), { timeScale: 0 }));
  const { sid, req } = await openAndAsk(mgr, sent);
  const id = req.msg.request_id;
  const closing = mgr.close({ sid });
  let err: unknown;
  try {
    mgr.answer({ sid, requestId: id, response: { behavior: 'allow' } });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(RpcFailure);
  expect((err as RpcFailure).error.code).toBe('NO_SUCH_REQUEST');
  await closing;
  const settled = settledOf(sent, id);
  expect(settled.map((e) => e.msg.outcome)).toEqual(['cancelled']);
  const ended = sent.find((e) => e.msg?.type === 'deepsea_session_state');
  expect(settled[0].seq).toBeLessThan(ended.seq);
  expect(mgr.list().sessions.find((s) => s.sid === sid)!.pending).toBe(0);
});

test('同一个请求回答两次：第二次 NO_SUCH_REQUEST，只发一条 settled', async () => {
  const { mgr, sent } = approvalManager(createReplaySpawn(loadRecording('perm-allow'), { timeScale: 0 }));
  const { sid, req } = await openAndAsk(mgr, sent);
  const id = req.msg.request_id;
  expect(mgr.list().sessions.find((s) => s.sid === sid)!.pending).toBe(1);
  mgr.answer({ sid, requestId: id, response: { behavior: 'allow' } });
  expect(() => mgr.answer({ sid, requestId: id, response: { behavior: 'deny', message: 'no' } })).toThrow(RpcFailure);
  expect(settledOf(sent, id)).toHaveLength(1);
  expect(mgr.list().sessions.find((s) => s.sid === sid)!.pending).toBe(0);
});

test('日志里没有工具参数和回答内容，只有 sid、请求 ID、工具名和结果', async () => {
  const script = loadRecording('perm-deny');
  const { mgr, sent, logs } = approvalManager(createReplaySpawn(script, { timeScale: 0 }));
  const { sid, req } = await openAndAsk(mgr, sent);
  const id = req.msg.request_id;
  const command = String(req.msg.request.input.command);
  expect(command.length).toBeGreaterThan(0);
  mgr.answer({ sid, requestId: id, response: { behavior: 'deny', message: 'deepsea-secret-marker-in-answer' } });
  await waitUntil(() => sent.some((e) => e.msg?.type === 'result'), 5000, 'result');
  const text = JSON.stringify(logs);
  expect(text).not.toContain(command);
  expect(text).not.toContain('deepsea-secret-marker-in-answer');
  const lines = logs.map((l) => JSON.stringify(l)).filter((l) => l.includes(id));
  expect(lines.length).toBe(2);
  for (const l of lines) expect(l).toContain('Bash');
});

// ---- 空闲回收（tasks 6.3，design.md 决策 4）----

const userMessage = (content: string) => ({ type: 'user', message: { role: 'user', content } }) as never;
const stateEvents = (sent: any[]) => sent.filter((e) => e.msg?.type === 'deepsea_session_state').map((e) => e.msg);

test('空闲回收的读循环结束不当作 claude_exited：只出现 dormant，会话仍在、状态为 dormant', async () => {
  const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
  const { mgr, sent } = approvalManager(seq.spawn, { idleMs: 50, unattendedMs: 0 });
  const { sid } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('hi') } as never);
  await waitUntil(() => stateEvents(sent).length > 0, 5000, 'dormant');
  await waitUntil(() => seq.spawns[0]!.proc.exitCode !== null, 5000, 'claude exited');
  await sleep(50);
  expect(stateEvents(sent)).toEqual([{ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' }]);
  expect(mgr.list().sessions.find((x) => x.sid === sid)!.state).toBe('dormant');
  expect(seq.errors).toEqual([]);
});

test('回收进行中收到消息：旧进程退出后才启动新进程，同一时刻最多一个 claude 进程，这一轮正常结束', async () => {
  // 每次启动时还在运行的假进程数（含这次的）；假进程退出时先设 exitCode，下一轮事件循环才发 exit 事件
  const procs: ReplayProcess[] = [];
  let maxAlive = 0;
  const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')], {
    onSpawn: (p) => {
      procs.push(p);
      maxAlive = Math.max(maxAlive, procs.filter((x) => x.exitCode === null && x.signalCode === null).length);
    },
  });
  const { mgr, sent, onInfo } = approvalManager(seq.spawn, { idleMs: 50, unattendedMs: 0 });
  const { sid } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('first') } as never);
  let sentDuringReclaim = false;
  onInfo((event) => {
    if (event !== 'session_reclaiming' || sentDuringReclaim) return;
    sentDuringReclaim = true;
    // 回收已经开始、旧进程还没退出
    expect(seq.spawns[0]!.proc.exitCode).toBeNull();
    expect(mgr.send({ sid, message: userMessage('second') } as never)).toEqual({});
  });
  await waitUntil(() => sent.filter((e) => e.msg?.type === 'result').length >= 2, 5000, 'two results');
  expect(sentDuringReclaim).toBe(true);
  expect(seq.spawns).toHaveLength(2);
  expect(seq.spawns[1]!.args.some((a) => a.startsWith('--resume='))).toBe(true);
  expect(maxAlive).toBe(1);
  expect(stateEvents(sent)[0]).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
  for (const p of seq.spawns) expect(p.proc.errors).toEqual([]);
  expect(seq.errors).toEqual([]);
});

test('从没发过消息就休眠的会话：唤醒时仍以 sessionId 开这个对话，不用 resume（会话记录里还没有它）', async () => {
  const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-1')]);
  const { mgr, sent } = approvalManager(seq.spawn, { idleMs: 50, unattendedMs: 0 });
  const { sid, claudeSessionId } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  await waitUntil(() => stateEvents(sent).length > 0, 5000, 'dormant');
  mgr.send({ sid, message: userMessage('hi') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'result'), 5000, 'result');
  expect(seq.spawns).toHaveLength(2);
  expect(seq.spawns[1]!.args).toContain(`--session-id=${claudeSessionId}`);
  expect(seq.spawns[1]!.args.some((a) => a.startsWith('--resume'))).toBe(false);
});

// ---- 控制指令（tasks 7.2，design.md 决策 7）----

test('claude 拒绝控制指令：CONTROL_FAILED 的 message 是固定文字，不含 claude 返回的原文；设置不变', async () => {
  const procs: ReplayProcess[] = [];
  const { mgr, sent, logs } = approvalManager(createReplaySpawn(loadRecording('controls-reject'), { timeScale: 0, onSpawn: (p) => procs.push(p) }));
  const { sid } = await mgr.open({ model: 'haiku' });
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('Reply with exactly the word: pong') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'result'), 5000, 'result');
  let err: unknown;
  try {
    await mgr.setModel({ sid, model: 'moor-no-such-model' });
  } catch (e) {
    err = e;
  }
  // 前提：claude 回的拒绝里有原文
  const raw = procs[0]!.outputs.find((l) => l.includes('control_response') && l.includes('not found'));
  expect(raw).toContain('moor-no-such-model');
  expect(err).toBeInstanceOf(RpcFailure);
  const e = (err as RpcFailure).error;
  expect(e.code).toBe('CONTROL_FAILED');
  expect(e.data).toEqual({ reason: 'rejected' });
  expect(e.message).not.toContain('moor-no-such-model');
  expect(e.message).not.toContain('not found');
  expect(JSON.stringify(logs)).not.toContain('not found');
  expect(procs[0]!.errors).toEqual([]);
});

// ---- 统一审查第 1 轮 ----

test('功能-A1：关闭进行中、旧进程还没退出时以同一对话 resume：等旧进程退出后才启动新进程', async () => {
  const procs: ReplayProcess[] = [];
  let maxAlive = 0;
  const seq = createReplaySpawnSequence([loadRecording('interrupt'), loadRecording('resume-2')], {
    onSpawn: (p) => {
      procs.push(p);
      maxAlive = Math.max(maxAlive, procs.filter((x) => x.exitCode === null && x.signalCode === null).length);
    },
  });
  const { mgr, sent } = approvalManager(seq.spawn, undefined, { closeTimeoutMs: 800, findConversation: async () => true });
  const a = await mgr.open({});
  await mgr.subscribe({ sid: a.sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid: a.sid, message: userMessage('go') } as never);
  // 前提：这一轮正在进行，关闭要等到超时才结束旧进程
  await waitUntil(() => sent.some((e) => e.msg?.type === 'stream_event'), 5000, 'turn running');
  const closing = mgr.close({ sid: a.sid });
  const b = await mgr.open({ resume: a.claudeSessionId });
  expect(b.attached).toBe(false);
  expect(b.sid).not.toBe(a.sid);
  await closing;
  expect(seq.spawns).toHaveLength(2);
  expect(maxAlive).toBe(1);
});

test('功能-A2：控制指令在途时会话被空闲回收：按休眠处理，回 {}，设置记下、接上时带上', async () => {
  const delayed = loadFaultScript('control-delayed');
  const seq = createReplaySpawnSequence([delayed, loadRecording('resume-2')]);
  const { mgr, sent } = approvalManager(seq.spawn, { idleMs: 300, unattendedMs: 0 }, { closeTimeoutMs: 500 });
  const { sid } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('hello') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'result'), 5000, 'result');
  await mgr.setModel({ sid, model: 'sonnet' });
  // apply_flag_settings 的回应被延迟 3 秒：在途期间空闲满 300ms 开始回收，500ms 后强制结束旧进程
  const t0 = Date.now();
  expect(await mgr.setEffort({ sid, effort: 'low' })).toEqual({});
  // 前提：确实是回收打断了它，不是延迟的回应到了
  expect(Date.now() - t0).toBeLessThan(2500);
  await waitUntil(() => stateEvents(sent).length > 0, 3000, 'dormant');
  expect(stateEvents(sent)).toEqual([{ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' }]);
  expect(mgr.list().sessions.find((x) => x.sid === sid)!.state).toBe('dormant');
  mgr.send({ sid, message: userMessage('again') } as never);
  await waitUntil(() => seq.spawns.length === 2, 5000, 'woken');
  expect(seq.spawns[1]!.args).toContain('--effort=low');
  expect(seq.spawns[1]!.args).toContain('--model=sonnet');
});

test('功能-A2：打断在途时会话被无人值守回收：按休眠处理，回 {}', async () => {
  // 打断发出后 claude 的回应延迟 3 秒（录制第 25 行起），期间请求一直待回答、没有订阅者
  const script = withFaults(loadRecording('perm-interrupt'), [{ kind: 'delay', beforeLine: 25, ms: 3000 }]);
  const { mgr, sent } = approvalManager(createReplaySpawn(script, { timeScale: 0 }), { idleMs: 0, unattendedMs: 300 }, { closeTimeoutMs: 500 });
  const { sid } = await openAndAsk(mgr, sent);
  mgr.dropClient('c1');
  const t0 = Date.now();
  expect(await mgr.interrupt({ sid })).toEqual({});
  expect(Date.now() - t0).toBeLessThan(2500);
  await waitUntil(() => mgr.list().sessions.find((x) => x.sid === sid)!.state === 'dormant', 3000, 'dormant');
});

test('功能-A3：关闭时作废的请求，交给 claude 的 deny 带 interrupt；claude 撤回时的作废不带', async () => {
  const procs: ReplayProcess[] = [];
  const { mgr, sent } = approvalManager(createReplaySpawn(loadRecording('perm-deny'), { timeScale: 0, onSpawn: (p) => procs.push(p) }));
  const { sid, req } = await openAndAsk(mgr, sent);
  await mgr.close({ sid });
  expect(settledOf(sent, req.msg.request_id).map((e) => e.msg.outcome)).toEqual(['cancelled']);
  const answers = procs[0]!.inputMessages.filter((m: any) => m?.type === 'control_response');
  expect(answers).toHaveLength(1);
  expect((answers[0] as any).response.response).toMatchObject({ behavior: 'deny', interrupt: true });

  const procs2: ReplayProcess[] = [];
  const m2 = approvalManager(createReplaySpawn(loadRecording('perm-interrupt'), { timeScale: 0, onSpawn: (p) => procs2.push(p) }));
  const r2 = await openAndAsk(m2.mgr, m2.sent);
  await m2.mgr.interrupt({ sid: r2.sid });
  await waitUntil(() => settledOf(m2.sent, r2.req.msg.request_id).length === 1, 5000, 'cancelled by signal');
  await waitUntil(() => procs2[0]!.inputMessages.some((m: any) => m?.type === 'control_response'), 5000, 'answer');
  const a2 = procs2[0]!.inputMessages.filter((m: any) => m?.type === 'control_response');
  expect((a2[0] as any).response.response.interrupt).toBeUndefined();
});

test('安全-4：合成的审批请求超过深度上限、被换成 deepsea_event_omitted 时立即作废，deny 带 interrupt', async () => {
  const script = loadRecording('perm-deny');
  // 把录制里 can_use_tool 的 input 换成嵌套很深的对象
  let deep: unknown = 'x';
  for (let i = 0; i < 80; i++) deep = { d: deep };
  const lines = script.lines.map((l) => {
    if (l.dir !== 'out' || !l.line.includes('"can_use_tool"')) return l;
    const o = JSON.parse(l.line);
    o.request.input = { command: 'echo hi', nested: deep };
    return { ...l, line: JSON.stringify(o) };
  });
  const procs: ReplayProcess[] = [];
  const { mgr, sent, logs } = approvalManager(createReplaySpawn({ ...script, lines }, { timeScale: 0, onSpawn: (p) => procs.push(p) }));
  const { sid } = await mgr.open({ permissionMode: 'default' });
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('run it') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'deepsea_request_settled'), 5000, 'settled');
  expect(sent.some((e) => e.msg?.type === 'control_request')).toBe(false);
  expect(sent.some((e) => e.msg?.type === 'deepsea_event_omitted')).toBe(true);
  expect(sent.find((e) => e.msg?.type === 'deepsea_request_settled').msg.outcome).toBe('cancelled');
  expect(mgr.list().sessions.find((x) => x.sid === sid)!.pending).toBe(0);
  await waitUntil(() => procs[0]!.inputMessages.some((m: any) => m?.type === 'control_response'), 5000, 'answer');
  const a = procs[0]!.inputMessages.find((m: any) => m?.type === 'control_response') as any;
  expect(a.response.response).toMatchObject({ behavior: 'deny', interrupt: true });
  expect(JSON.stringify(logs)).toContain('approval_request_omitted');
});

test('功能-A4：有过订阅者以后，不订阅的接上不重置无人值守的起点', async () => {
  const { mgr, sent } = approvalManager(createReplaySpawn(loadRecording('perm-deny'), { timeScale: 0 }), { idleMs: 0, unattendedMs: 400 }, {
    findConversation: async () => true,
  });
  const { sid, req, claudeSessionId } = await openAndAskWithId(mgr, sent);
  const leftAt = Date.now();
  mgr.dropClient('c1');
  await sleep(250);
  // 不订阅的接上：起点仍是最后一个订阅者离开的时刻
  expect((await mgr.open({ resume: claudeSessionId })).attached).toBe(true);
  // 没有订阅者，事件收不到，看会话列表
  const listed = () => mgr.list().sessions.find((x) => x.sid === sid)!;
  await waitUntil(() => listed().state === 'dormant', 3000, 'dormant');
  // 接上时重置的话，最早要到 250 + 400 之后才回收
  expect(Date.now() - leftAt).toBeLessThan(250 + 400);
  expect(listed().pending).toBe(0);
  await mgr.subscribe({ sid, afterSeq: req.seq }, 'c2');
  await waitUntil(() => stateEvents(sent).length > 0, 3000, 'replayed');
  expect(stateEvents(sent)).toEqual([{ type: 'deepsea_session_state', state: 'dormant', reason: 'unattended' }]);
  expect(settledOf(sent, req.msg.request_id).map((e) => e.msg.outcome)).toEqual(['cancelled']);
});

test('功能-A8：空闲回收进行中关闭：不发 dormant、不唤醒，结束原因为 closed，回收中积下的消息丢弃', async () => {
  const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
  const { mgr, sent, onInfo } = approvalManager(seq.spawn, { idleMs: 50, unattendedMs: 0 });
  const { sid } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('first') } as never);
  let closing: Promise<unknown> | undefined;
  onInfo((event) => {
    if (event !== 'session_reclaiming' || closing !== undefined) return;
    mgr.send({ sid, message: userMessage('queued') } as never);
    closing = mgr.close({ sid });
  });
  await waitUntil(() => closing !== undefined, 5000, 'reclaiming');
  await closing;
  expect(stateEvents(sent)).toEqual([{ type: 'deepsea_session_state', state: 'ended', reason: 'closed' }]);
  expect(seq.spawns).toHaveLength(1);
  expect(mgr.list().sessions.find((x) => x.sid === sid)!.state).toBe('ended');
});

test('功能-A8：无人值守回收进行中回答：请求已作废，回答返回 NO_SUCH_REQUEST，只有一条 cancelled', async () => {
  const { mgr, sent, onInfo } = approvalManager(createReplaySpawn(loadRecording('perm-deny'), { timeScale: 0 }), { idleMs: 0, unattendedMs: 200 });
  let answerErr: unknown = 'not called';
  const { sid, req } = await openAndAsk(mgr, sent);
  onInfo((event) => {
    if (event !== 'session_reclaiming' || answerErr !== 'not called') return;
    try {
      mgr.answer({ sid, requestId: req.msg.request_id, response: { behavior: 'allow' } });
      answerErr = undefined;
    } catch (err) {
      answerErr = err;
    }
  });
  mgr.dropClient('c1');
  await waitUntil(() => mgr.list().sessions.find((x) => x.sid === sid)!.state === 'dormant', 3000, 'dormant');
  expect((answerErr as RpcFailure).error.code).toBe('NO_SUCH_REQUEST');
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c2');
  await waitUntil(() => stateEvents(sent).length > 0, 3000, 'replayed');
  expect(settledOf(sent, req.msg.request_id).map((e) => e.msg.outcome)).toEqual(['cancelled']);
});

test('功能-A8：空闲回收进行中发控制指令：设置类只记设置、回 {}，唤醒时带上；stopTask 回 no_process', async () => {
  const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
  const { mgr, sent, onInfo } = approvalManager(seq.spawn, { idleMs: 50, unattendedMs: 0 });
  const { sid } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('first') } as never);
  let calls: Promise<unknown>[] | undefined;
  onInfo((event) => {
    if (event !== 'session_reclaiming' || calls !== undefined) return;
    calls = [
      mgr.setModel({ sid, model: 'sonnet' }),
      mgr.stopTask({ sid, taskId: 'task-1' }).then(
        () => 'resolved',
        (err: unknown) => err,
      ),
    ];
  });
  await waitUntil(() => calls !== undefined, 5000, 'reclaiming');
  const [model, stop] = await Promise.all(calls!);
  expect(model).toEqual({});
  expect((stop as RpcFailure).error).toMatchObject({ code: 'CONTROL_FAILED', data: { reason: 'no_process' } });
  await waitUntil(() => stateEvents(sent).length > 0, 5000, 'dormant');
  expect(seq.spawns).toHaveLength(1);
  mgr.send({ sid, message: userMessage('again') } as never);
  await waitUntil(() => seq.spawns.length === 2, 5000, 'woken');
  expect(seq.spawns[1]!.args).toContain('--model=sonnet');
});

test('功能-A2-1：回收途中收到 claude 的拒绝：照常报 CONTROL_FAILED rejected，不记设置', async () => {
  // set_model 的拒绝回应（control-rejected 第 20 行）晚 600ms 到，期间空闲满 300ms 开始回收
  const rejected = withFaults(loadFaultScript('control-rejected'), [{ kind: 'delay', beforeLine: 20, ms: 600 }]);
  const seq = createReplaySpawnSequence([rejected, loadRecording('resume-2')]);
  const { mgr, sent, onInfo } = approvalManager(seq.spawn, { idleMs: 300, unattendedMs: 0 }, { closeTimeoutMs: 2000 });
  const { sid } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('hello') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'result'), 5000, 'result');
  let reclaimingAt: number | undefined;
  onInfo((event) => {
    if (event === 'session_reclaiming') reclaimingAt ??= Date.now();
  });
  const err = await mgr.setModel({ sid, model: 'sonnet' }).then(
    () => undefined,
    (e: unknown) => e,
  );
  // 前提：拒绝到达时会话已经在回收
  expect(reclaimingAt).toBeDefined();
  expect((err as RpcFailure).error).toMatchObject({ code: 'CONTROL_FAILED', data: { reason: 'rejected' } });
  await waitUntil(() => stateEvents(sent).length > 0, 5000, 'dormant');
  mgr.send({ sid, message: userMessage('again') } as never);
  await waitUntil(() => seq.spawns.length === 2, 5000, 'woken');
  expect(seq.spawns[1]!.args.some((a) => a.startsWith('--model=sonnet'))).toBe(false);
});

test('功能-A3-2：回收途中控制指令超时（没等到回答）：按休眠处理，回 {}，设置记下、接上时带上', async () => {
  // apply_flag_settings 的回应被延迟 3 秒；空闲满 100ms 开始回收，控制指令 300ms 超时，2 秒后才强制结束旧进程
  const delayed = loadFaultScript('control-delayed');
  const seq = createReplaySpawnSequence([delayed, loadRecording('resume-2')]);
  const { mgr, sent, onInfo } = approvalManager(seq.spawn, { idleMs: 100, unattendedMs: 0 }, { closeTimeoutMs: 2000, controlTimeoutMs: 300 });
  const { sid } = await mgr.open({});
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('hello') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'result'), 5000, 'result');
  let reclaimingAt: number | undefined;
  onInfo((event) => {
    if (event === 'session_reclaiming') reclaimingAt ??= Date.now();
  });
  // 录制里先是 set_model（立即回应），再是被延迟的 apply_flag_settings
  await mgr.setModel({ sid, model: 'sonnet' });
  const t0 = Date.now();
  expect(await mgr.setEffort({ sid, effort: 'low' })).toEqual({});
  // 前提：超时时会话已经在回收，而且是超时让它返回的，不是强制结束旧进程（query 关闭）
  expect(reclaimingAt).toBeDefined();
  expect(Date.now() - t0).toBeLessThan(1500);
  await waitUntil(() => stateEvents(sent).length > 0, 5000, 'dormant');
  expect(stateEvents(sent)).toEqual([{ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' }]);
  mgr.send({ sid, message: userMessage('again') } as never);
  await waitUntil(() => seq.spawns.length === 2, 5000, 'woken');
  expect(seq.spawns[1]!.args).toContain('--effort=low');
  expect(seq.spawns[1]!.args).toContain('--model=sonnet');
});

test('功能-A2-2：两个 resume 同时查会话记录，先查完的开出会话后开始关闭：后查完的等旧进程退出才启动', async () => {
  const procs: ReplayProcess[] = [];
  let maxAlive = 0;
  const seq = createReplaySpawnSequence([loadRecording('interrupt'), loadRecording('resume-2')], {
    onSpawn: (p) => {
      procs.push(p);
      maxAlive = Math.max(maxAlive, procs.filter((x) => x.exitCode === null && x.signalCode === null).length);
    },
  });
  // 前两次查记录各卡在一个闸门上，由测试按顺序放行；之后的立即返回
  const gates: Array<() => void> = [];
  let finds = 0;
  const findConversation = async () => {
    if (++finds <= 2) await new Promise<void>((r) => gates.push(r));
    return true;
  };
  const { mgr, sent } = approvalManager(seq.spawn, undefined, { closeTimeoutMs: 800, findConversation });
  const conversation = randomUUID();
  const opening1 = mgr.open({ resume: conversation });
  await waitUntil(() => gates.length === 1, 5000, 'first find started');
  const opening2 = mgr.open({ resume: conversation });
  await waitUntil(() => gates.length === 2, 5000, 'second find started');
  gates[0]!();
  const a = await opening1;
  expect(a.attached).toBe(false);
  await mgr.subscribe({ sid: a.sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid: a.sid, message: userMessage('go') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'stream_event'), 5000, 'turn running');
  // 第二个 open 还在查记录时，第一个开出的会话开始关闭（这一轮在进行，要等到超时）
  const closing = mgr.close({ sid: a.sid });
  gates[1]!();
  const b = await opening2;
  expect(b.attached).toBe(false);
  expect(b.sid).not.toBe(a.sid);
  await closing;
  expect(seq.spawns).toHaveLength(2);
  expect(maxAlive).toBe(1);
  // 前提：复查确实发生了（第二个 open 等旧进程退出后又查了一次记录）
  expect(finds).toBe(3);
});

test('功能-A2-3：有过订阅者、休眠后不订阅地发消息唤醒：起点仍是订阅者离开的时刻，新请求一到就按无人值守回收', async () => {
  const seq = createReplaySpawnSequence([loadRecording('single'), loadRecording('perm-deny')]);
  const { mgr, sent, onInfo } = approvalManager(seq.spawn, { idleMs: 100, unattendedMs: 800 });
  const at: Record<string, number> = {};
  onInfo((event) => {
    if (typeof event === 'string') at[event] = Date.now();
  });
  const { sid } = await mgr.open({ permissionMode: 'default' });
  await mgr.subscribe({ sid, afterSeq: 0 }, 'c1');
  mgr.send({ sid, message: userMessage('first') } as never);
  await waitUntil(() => sent.some((e) => e.msg?.type === 'result'), 3000, 'result');
  const leftAt = Date.now();
  mgr.dropClient('c1');
  const listed = () => mgr.list().sessions.find((x) => x.sid === sid)!;
  await waitUntil(() => listed().state === 'dormant', 2000, 'idle dormant');
  // 等过了"离开时刻 + 等待上限"
  await sleep(Math.max(0, leftAt + 900 - Date.now()));
  delete at['session_reclaiming'];
  mgr.send({ sid, message: userMessage('run it') } as never);
  await waitUntil(() => at['approval_requested'] !== undefined && listed().state === 'dormant', 3000, 'unattended dormant after wake');
  expect(seq.spawns).toHaveLength(2);
  // 唤醒时重置起点的话，要到请求出现后约 800ms 才回收
  expect(at['session_reclaiming']! - at['approval_requested']!).toBeLessThan(400);
  expect(listed().pending).toBe(0);
});

/** perm-deny 录制里，第一个审批请求被回答之后 claude 又发一个请求（只在测试里构造，用来模拟关闭、回收途中的新请求）。 */
function twoRequestScript() {
  const base = loadRecording('perm-deny');
  const at = base.lines.findIndex((l) => l.dir === 'in' && l.line.includes('"control_response"') && l.line.includes('"behavior"'));
  expect(at).toBeGreaterThan(0);
  const req = base.lines[at - 1]!;
  expect(req.dir === 'out' && req.line.includes('"can_use_tool"')).toBe(true);
  const SECOND = '00000000-0000-4000-8000-0000000000ff';
  const first = JSON.parse(req.line).request_id as string;
  const extra = [
    { ...req, line: req.line.replace(first, SECOND) },
    { ...base.lines[at]!, line: base.lines[at]!.line.replace(first, SECOND) },
  ];
  return { ...base, name: 'perm-deny-two-requests', lines: [...base.lines.slice(0, at + 1), ...extra, ...base.lines.slice(at + 1)] };
}

for (const how of ['close', 'unattended'] as const) {
  test(`安全2-5：${how === 'close' ? '关闭' : '无人值守回收'}途中 claude 又发来审批请求：不登记、不发事件，直接交给 claude 带 interrupt 的 deny`, async () => {
    const procs: ReplayProcess[] = [];
    const reclaim = how === 'close' ? { idleMs: 0, unattendedMs: 0 } : { idleMs: 0, unattendedMs: 200 };
    const { mgr, sent, logs } = approvalManager(createReplaySpawn(twoRequestScript(), { timeScale: 0, onSpawn: (p) => procs.push(p) }), reclaim, {
      closeTimeoutMs: 1000,
    });
    const { sid } = await openAndAsk(mgr, sent);
    if (how === 'close') await mgr.close({ sid });
    else {
      mgr.dropClient('c1');
      await waitUntil(() => mgr.list().sessions.find((x) => x.sid === sid)!.state === 'dormant', 3000, 'dormant');
    }
    const answers = procs[0]!.inputMessages.filter((m: any) => m?.type === 'control_response') as any[];
    // 前提：第二个请求确实在途中到了
    expect(answers).toHaveLength(2);
    for (const a of answers) expect(a.response.response).toMatchObject({ behavior: 'deny', interrupt: true });
    const requested = logs.filter((l: any) => l[0] === 'approval_requested');
    expect(requested).toHaveLength(1);
    expect(logs.some((l: any) => l[0] === 'approval_request_while_stopping')).toBe(true);
    expect(sent.filter((e) => e.msg?.type === 'control_request')).toHaveLength(1);
  });
}

/** 中转端写给 claude 的用户消息。 */
const usersGiven = (proc: ReplayProcess): unknown[] => proc.inputMessages.filter((m) => m?.type === 'user');

// p1c design.md 决策 6「轮次判定」：一轮进行中再发的消息由 claude 合进当前这一轮，只有一个 result。
// result 之后不在轮次中，session.interrupt 直接返回，不把中断请求交给 claude（按 send 计数时还剩一轮，会交给 claude）。
test('两条消息合成一轮：result 之后调用 session.interrupt 不把中断请求交给 claude', async () => {
  const seq = createReplaySpawnSequence([loadRecording('midturn')]);
  const { agent, client } = await setup(cleanups, { claude: seq });
  const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
  await subscribe(client, sid, 0);
  await send(client, sid, 'run sleep 8 in the foreground, then reply waited');
  await waitUntil(() => seq.spawns.length === 1 && usersGiven(seq.spawns[0]!.proc).length === 1, 3000, 'first message');
  await send(client, sid, 'also reply extra');
  await waitForResults(client, sid, 1);
  // 前提：两条消息都交给了 claude，只有一个 result
  expect(usersGiven(seq.spawns[0]!.proc)).toHaveLength(2);
  expect(events(client, sid).filter(isResult)).toHaveLength(1);

  expect(await ok(client, 'session.interrupt', { sid })).toEqual({});
  await sleep(200);
  expect(controlRequestsGiven(seq.spawns[0]!.proc, 'interrupt')).toEqual([]);
  expect(seq.errors).toEqual([]);
  expectNoReplayErrors(agent);
});

// p1c design.md 决策 6「分叉」：回收时旧进程退出后，分叉会话还没发过消息，就用 findConversation(新 ID) 现查
// claude 有没有写下新对话的记录；写下了就改用 resume，免得第二次用同一个 --session-id 分叉。
test('分叉后已写下记录就改用 resume：还没发消息就休眠，回收时查到新对话的记录，再发消息时以 --resume=<新 ID> 启动', async () => {
  const from = randomUUID();
  const at = randomUUID();
  const seq = createReplaySpawnSequence([loadRecording('fork-2'), loadRecording('fork-2')]);
  const records = fakeFindConversation([from]);
  const messages = fakeFindMessage();
  messages.add(from, at);
  const { client } = await setup(cleanups, { claude: seq, findConversation: records.find, findMessage: messages.find, reclaim: { idleMs: 300 } });
  const opened = await ok(client, 'session.open', { resume: from, forkAt: at });
  const id: string = opened.claudeSessionId;
  // claude 启动时就写下了新对话的记录（宿主机上由假实现代替）
  records.known.add(id);
  await subscribe(client, opened.sid, 0);
  await waitForEvent(client, opened.sid, isDormant('idle'), { timeoutMs: 3000 });
  // 前提：休眠前只以分叉方式启动过一次，还没发过消息
  expect(seq.spawns).toHaveLength(1);
  expect(seq.spawns[0]!.args).toContain('--fork-session');
  expect(usersGiven(seq.spawns[0]!.proc)).toEqual([]);
  // 回收时查过新对话
  expect(records.calls.some((c) => c.claudeSessionId === id)).toBe(true);

  await send(client, opened.sid, 'hello');
  await waitUntil(() => seq.spawns.length === 2, 3000, 'second launch');
  const args = seq.spawns[1]!.args;
  expect(args).toContain(`--resume=${id}`);
  expect(args).not.toContain('--fork-session');
  expect(args.some((a) => a.startsWith('--resume-session-at'))).toBe(false);
  expect(args.some((a) => a.startsWith('--session-id'))).toBe(false);
});

test('禁用列表：Skill 在前、MCP 在后，按给的顺序；两个列表都空时不带 --disallowedTools', async () => {
  const seq = createReplaySpawnSequence([loadRecording('single'), loadRecording('single')]);
  const { client } = await setup(cleanups, { claude: seq });
  await ok(client, 'session.open', { disabledMcpServers: ['b.srv', 'a'], disabledSkills: ['z', 'design:ux-copy'] });
  await ok(client, 'session.open', { disabledSkills: [], disabledMcpServers: [] });
  await waitUntil(() => seq.spawns.length === 2, 3000, 'two launches');
  expect(disallowedToolsArg(seq.spawns[0]!.args)).toEqual(['Skill(z)', 'Skill(design:ux-copy)', 'mcp__b_srv', 'mcp__a']);
  expect(seq.spawns[1]!.args.some((a) => a.startsWith('--disallowedTools'))).toBe(false);
});

// p1c design.md 决策 6「pendingRequests」：作废的请求不在列表里，已结束的会话返回空数组（不报 NO_SUCH_SESSION）。
test('session.pendingRequests：会话关闭、请求作废之后返回空数组', async () => {
  const seq = createReplaySpawnSequence([loadRecording('perm-allow')]);
  const { client } = await setup(cleanups, { claude: seq });
  const sid = await openSession(client, { permissionMode: 'default' });
  await subscribe(client, sid, 0);
  await send(client, sid, 'make the dir');
  await waitForEvent(client, sid, (e) => e.msg?.type === 'control_request');
  // 前提：关闭前列表里有这个请求
  expect((await ok(client, 'session.pendingRequests', { sid })).requests).toHaveLength(1);
  expect(await ok(client, 'session.close', { sid })).toEqual({});
  await waitForEvent(client, sid, (e) => e.msg?.type === 'deepsea_request_settled' && e.msg?.outcome === 'cancelled');
  expect(await ok(client, 'session.pendingRequests', { sid })).toEqual({ requests: [] });
});

// p2-manager design.md 决策 15「停止」：中断和停任务都失败时，data 取第一个失败（中断那一步）。
test('停止：中断被拒绝、第一个任务的 stop_task 也被拒绝：两个任务都发了 stop_task，CONTROL_FAILED 的 data 是 {rejected, interrupt}', async () => {
  // stop-task-rejected 拒绝第一个 stop_task（第 105 行）；再把第 96 行中断的成功回应换成拒绝（同 stop-steps.int.test.ts）
  const script = withFaults(loadFaultScript('stop-task-rejected'), [
    { kind: 'replace', line: 96, with: 'control_error', error: 'Interrupt could not be delivered', error_code: 'rejected' },
  ]);
  const { agent, client } = await setup(cleanups, { claude: script });
  const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
  await subscribe(client, sid, 0);
  await send(client, sid, 'run sleep 600 and sleep 601 in the background, then wait 30 seconds');
  await waitForEvent(client, sid, (e) => e.msg?.type === 'system' && e.msg?.subtype === 'background_tasks_changed' && e.msg?.tasks?.length === 2);
  // 前提：这一轮还没结束
  expect(events(client, sid).some(isResult)).toBe(false);

  const err = await fails(client, 'session.interrupt', { sid, stopTasks: true }, 'CONTROL_FAILED');
  expect(err.data).toEqual({ reason: 'rejected', step: 'interrupt' });
  const proc = agent.claudes[0]!;
  expect(controlRequestsGiven(proc).map((r) => r.subtype)).toEqual(['initialize', 'interrupt', 'stop_task', 'stop_task']);
  // 前提：第一个 stop_task 确实也被拒绝了
  const firstStop = proc.inputMessages.find((m: any) => m?.type === 'control_request' && m?.request?.subtype === 'stop_task') as any;
  const answer = proc.outputs.map((l) => JSON.parse(l)).find((o) => o.type === 'control_response' && o.response?.request_id === firstStop.request_id);
  expect(answer?.response?.subtype).toBe('error');
  expectNoReplayErrors(agent);
});
