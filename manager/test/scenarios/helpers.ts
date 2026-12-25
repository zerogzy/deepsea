// 管理端网关场景测试共用的小工具（不是测试文件）。只依赖测试脚手架和协议包，不依赖网关实现。
import { RESERVED_CID } from '@deepsea/protocol';
import type { Method } from '@deepsea/protocol';
import type { AdminClient, ConnectOptions, ConnectResult, FakeProvider, ReceivedFrame, TestConnection, TestManager } from '../../../packages/test-kit/src/index.ts';

/** 使用端发一个 RPC 请求。 */
export function sendRpc(conn: TestConnection, id: string, method: Method | string, params?: unknown): void {
  conn.send(params === undefined ? { ch: 'rpc', id, method } : { ch: 'rpc', id, method, params });
}

/** 是请求形状的帧（管理端转给中转端的）。 */
export const isRequest = (f: ReceivedFrame): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc' && typeof f.method === 'string';

/** 是 RPC 响应。给了 id 时只认这个 id。 */
export const isResponse =
  (id?: string) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' &&
    f !== null &&
    !Buffer.isBuffer(f) &&
    f.ch === 'rpc' &&
    f.method === undefined &&
    (id === undefined || f.id === id);

/** 任何 RPC 帧（请求或响应）。 */
export const isRpc = (f: ReceivedFrame): boolean => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc';

/** 会话事件。给了 sid 时只认这个会话。 */
export const isEvent =
  (sid?: string) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && (sid === undefined || f.sid === sid);

/** agent_status 通知。 */
export const isStatus =
  (online?: boolean) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' &&
    f !== null &&
    !Buffer.isBuffer(f) &&
    f.ch === 'ctl' &&
    f.type === 'agent_status' &&
    (online === undefined || f.online === online);

/** exec 的合法结果。 */
export function execResult(stdout = ''): Record<string, unknown> {
  return { exitCode: 0, signal: null, stdout, stderr: '', timedOut: false, truncated: false };
}

/** 按方法给出合法的结果。 */
export function resultFor(method: string): unknown {
  switch (method) {
    case 'session.open':
      return { sid: 'sess-auto' };
    case 'session.list':
      return { sessions: [] };
    case 'exec':
      return execResult('auto');
    default:
      return {};
  }
}

/**
 * 让模拟中转端自动回复收到的每个请求（合法结果）。返回收到的请求列表（按到达顺序）。
 * 直接挂在底层 ws 上，不消耗 next() 的队列。
 */
export function autoReply(agent: TestConnection): ReceivedFrame[] {
  const seen: ReceivedFrame[] = [];
  agent.ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let f: ReceivedFrame;
    try {
      f = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8'));
    } catch {
      return;
    }
    if (!isRequest(f)) return;
    // 管理端在中转端连上时以 cid mgr 发的 agent.setReclaim，测试工具的原始连接默认已经代回了 {}
    // （TestManager.connectAgent 的 answerSetReclaim）；这里直接挂在 ws 上看得到它，跳过，免得记进 seen、重复回复。
    // 对 answerSetReclaim: false 的连接不要用 autoReply：这一帧就没人回了。
    if (f.method === 'agent.setReclaim' && f.cid === RESERVED_CID) return;
    // 同样的理由：审计订阅（design.md 决策 10）在中转端连上时以 cid mgr 发 session.list、转发的 session.open 成功时
    // 以 cid mgr 发 session.subscribe，测试工具默认已经代回（answerAudit，记进 answeredAudit），这里跳过。
    // 对 answerAudit: false 的连接不要用 autoReply：这两帧就没人回了。
    if ((f.method === 'session.list' || f.method === 'session.subscribe') && f.cid === RESERVED_CID) return;
    // agent.health（决策 13）也以 cid mgr 发，测试工具默认代回 EMPTY_HEALTH（answerHealth）。它在连上 60 秒后、
    // 以及授权成功后（pollNow）才发，真时钟的测试一般碰不到；但碰到时这里再回一次 {} 就是对同一 id 的重复回复，
    // 还会多记一条 seen，所以一并跳过。对 answerHealth: false 的连接同样不要用 autoReply。
    if (f.method === 'agent.health' && f.cid === RESERVED_CID) return;
    // agent.usage（决策 14）同样以 cid mgr 发（中转端连上 5 分钟后、之后每小时），测试工具默认代回 {days: []}
    // （answerUsage，记进 answeredUsage）。推进假时钟的测试会碰到；这里再回一次就是对同一 id 的重复回复，也多记一条 seen，
    // 所以跳过。对 answerUsage: false 的连接同样不要用 autoReply。
    if (f.method === 'agent.usage' && f.cid === RESERVED_CID) return;
    seen.push(f);
    agent.send({ ch: 'rpc', id: f.id, result: resultFor(f.method) });
  });
  return seen;
}

/**
 * 使用端订阅一个会话，模拟中转端回成功结果，等使用端收到响应。返回中转端看到的该使用端连接的 cid。
 */
export async function subscribe(client: TestConnection, agent: TestConnection, sid: string, id = `sub-${sid}`): Promise<string> {
  sendRpc(client, id, 'session.subscribe', { sid, afterSeq: 0 });
  const req = await agent.next((f) => isRequest(f) && f.method === 'session.subscribe' && f.params?.sid === sid);
  agent.send({ ch: 'rpc', id: req.id, result: {} });
  const res = await client.next(isResponse(id));
  if (res.error !== undefined) throw new Error(`subscribe failed: ${JSON.stringify(res.error)}`);
  return req.cid as string;
}

/**
 * 等 conn.frames 里下标 mark 之后出现满足条件的帧（不经过 next 的队列，用来区分"之后才到的"帧）。
 */
export async function waitFrameAfter(
  conn: TestConnection,
  mark: number,
  predicate: (f: ReceivedFrame) => boolean,
  timeoutMs = 5000,
): Promise<ReceivedFrame> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = conn.frames.slice(mark).find(predicate);
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`no matching frame after index ${mark} within ${timeoutMs} ms`);
    await sleep(10);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 等一个 Promise，超时报错。 */
export async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 构造一条大小正好为 bytes 字节（UTF-8）的合法 exec 请求文本，stdin 用 ASCII 填充。 */
export function execRequestOfSize(id: string, command: string, bytes: number): string {
  const head = `{"ch":"rpc","id":"${id}","method":"exec","params":{"command":"${command}","stdin":"`;
  const tail = `"}}`;
  const pad = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
  if (pad < 0) throw new Error('requested size too small');
  const text = head + 'a'.repeat(pad) + tail;
  if (Buffer.byteLength(text) !== bytes) throw new Error('size mismatch');
  return text;
}

// ---- 数据库模式（startTestManager）用的小工具（p2-manager 第 8 组） ----

/** 建一个子账号和一台分给它的 VM（建 VM → markReady → 分配），返回子账号 ID、vmId 和假接口截下的接入凭据。 */
export async function subWithVm(
  tm: TestManager,
  username: string,
  password: string,
  vmName: string,
): Promise<{ subId: number; vmId: string; agentToken: string }> {
  const subId = await tm.createSubAccount(username, password);
  const { vmId, agentToken } = await tm.createVm(vmName);
  tm.markReady(vmId);
  const res = await tm.assign(vmId, subId);
  if (res.status !== 200) throw new Error(`assign ${vmName} to ${username} failed: ${res.status} ${String(res.body?.error)}`);
  return { subId, vmId, agentToken };
}

/**
 * 同 tm.createVm：经给定的后台会话建一台 VM，返回 vmId 和假接口截下的接入凭据。
 * tm.createVm、createSubAccount、assign 每次都重新登录后台（每次一个 scrypt），一个用例里调好几次时用这几个省掉重复登录。
 */
export async function createVmAs(tm: TestManager, s: AdminClient, name: string): Promise<{ vmId: string; agentToken: string }> {
  const res = await s.post('/admin/api/vms', { name, cpuCount: 2, memoryMiB: 4096, diskGiB: 64 });
  if (res.status !== 201) throw new Error(`create vm ${name} failed: ${res.status} ${String(res.body?.error)}`);
  const vmId = res.body.id as string;
  const agentToken = (tm.provider as Partial<FakeProvider>).agentToken?.(vmId);
  if (agentToken === undefined) throw new Error('createVmAs needs the default fake provider');
  return { vmId, agentToken };
}

/** 同 tm.createSubAccount，经给定的后台会话。 */
export async function createSubAccountAs(s: AdminClient, username: string, password: string): Promise<number> {
  const res = await s.post('/admin/api/sub-accounts', { username, password });
  if (res.status !== 201) throw new Error(`create sub account ${username} failed: ${res.status} ${String(res.body?.error)}`);
  return res.body.id as number;
}

/** 同 subWithVm，经给定的后台会话（只登录一次后台）。 */
export async function subWithVmAs(
  tm: TestManager,
  s: AdminClient,
  username: string,
  password: string,
  vmName: string,
): Promise<{ subId: number; vmId: string; agentToken: string }> {
  const subId = await createSubAccountAs(s, username, password);
  const { vmId, agentToken } = await createVmAs(tm, s, vmName);
  tm.markReady(vmId);
  const res = await s.post(`/admin/api/vms/${vmId}/assign`, { subAccountId: subId });
  if (res.status !== 200) throw new Error(`assign ${vmName} to ${username} failed: ${res.status} ${String(res.body?.error)}`);
  return { subId, vmId, agentToken };
}

/**
 * 用接入凭据连上中转端入口的 /agent（原始连接，测试自己读请求、回响应），握手失败时抛错。
 * 默认自动回管理端连上时下发的 agent.setReclaim；要自己读、自己回时传 `{ answerSetReclaim: false }`。
 */
export async function mustConnectAgent(tm: TestManager, agentToken: string, options?: ConnectOptions): Promise<TestConnection> {
  const r = await tm.connectAgent(agentToken, options);
  if (!r.ok) throw new Error(`connect /agent failed: ${r.status ?? r.error}`);
  return r.conn;
}

/** 用票据连上使用端入口的 /client，握手失败时抛错。 */
export async function mustConnectClient(tm: TestManager, ticket: string): Promise<TestConnection> {
  const r = await tm.connectClient(ticket);
  if (!r.ok) throw new Error(`connect /client failed: ${r.status ?? r.error}`);
  return r.conn;
}

/** 只取握手结果的要点（连接成功时不把整个 ws 对象连同 Authorization 头打进断言输出）。 */
export function handshakeOutcome(r: ConnectResult): { ok: boolean; status?: number } {
  if (r.ok) {
    // 本不该连上的连接也要断开，免得留到 stop 之后
    r.conn.terminate();
    return { ok: true };
  }
  return { ok: false, status: r.status };
}

/** 等日志里某个事件达到 n 条（确认管理端已经处理完连接关闭这一类异步的事）。 */
export async function waitLogCount(tm: TestManager, event: string, n: number, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (tm.logs().filter((e) => e.event === event).length < n) {
    if (Date.now() > deadline) throw new Error(`log "${event}" did not reach ${n} within ${timeoutMs} ms`);
    await sleep(10);
  }
}
