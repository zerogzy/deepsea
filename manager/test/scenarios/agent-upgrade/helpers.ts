// agent-upgrade（管理端的升级调度）场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、协议包和 vm-health、audit-log
// 的测试小工具，不依赖升级调度的实现。
//
// 中转端用原始连接扮演（FakeAgent）：answerHealth、answerAudit 都关掉，由 FakeAgent 直接挂在 ws 上回
//   - agent.health：回 this.health（测试随时改）；
//   - 以 mgr 发的 session.list：回 this.sessions（审计订阅在连上时发的、升级调度在健康检查后发的都走这里）；
//     session.subscribe：回 {}；
//   - agent.upgrade.begin/chunk/commit/abort：按 this.onUpgrade 回，或者收到后断开（模拟传包时掉线）。
// 收到的每个 mgr 请求按到达顺序记进共用的 EventLog（哪台 VM、什么方法、假时钟的时刻），用来断言先后。
// agent.setReclaim、agent.usage 仍由测试工具代回（与本能力无关）。
//
// 升级"成功"＝测试断开原连接、用同一凭据重新连上，报目标版本（管理端在重连时立即取一次健康信息）；"失败"＝退回的旧版本
// 重新连上、报 lastUpgrade 的失败原因，或者推过 180 秒仍回旧版本（failAfterCommit）。
// 时间全用假时钟推（健康检查每 60 秒一次，第一次在连上 60 秒后）。
import { createHash, randomBytes } from 'node:crypto';
import { RESERVED_CID } from '@deepsea/protocol';
import type { AgentHealth, LastUpgrade, SessionInfo } from '@deepsea/protocol';
import { expect } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, FakeClock, ReceivedFrame, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { auditRecords } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import { createVmAs, mustConnectAgent, sleep } from '../helpers.ts';
import { getVm, healthWith, POLL_MS } from '../vm-health/helpers.ts';

export { POLL_MS };
/** 规格「升级的结果和失败后的处理」：commit 之后最多等 180 秒。 */
export const WAIT_MS = 180_000;
/** 决策 9：每块 256 KiB。 */
export const CHUNK_BYTES = 256 * 1024;
/** 每个用例的期限：起管理端、后台登录（scrypt）加若干步，宿主机忙时 5 秒的默认不够。 */
export const CASE_MS = 30_000;
/** 等管理端做完一件异步的事（回应、写库、写审计）的期限。 */
export const STEP_MS = 3_000;
/** "不该发生的事"给它到达的机会：让出事件循环再等一小段真实时间。 */
export const SETTLE_MS = 150;

/** 管理端这份的假包：600 KiB 随机字节（拆成 3 块：256 + 256 + 88 KiB），版本按决策 9 取 SHA-256 前 16 位。 */
export function fakePackage(bytes = 600 * 1024): { version: string; tar: Buffer } {
  const tar = randomBytes(bytes);
  return { version: sha256hex(tar).slice(0, 16), tar };
}

export function sha256hex(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

/** VM 上跑着的旧版本（和假包的版本不同）。 */
export const OLD_VERSION = '0123456789abcdef';

export async function settle(): Promise<void> {
  await sleep(SETTLE_MS);
}

export interface Ctx {
  m: TestManager;
  s: AdminClient;
  clock: FakeClock;
  pkg: { version: string; tar: Buffer } | null;
  log: EventLog;
}

/** 起测试管理端：假时钟、假包（pkg 为 null 表示"算不出版本"，升级功能关闭）。 */
export async function setup(pkg: { version: string; tar: Buffer } | null = fakePackage()): Promise<Ctx> {
  const clock = createFakeClock();
  const m = await startTestManager({ clock, upgradePackage: async () => pkg });
  const s = await m.adminSession();
  return { m, s, clock, pkg, log: new EventLog() };
}

/** 一条记下的 mgr 请求。at 是假时钟的毫秒。 */
export interface LoggedEvent {
  vmId: string;
  method: string;
  params: any;
  at: number;
}

export class EventLog {
  readonly events: LoggedEvent[] = [];
  upgrades(vmId?: string): LoggedEvent[] {
    return this.events.filter((e) => e.method.startsWith('agent.upgrade.') && (vmId === undefined || e.vmId === vmId));
  }
}

export function session(sid: string, state: SessionInfo['state']): SessionInfo {
  return {
    sid,
    state,
    lastSeq: 3,
    claudeSessionId: '00000000-0000-4000-8000-0000000000a1',
    pending: 0,
    cwd: '/home/deepsea',
    model: null,
    effort: null,
    permissionMode: 'auto',
    backgroundTasks: 0,
  };
}

export type UpgradeBehavior = 'answer' | 'drop_on_begin' | 'drop_on_chunk';

/** 原始连接扮演的中转端。见文件头。 */
export class FakeAgent {
  conn!: TestConnection;
  health: AgentHealth;
  sessions: SessionInfo[] = [];
  /** 每次收到 begin 时定这一次怎么做（给函数时在 begin 时调一次）。 */
  onUpgrade: UpgradeBehavior | (() => UpgradeBehavior) = 'answer';
  #mode: UpgradeBehavior = 'answer';
  /** 给了时，收到这个 agent.upgrade.* 方法就回这个 RPC 错误（照常记进 EventLog）。 */
  upgradeError: { method: string; code: string; data?: unknown } | null = null;
  /** 本次 begin 以来收到的包字节（按 chunk 顺序拼）。 */
  received: Buffer[] = [];
  readonly #ctx: Ctx;
  readonly vmId: string;
  readonly #token: string;

  constructor(ctx: Ctx, vmId: string, token: string, version: string | null) {
    this.#ctx = ctx;
    this.vmId = vmId;
    this.#token = token;
    this.health = healthWith({ agentVersion: version });
  }

  /** 报的版本和 lastUpgrade。 */
  report(version: string | null, lastUpgrade: LastUpgrade | null = null): void {
    this.health = { ...this.health, agentVersion: version, lastUpgrade };
  }

  onlineCount(): number {
    return this.#ctx.m.logs().filter((e) => e.event === 'agent_online' && e.agentId === this.vmId).length;
  }

  offlineCount(): number {
    return this.#ctx.m.logs().filter((e) => e.event === 'agent_offline' && e.agentId === this.vmId).length;
  }

  /** 连上（或重新连上），等管理端登记上线。 */
  async connect(): Promise<void> {
    const before = this.onlineCount();
    const conn = await mustConnectAgent(this.#ctx.m, this.#token, { answerHealth: false, answerAudit: false });
    this.conn = conn;
    conn.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let f: ReceivedFrame;
      try {
        f = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8'));
      } catch {
        return;
      }
      this.#handle(conn, f);
    });
    await waitUntil(() => this.onlineCount() > before, `${this.vmId} online`);
  }

  /** 断开（不走关闭握手），等管理端登记离线。 */
  async drop(): Promise<void> {
    const before = this.offlineCount();
    this.conn.terminate();
    await waitUntil(() => this.offlineCount() > before, `${this.vmId} offline`);
  }

  /** 模拟升级脚本重启了服务：断开，再用同一凭据连上。 */
  async reconnect(): Promise<void> {
    await this.drop();
    await this.connect();
  }

  #handle(conn: TestConnection, f: ReceivedFrame): void {
    if (typeof f !== 'object' || f === null || Buffer.isBuffer(f)) return;
    const o = f as Record<string, any>;
    if (o.ch !== 'rpc' || typeof o.method !== 'string' || o.cid !== RESERVED_CID) return;
    const method = o.method as string;
    const reply = (result: unknown): void => conn.send({ ch: 'rpc', id: o.id, result });
    const log = (): void => {
      this.#ctx.log.events.push({ vmId: this.vmId, method, params: o.params, at: this.#ctx.clock.now() });
    };
    const err = this.upgradeError;
    if (err !== null && err.method === method) {
      log();
      conn.send({ ch: 'rpc', id: o.id, error: { code: err.code, message: 'test error', ...(err.data === undefined ? {} : { data: err.data }) } });
      return;
    }
    switch (method) {
      case 'agent.health':
        log();
        reply(this.health);
        return;
      case 'session.list':
        log();
        reply({ sessions: this.sessions });
        return;
      case 'session.subscribe':
        reply({});
        return;
      case 'agent.upgrade.begin':
        log();
        this.received = [];
        this.#mode = typeof this.onUpgrade === 'function' ? this.onUpgrade() : this.onUpgrade;
        if (this.#mode === 'drop_on_begin') {
          conn.terminate();
          return;
        }
        reply({});
        return;
      case 'agent.upgrade.chunk': {
        log();
        if (this.#mode === 'drop_on_chunk') {
          conn.terminate();
          return;
        }
        const data = Buffer.from(String(o.params?.data ?? ''), 'base64');
        this.received.push(data);
        reply({ received: this.received.reduce((n, b) => n + b.length, 0) });
        return;
      }
      case 'agent.upgrade.commit':
      case 'agent.upgrade.abort':
        log();
        reply({});
        return;
      default:
        return;
    }
  }
}

/** 建一台 VM、用原始连接接上中转端，报 version。 */
export async function addAgent(ctx: Ctx, name: string, version: string | null = OLD_VERSION): Promise<FakeAgent> {
  const { vmId, agentToken } = await createVmAs(ctx.m, ctx.s, name);
  const a = new FakeAgent(ctx, vmId, agentToken, version);
  await a.connect();
  return a;
}

export async function waitUntil(cond: () => boolean, what: string, timeoutMs = STEP_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await sleep(10);
  }
}

/** 等这台 VM 收到第 n 个（从 1 数）某个 agent.upgrade.* 请求，返回它。 */
export async function waitUpgrade(ctx: Ctx, vmId: string, method: string, n = 1, timeoutMs = STEP_MS): Promise<LoggedEvent> {
  await waitUntil(() => ctx.log.upgrades(vmId).filter((e) => e.method === method).length >= n, `${vmId}: ${method} #${n}`, timeoutMs);
  return ctx.log.upgrades(vmId).filter((e) => e.method === method)[n - 1]!;
}

/** 等任意一台收到第一个 begin，返回那台的 vmId。 */
export async function waitAnyBegin(ctx: Ctx, from = 0): Promise<string> {
  await waitUntil(() => ctx.log.events.slice(from).some((e) => e.method === 'agent.upgrade.begin'), 'some agent.upgrade.begin');
  return ctx.log.events.slice(from).find((e) => e.method === 'agent.upgrade.begin')!.vmId;
}

/** 这台 VM 收到 agent.health 的次数。 */
export function healthCount(ctx: Ctx, vmId: string): number {
  return ctx.log.events.filter((e) => e.vmId === vmId && e.method === 'agent.health').length;
}

/**
 * 时钟前进 60 秒（到下一次健康检查），等每台都收到这一次的 agent.health、管理端存下（healthAt 是这一刻）。
 */
export async function nextPoll(ctx: Ctx, agents: FakeAgent[], ms = POLL_MS): Promise<void> {
  const before = agents.map((a) => healthCount(ctx, a.vmId));
  await ctx.clock.advanceAsync(ms);
  await waitUntil(() => agents.every((a, i) => healthCount(ctx, a.vmId) > before[i]!), 'health poll');
  const at = new Date(ctx.clock.now()).toISOString();
  for (const a of agents) await waitVmCond(ctx.s, a.vmId, (vm) => vm.healthAt === at, `health of ${a.vmId} stored at ${at}`);
}

/** 轮询 GET vms/:id 直到 cond 成立。 */
export async function waitVmCond(s: AdminClient, vmId: string, cond: (vm: any) => boolean, what: string, timeoutMs = STEP_MS): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const vm = await getVm(s, vmId);
    if (cond(vm)) return vm;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms: ${JSON.stringify(vm)}`);
    await sleep(20);
  }
}

/** 等这台的升级走完传包（收到 commit）。 */
export async function waitCommit(ctx: Ctx, vmId: string, n = 1): Promise<LoggedEvent> {
  return waitUpgrade(ctx, vmId, 'agent.upgrade.commit', n);
}

/** 管理审计里这台 VM 的 vm.upgrade 记录（按写入顺序）。 */
export async function upgradeAudits(m: TestManager, vmId: string): Promise<Rec[]> {
  return (await auditRecords(m)).filter((r) => r.cat === 'admin' && r.action === 'vm.upgrade' && (r.target?.id === vmId || r.vm?.id === vmId));
}

/** 等这台 VM 的 vm.upgrade 记录达到 n 条（审计异步写）。 */
export async function waitUpgradeAudits(m: TestManager, vmId: string, n: number): Promise<Rec[]> {
  const deadline = Date.now() + STEP_MS;
  for (;;) {
    const recs = await upgradeAudits(m, vmId);
    if (recs.length >= n) return recs;
    if (Date.now() > deadline) throw new Error(`vm.upgrade audits of ${vmId} did not reach ${n}: ${JSON.stringify(recs)}`);
    await sleep(20);
  }
}

export const results = (recs: Rec[]): Rec[] => recs.filter((r) => r.detail?.phase === 'result');
export const starts = (recs: Rec[]): Rec[] => recs.filter((r) => r.detail?.phase === 'start');

export async function alertsOf(s: AdminClient, kind: string, vmId: string): Promise<any[]> {
  const res = await s.get('/admin/api/alerts');
  expect(res.status).toBe(200);
  return (res.body.alerts as any[]).filter((a) => a.kind === kind && a.vmId === vmId);
}

export async function setAuto(s: AdminClient, on: boolean): Promise<void> {
  const res = await s.put('/admin/api/settings', { 'upgrade.auto': on });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

export async function upgradeNow(s: AdminClient, vmId: string): Promise<{ status: number; body: any }> {
  const res = await s.post(`/admin/api/vms/${vmId}/upgrade`, {});
  return { status: res.status, body: res.body };
}

/** 升级脚本等新版本连上的 120 秒，加上退回、重启的几秒：commit 之后这么久，退回的旧版本重新连上。 */
export const ROLLBACK_MS = 125_000;

/**
 * 把一次在等新版本的升级推到失败。commit 之后中转端断开（升级脚本重启了服务），然后：
 * - reason 不为 null：推 ROLLBACK_MS（脚本等满 120 秒、退回、再重启），以旧版本重新连上，报 lastUpgrade（目标版本、ok false、
 *   reason）。管理端在重连时立即取健康信息、判失败；返回时时钟在 commit 之后 ROLLBACK_MS，下一次健康检查在它之后 60 秒。
 * - reason 为 null（没有 lastUpgrade）：30 秒后以旧版本重新连上，之后的健康检查在 commit 后 90、150 秒，期限在 180 秒；
 *   推到 commit 之后 181 秒（期限过了、下一次健康检查 210 秒还没到）返回。
 */
export async function failAfterCommit(ctx: Ctx, a: FakeAgent, commitAt: number, reason: string | null): Promise<void> {
  expect(ctx.clock.now()).toBe(commitAt);
  await a.drop();
  if (reason !== null) {
    await ctx.clock.advanceAsync(ROLLBACK_MS);
    a.report(OLD_VERSION, { version: ctx.pkg!.version, ok: false, reason, at: new Date(ctx.clock.now()).toISOString() });
    await a.connect();
    return;
  }
  await ctx.clock.advanceAsync(30_000);
  a.report(OLD_VERSION, null);
  await a.connect();
  await nextPoll(ctx, [a]); // commit + 90 s
  await nextPoll(ctx, [a]); // commit + 150 s
  await ctx.clock.advanceAsync(commitAt + WAIT_MS + 1_000 - ctx.clock.now()); // commit + 181 s
}

/**
 * 第 n 次升级（从 1 数）：等它传完包（commit），按 failAfterCommit 推到失败，等后台显示这次失败（phase done、ok false、
 * 连续失败 n 次）。返回 commit 的时刻。
 */
export async function failNth(ctx: Ctx, a: FakeAgent, n: number, reason: string | null = 'no_connect'): Promise<number> {
  const c = await waitCommit(ctx, a.vmId, n);
  await failAfterCommit(ctx, a, c.at, reason);
  await waitVmCond(ctx.s, a.vmId, (vm) => vm.upgrade?.phase === 'done' && vm.upgrade?.ok === false && vm.upgrade?.failures === n, `failure #${n} of ${a.vmId}`);
  return c.at;
}

/**
 * 自动升级对同一目标版本连续失败 3 次（no_connect）：第一次健康检查发起，每次失败后的下一次健康检查（重连后 60 秒）再发起。
 * 返回第 3 次 commit 的时刻；返回时时钟在它之后 ROLLBACK_MS，下一次健康检查在 60 秒后。
 */
export async function failThreeTimes(ctx: Ctx, a: FakeAgent): Promise<number> {
  await nextPoll(ctx, [a]);
  let at = await failNth(ctx, a, 1);
  for (const n of [2, 3]) {
    await nextPoll(ctx, [a]);
    at = await failNth(ctx, a, n);
  }
  return at;
}
