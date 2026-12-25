// audit-log 场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、协议包和审计的接口类型（manager/src/audit/），
// 不依赖审计的实现细节。
//
// 约定（p2-manager tasks.md 13.3 交给主代理接线时保证）：
// - tm.app.audit 是 manager/src/audit/index.ts 的 Audit；等写完用 audit.writer.flush()；
// - 审计文件在 audit.dir（数据目录/audit/），每天一个 YYYY-MM-DD.jsonl，每行一条 AuditRecord；
// - 管理端在中转端连上时以 cid mgr 发 session.list，再对每个会话发 session.subscribe；转发的 session.open 成功后
//   以 mgr 订阅新会话（design.md 决策 10「订阅」）。
//
// 中转端用原始连接（tm.connectAgent，传 answerAudit: false 关掉测试工具默认的代回）模拟：MgrResponder 替测试回管理端以 mgr 发的 session.list、session.subscribe，
// 并记下每次订阅的 sid 和 afterSeq；使用端的请求由测试自己读、自己回（谓词 isClientRequest 排除 cid 为 mgr 的请求）。
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { RESERVED_CID } from '@deepsea/protocol';
import type { StreamFrame } from '@deepsea/protocol';
import { expect } from 'vitest';
import type { Audit } from '../../../src/audit/index.ts';
import type { AdminClient, AdminHttpResponse, ConnectOptions, ReceivedFrame, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { isRequest, isResponse, mustConnectAgent, mustConnectClient, sendRpc, sleep, subWithVmAs } from '../helpers.ts';

export const PASSWORD = 'deepsea-test-pass-1';
/** 等审计写进文件的期限（本机回环上的转发加一次文件追加）。 */
export const AUDIT_WAIT_MS = 3_000;
/** 等管理端以 mgr 订阅的期限。 */
export const MGR_WAIT_MS = 3_000;
const POLL_MS = 20;

/** 审计文件里的一条记录（AuditRecord，按普通对象读，方便断言）。 */
export type Rec = Record<string, any>;

/** 测试用的 Claude 会话 ID（UUID 格式）。 */
export const UUID_1 = '00000000-0000-4000-8000-000000000001';
export const UUID_2 = '00000000-0000-4000-8000-000000000002';
export const UUID_3 = '00000000-0000-4000-8000-000000000003';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** tm.app.audit；还没接进 startManager 时抛错（测试因此失败，而不是空过）。 */
export function auditOf(m: TestManager): Audit {
  const a = (m.app as unknown as { audit?: Audit }).audit;
  if (a === undefined || a === null) throw new Error('tm.app.audit 不存在：审计还没有接进 startManager');
  return a;
}

/** 审计目录下的日期文件名（YYYY-MM-DD.jsonl），从早到晚。目录不存在时为空。 */
export function auditFileNames(m: TestManager): string[] {
  const dir = auditOf(m).dir;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
    .sort();
}

/** 一个审计文件的原文；不存在时为空字符串。 */
export function auditFileText(m: TestManager, name: string): string {
  const file = path.join(auditOf(m).dir, name);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** 等写完，读出全部审计文件的记录（按文件日期、行的先后）。解析不了的行让测试失败。 */
export async function auditRecords(m: TestManager): Promise<Rec[]> {
  await auditOf(m).writer.flush();
  const out: Rec[] = [];
  for (const name of auditFileNames(m)) {
    for (const line of auditFileText(m, name).split('\n')) {
      if (line === '') continue;
      out.push(JSON.parse(line) as Rec);
    }
  }
  return out;
}

/** 全部审计文件的原文拼在一起（查某个串在不在审计里）。 */
export async function auditText(m: TestManager): Promise<string> {
  await auditOf(m).writer.flush();
  return auditFileNames(m)
    .map((n) => auditFileText(m, n))
    .join('');
}

/** 轮询审计文件，直到 pred 对全部记录成立，返回那时的记录；超时报错（带 what）。 */
export async function waitAudit(m: TestManager, pred: (recs: Rec[]) => boolean, what: string, timeoutMs = AUDIT_WAIT_MS): Promise<Rec[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const recs = await auditRecords(m);
    if (pred(recs)) return recs;
    if (Date.now() > deadline) throw new Error(`审计里没有等到：${what}（${timeoutMs} 毫秒内；现有 ${recs.length} 条：${summary(recs)}）`);
    await sleep(POLL_MS);
  }
}

function summary(recs: Rec[]): string {
  return recs
    .slice(-12)
    .map((r) => `${r.cat}/${r.kind}${r.method ? `:${r.method}` : ''}${r.action ? `:${r.action}` : ''}${r.seq !== undefined ? `#${r.seq}` : ''}`)
    .join(', ')
    .slice(0, 600);
}

/** 会话 sid 的消息记录（kind message），按记录先后。 */
export const messagesOf = (recs: Rec[], sid: string): Rec[] => recs.filter((r) => r.cat === 'chat' && r.kind === 'message' && r.sid === sid);
/** 会话指令记录（kind command）。 */
export const commandsOf = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'chat' && r.kind === 'command');

// ---- 模拟中转端 ----

/** 使用端经管理端转来的请求（cid 不是 mgr）。给了 method 时只认这个方法。 */
export const isClientRequest =
  (method?: string) =>
  (f: ReceivedFrame): boolean =>
    isRequest(f) && f.cid !== RESERVED_CID && (method === undefined || f.method === method);

/** 管理端以 mgr 发来的请求。 */
export const isMgrRequest =
  (method?: string) =>
  (f: ReceivedFrame): boolean =>
    isRequest(f) && f.cid === RESERVED_CID && (method === undefined || f.method === method);

/** session.list 的一项（字段齐全，管理端按协议校验结果时也能过）。 */
export function sessionInfo(sid: string, lastSeq: number, claudeSessionId = UUID_1): Record<string, unknown> {
  return {
    sid,
    state: 'idle',
    lastSeq,
    claudeSessionId,
    pending: 0,
    cwd: '/home/deepsea',
    model: null,
    effort: null,
    permissionMode: 'auto',
    backgroundTasks: 0,
  };
}

/**
 * 替原始中转端连接回管理端以 mgr 发的 session.list（回 sessions）和 session.subscribe（回 {}），记下每次订阅。
 * 挂上时先补回连接上已经收到、还没回的这两种请求（中转端连上时管理端马上就发 session.list）。
 */
export class MgrResponder {
  /** 管理端的每次 session.subscribe（按到达顺序）。 */
  readonly subscribes: Array<{ sid: string; afterSeq: number }> = [];
  readonly lists: ReceivedFrame[] = [];
  sessions: Array<Record<string, unknown>>;
  readonly #A: TestConnection;
  readonly #answered = new Set<string>();
  readonly #waiters = new Set<() => void>();

  constructor(A: TestConnection, sessions: Array<Record<string, unknown>> = []) {
    // 连接自己代回审计订阅（answerAudit 开着）时这里再回一次就重复了：要求用 RAW_AUDIT 连接
    if (A.answeredAudit.length > 0) throw new Error('MgrResponder：这条连接开着 answerAudit，连接时要传 RAW_AUDIT');
    this.#A = A;
    this.sessions = sessions;
    for (const f of A.frames) this.#handle(f);
    A.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let f: ReceivedFrame;
      try {
        f = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8'));
      } catch {
        return;
      }
      this.#handle(f);
    });
  }

  #handle(f: ReceivedFrame): void {
    if (!isMgrRequest()(f) || this.#answered.has(f.id)) return;
    if (f.method === 'session.list') {
      this.#answered.add(f.id);
      this.lists.push(f);
      this.#A.send({ ch: 'rpc', id: f.id, result: { sessions: this.sessions } });
    } else if (f.method === 'session.subscribe') {
      this.#answered.add(f.id);
      this.subscribes.push({ sid: f.params?.sid, afterSeq: f.params?.afterSeq });
      this.#A.send({ ch: 'rpc', id: f.id, result: {} });
    } else {
      return;
    }
    for (const w of [...this.#waiters]) w();
  }

  /** 等第 from 次（从 0 数）及以后有一次对 sid 的订阅（给了 afterSeq 时也要相等），返回它。 */
  waitSubscribe(sid: string, opts: { afterSeq?: number; from?: number; timeoutMs?: number } = {}): Promise<{ sid: string; afterSeq: number }> {
    const from = opts.from ?? 0;
    const timeoutMs = opts.timeoutMs ?? MGR_WAIT_MS;
    const find = () => this.subscribes.slice(from).find((s) => s.sid === sid && (opts.afterSeq === undefined || s.afterSeq === opts.afterSeq));
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const hit = find();
        if (hit === undefined) return false;
        done();
        resolve(hit);
        return true;
      };
      const timer = setTimeout(() => {
        done();
        reject(
          new Error(
            `管理端没有以 mgr 订阅 ${sid}${opts.afterSeq === undefined ? '' : `（afterSeq ${opts.afterSeq}）`}（${timeoutMs} 毫秒内；收到的订阅：${JSON.stringify(this.subscribes)}）`,
          ),
        );
      }, timeoutMs);
      const waiter = (): void => void check();
      const done = (): void => {
        clearTimeout(timer);
        this.#waiters.delete(waiter);
      };
      if (!check()) this.#waiters.add(waiter);
    });
  }
}

/**
 * 原始中转端连接不让测试工具代回审计订阅（TestManager.connectAgent 默认 answerAudit: true），由 MgrResponder 读、回。
 * 和 MgrResponder 一起用的连接都要传它。
 */
export const RAW_AUDIT: ConnectOptions = { answerAudit: false };

/** 用接入凭据连上中转端入口（不代回审计订阅），挂上 MgrResponder。 */
export async function rawAuditAgent(m: TestManager, agentToken: string, sessions: Array<Record<string, unknown>> = []): Promise<{ A: TestConnection; mgr: MgrResponder }> {
  const A = await mustConnectAgent(m, agentToken, RAW_AUDIT);
  return { A, mgr: new MgrResponder(A, sessions) };
}

/** 中转端发一条 cid 为 mgr 的会话事件（审计订阅收到的）。 */
export function mgrEvent(A: TestConnection, sid: string, seq: number, msg: Record<string, unknown>): void {
  A.send({ ch: 'session', cid: RESERVED_CID, sid, seq, msg });
}

/** 一个子账号、一台分给它的 VM、原始中转端连接（挂着 MgrResponder）和这个子账号的使用端连接。 */
export interface SubCtx {
  subId: number;
  vmId: string;
  agentToken: string;
  A: TestConnection;
  mgr: MgrResponder;
  c: TestConnection;
}

/** 建子账号和分给它的 VM，接上原始中转端（等管理端登记上线），子账号连上使用端入口。 */
export async function subOnline(m: TestManager, s: AdminClient, username: string, vmName: string): Promise<SubCtx> {
  const x = await subWithVmAs(m, s, username, PASSWORD, vmName);
  const online = m.waitForLog('agent_online', (e) => e.agentId === x.vmId);
  const { A, mgr } = await rawAuditAgent(m, x.agentToken);
  await online;
  const c = await mustConnectClient(m, await m.loginTicket(username, PASSWORD));
  return { ...x, A, mgr, c };
}

/**
 * 使用端发一个请求，原始中转端收下后按 reply 回（result 或 error），等使用端收到响应。返回中转端看到的请求和使用端的响应。
 */
export async function call(
  c: TestConnection,
  A: TestConnection,
  id: string,
  method: string,
  params: unknown,
  reply: { result: unknown } | { error: { code: string; message: string; data?: unknown } },
): Promise<{ req: ReceivedFrame; res: ReceivedFrame }> {
  sendRpc(c, id, method, params);
  const req = await A.next(isClientRequest(method));
  A.send({ ch: 'rpc', id: req.id, ...reply });
  const res = await c.next(isResponse(id));
  return { req, res };
}

/** 使用端开一个会话（中转端回 sid），等管理端以 mgr 订阅它。 */
export async function openSession(ctx: SubCtx, sid: string, params: Record<string, unknown> = {}, id = `open-${sid}`): Promise<void> {
  const { res } = await call(ctx.c, ctx.A, id, 'session.open', params, { result: { sid, claudeSessionId: UUID_1, attached: false } });
  expect(res.error, `session.open: ${JSON.stringify(res.error)}`).toBeUndefined();
  await ctx.mgr.waitSubscribe(sid);
}

/** 一条用户消息（session.send 的 message）。 */
export function userMessage(text: string): Record<string, unknown> {
  return { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
}

/** 一条 assistant 文本消息。 */
export function assistantText(text: string, id = 'msg_1'): Record<string, unknown> {
  return { type: 'assistant', message: { id, type: 'message', role: 'assistant', content: [{ type: 'text', text }] }, session_id: UUID_1 };
}

/** 一条 result 消息。 */
export function resultMessage(): Record<string, unknown> {
  return { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: UUID_1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } };
}

// ---- 流 ----

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

/** 中转端向使用端发一个流帧（带这条使用端连接的 cid）。 */
export function agentStream(A: TestConnection, cid: string, frame: StreamFrame): void {
  A.sendStream({ ...frame, cid } as StreamFrame & { cid: string });
}

/** 使用端收流帧直到 END 或 ERROR，返回 stdout（DATA）、stderr（DATA_STDERR）拼起来的字节和最后一帧。 */
export async function collectStream(c: TestConnection, streamId: number): Promise<{ out: Buffer; err: Buffer; last: StreamFrame }> {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  for (;;) {
    const f = await c.nextStream((x) => x.streamId === streamId);
    if (f.op === 'data') out.push(Buffer.from(f.data));
    else if (f.op === 'data_stderr') err.push(Buffer.from(f.data));
    else if (f.op === 'end' || f.op === 'error') return { out: Buffer.concat(out), err: Buffer.concat(err), last: f };
  }
}

// ---- 后台 ----

/** GET /admin/api/audit?<query>，断言 200，返回 {records, nextBefore}。 */
export async function queryAudit(s: AdminClient, query: Record<string, string | number>): Promise<{ records: Rec[]; nextBefore: number | null }> {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  const res: AdminHttpResponse = await s.get(`/admin/api/audit${qs === '' ? '' : `?${qs}`}`);
  expect(res.status, `GET audit?${qs}（error=${String(res.body?.error)}）`).toBe(200);
  return res.body as { records: Rec[]; nextBefore: number | null };
}

/** GET /admin/api/audit/session?vmId&sid，断言 200，返回 records。 */
export async function querySession(s: AdminClient, vmId: string, sid: string): Promise<Rec[]> {
  const res = await s.get(`/admin/api/audit/session?vmId=${encodeURIComponent(vmId)}&sid=${encodeURIComponent(sid)}`);
  expect(res.status, `GET audit/session（error=${String(res.body?.error)}）`).toBe(200);
  return res.body.records as Rec[];
}

/** 后台告警页上的外泄告警（kind credential_leak），新的在前。 */
export async function leakAlerts(s: AdminClient): Promise<Rec[]> {
  const res = await s.get('/admin/api/alerts');
  expect(res.status, 'GET alerts').toBe(200);
  return (res.body.alerts as Rec[]).filter((a) => a.kind === 'credential_leak');
}

/** 轮询告警页，直到有 n 条满足 pred 的外泄告警；超时报错。 */
export async function waitLeakAlerts(s: AdminClient, pred: (a: Rec) => boolean, n: number, what: string, timeoutMs = AUDIT_WAIT_MS): Promise<Rec[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = (await leakAlerts(s)).filter(pred);
    if (hits.length >= n) return hits;
    if (Date.now() > deadline) throw new Error(`告警页没有等到：${what}（${timeoutMs} 毫秒内，现有 ${hits.length} 条）`);
    await sleep(POLL_MS);
  }
}

// ---- 假凭据 ----

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** n 个确定的 base64url 字符（seed 不同得到不同的串）。 */
export function fakeChars(n: number, seed: number): string {
  let out = '';
  let x = seed * 2654435761 + 12345;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += B64URL[x % 62]!; // 只用字母数字，避免 - 和 _ 出现在开头结尾引起误会
  }
  return out;
}

/** 假的 Claude 订阅凭据：`sk-ant-oat01-` 开头，总长 total 个字符。 */
export function fakeClaudeToken(seed: number, total = 80, prefix = 'sk-ant-oat01-'): string {
  return prefix + fakeChars(total - prefix.length, seed);
}

/** 假的 deepsea 接入凭据格式：`deepsea_at_` 加 43 个字符。 */
export function fakeDeepSeaToken(seed: number, kind: 'at' | 'rt' | 'tk' | 'as' = 'at'): string {
  return `deepsea_${kind}_${fakeChars(43, seed)}`;
}
