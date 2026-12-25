// 管理端的中转端升级调度（p3b-vm-access design.md 决策 9；规格 agent-upgrade）。
//
// - 每次拿到一台 VM 的健康信息（HealthPoller 存下之后）判断要不要升级，条件全满足才排进队列：
//   upgrade.auto 为真；agentVersion 不是 null 而且和管理端这份的不同；这台没在升级；对这个目标版本连续失败不到 3 次；
//   以 mgr 调 session.list，没有 running 的会话。轮到自动任务开始时再判断一次 upgrade.auto 和 session.list，不满足就丢掉。
// - 队列一次只升级一台：begin → 逐块 chunk（UPGRADE_CHUNK_BYTES）→ commit；之后最多等 UPGRADE_WAIT_MS：
//   这台的健康信息报目标版本算成功；报了这一次的失败结果（lastUpgrade 是目标版本、ok 为 false，和开始时记下的不同）就按它的
//   原因立即结束；到期仍不是，失败，原因取这一次的 lastUpgrade.reason，没有就是 timeout。等的期间这台重新连上时，
//   HealthPoller 看到 vms.upgrade 在 waiting，立即取一次健康信息（不等 60 秒）。
//   传包时中转端断开：失败，原因 agent_offline。begin 回 busy（上一次升级还没收尾）：这次没开始，记 ok 为 null、原因 busy，
//   连续失败次数不变，之后的健康检查再试。
// - 结果写 vms.upgrade（UpgradeRecord），开始和结果各记一条管理审计 vm.upgrade（自动的 actor 为 null，即 system）。
// - 对同一目标版本连续第 3 次失败：告警 upgrade_failed（每个目标版本一次），不再自动重试，直到目标版本变了或手动升级。
// - 立即升级：不看会话，排到队首；409 agent_offline / up_to_date / upgrade_in_progress / unsupported，升级功能关闭时
//   upgrade_unavailable（503）。
import { createHash } from 'node:crypto';
import { MANAGER_METHOD_TIMEOUT_MS, parseUpgradeFailedData } from '@deepsea/protocol';
import type { AgentHealth, LastUpgrade } from '@deepsea/protocol';
import type { AgentUpgradePackage } from '../app.ts';
import type { AuditSink } from '../audit/index.ts';
import type { Clock, TimerHandle } from '../clock.ts';
import type { Gateway } from '../gateway.ts';
import type { Logger } from '../log.ts';
import type { MgrParamsOf } from '../router.ts';
import type { Store } from '../store/index.ts';

export const UPGRADE_CHUNK_BYTES = 256 * 1024;
/** commit 之后等新版本报上来的期限。 */
export const UPGRADE_WAIT_MS = 180_000;
/** 对同一目标版本连续失败这么多次后告警、停止自动重试。 */
export const UPGRADE_MAX_FAILURES = 3;

/** queued：排着；sending：在传包；waiting：commit 之后等新版本；done：有了结果。 */
export type UpgradePhase = 'queued' | 'sending' | 'waiting' | 'done';

/** vms.upgrade 里存的最近一次升级（时间是毫秒）。failures 是对 target 连续失败的次数。phase 为 done、ok 为 null 是没开始（busy）。 */
export interface UpgradeRecord {
  target: string;
  phase: UpgradePhase;
  startedAt: number;
  finishedAt: number | null;
  ok: boolean | null;
  reason: string | null;
  failures: number;
}

export type UpgradeNowError = 'not_found' | 'agent_offline' | 'up_to_date' | 'upgrade_in_progress' | 'unsupported' | 'upgrade_unavailable';
export type UpgradeNowResult = { ok: true } | { ok: false; error: UpgradeNowError };

export interface UpgraderDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  audit: AuditSink;
  /** 管理端这份代码的中转端包；null 表示升级功能关闭。 */
  pkg: AgentUpgradePackage | null;
  /** 设置 upgrade.auto。 */
  auto: () => boolean;
  /** 中转端此刻是否连着。 */
  isOnline: (vmId: string) => boolean;
}

interface Job {
  vmId: string;
  /** null 是自动的（system）。 */
  actor: { id: number; username: string } | null;
}

interface Active extends Job {
  target: string;
  startedAt: number;
  failuresBefore: number;
  phase: 'sending' | 'waiting';
  /** commit 完成的时间：之后到的健康信息才用来判断结果。 */
  waitingSince: number;
  /** 开始时这台记下的 lastUpgrade：中转端报的和它一样就是以前的结果，不是这一次的。 */
  lastBefore: LastUpgrade | null;
  timer: TimerHandle | undefined;
  done: boolean;
}

/** last 是不是这一次升级（目标版本 a.target、开始时记下的是 a.lastBefore）的失败结果。 */
function freshFailure(a: Pick<Active, 'target' | 'lastBefore'>, last: LastUpgrade | null | undefined): last is LastUpgrade & { reason: string } {
  if (last == null || last.version !== a.target || last.ok || typeof last.reason !== 'string') return false;
  const b = a.lastBefore;
  return b === null || b.version !== last.version || b.ok !== last.ok || b.reason !== last.reason || b.at !== last.at;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** vms.upgrade 里存的 JSON → UpgradeRecord；读不懂为 null。 */
export function upgradeRecordOf(v: unknown): UpgradeRecord | null {
  if (!isRecord(v) || typeof v.target !== 'string' || typeof v.failures !== 'number') return null;
  return v as unknown as UpgradeRecord;
}

export class Upgrader {
  readonly #d: UpgraderDeps;
  #request: Gateway['requestAgent'] | undefined;
  readonly #queue: Job[] = [];
  #active: Active | undefined;
  /** 正在查 session.list 的 VM：同一台不并发查。 */
  readonly #checking = new Set<string>();
  /** 轮到了、正在重新查条件的自动任务的 VM（这期间不开始别的任务）。 */
  #starting: string | undefined;
  #closed = false;

  constructor(deps: UpgraderDeps) {
    this.#d = deps;
    this.#recover();
  }

  /**
   * 启动时收尾上次没走完的升级（管理端在传包或等新版本时退出，审查意见 F10）：记下的版本已是目标版本算成功，
   * 否则失败、原因 interrupted；连续失败次数不加，不告警。结果记一条审计（操作者 system）。
   */
  #recover(): void {
    const { store, clock, logger } = this.#d;
    for (const vm of store.vms.list()) {
      if (vm.state === 'destroyed') continue;
      const rec = upgradeRecordOf(vm.upgrade);
      if (rec === null || rec.phase === 'done') continue;
      const ok = vm.agentVersion === rec.target;
      const reason = ok ? null : 'interrupted';
      store.vms.update(vm.id, { upgrade: { ...rec, phase: 'done', finishedAt: clock.now(), ok, reason, failures: ok ? 0 : rec.failures } satisfies UpgradeRecord });
      this.#d.audit.admin({
        actor: null,
        action: 'vm.upgrade',
        target: { type: 'vm', id: vm.id, name: vm.name },
        vmId: vm.id,
        detail: { target: rec.target, phase: 'result', reason },
        outcome: ok ? 'ok' : 'interrupted',
      });
      logger.info('upgrade_finished', { vmId: vm.id, target: rec.target, ok, reason, failures: ok ? 0 : rec.failures });
    }
  }

  /** 管理端这份的版本；升级功能关闭时为 null。 */
  get version(): string | null {
    return this.#d.pkg?.version ?? null;
  }

  /** 接上网关（app 在网关起来后调）。 */
  attach(request: Gateway['requestAgent']): void {
    this.#request = request;
  }

  /** HealthPoller 存下一次健康信息之后调。 */
  onHealth(vmId: string, health: AgentHealth): void {
    if (this.#closed) return;
    const a = this.#active;
    if (a !== undefined && a.vmId === vmId) {
      if (a.phase !== 'waiting') return;
      if (health.agentVersion === a.target) this.#finish(a, true, null);
      // 升级脚本已经写下这一次失败（装包失败、退回）：按它的原因立即结束，不等满期限（审查意见 F1）
      else if (freshFailure(a, health.lastUpgrade)) this.#finish(a, false, health.lastUpgrade.reason);
      return;
    }
    const pkg = this.#d.pkg;
    if (pkg === null || !this.#d.auto()) return;
    if (health.agentVersion === null || health.agentVersion === pkg.version) return;
    if (this.#queued(vmId) || this.#checking.has(vmId)) return;
    if (this.#failuresFor(vmId, pkg.version) >= UPGRADE_MAX_FAILURES) return;
    this.#checking.add(vmId);
    void this.#idle(vmId)
      .then((idle) => {
        if (!idle || this.#closed || this.#queued(vmId) || this.#active?.vmId === vmId) return;
        this.#queue.push({ vmId, actor: null });
        this.#d.logger.info('upgrade_queued', { vmId, auto: true });
        this.#pump();
      })
      .finally(() => this.#checking.delete(vmId));
  }

  /**
   * 中转端断开：排着的自动升级撤掉。传包时断开不用在这里处理：路由对在途的请求回 agent_offline，#run 据此记失败；
   * commit 之后断开是升级脚本在重启服务，照常等。
   */
  disconnected(vmId: string): void {
    for (let i = this.#queue.length - 1; i >= 0; i--) {
      const j = this.#queue[i]!;
      if (j.vmId === vmId && j.actor === null) this.#queue.splice(i, 1);
    }
  }

  /** 立即升级（后台）：不看会话，排到队首。actor 是点按钮的管理员。 */
  upgradeNow(vmId: string, actor: { id: number; username: string }): UpgradeNowResult {
    const pkg = this.#d.pkg;
    if (pkg === null) return { ok: false, error: 'upgrade_unavailable' };
    const vm = this.#d.store.vms.get(vmId);
    if (vm === undefined || vm.state === 'destroyed') return { ok: false, error: 'not_found' };
    if (!this.#d.isOnline(vmId)) return { ok: false, error: 'agent_offline' };
    if (this.#active?.vmId === vmId || this.#queue.some((j) => j.vmId === vmId && j.actor !== null)) return { ok: false, error: 'upgrade_in_progress' };
    if (vm.agentVersion === null) return { ok: false, error: 'unsupported' };
    if (vm.agentVersion === pkg.version) return { ok: false, error: 'up_to_date' };
    // 排着的自动升级换成这次手动的
    for (let i = this.#queue.length - 1; i >= 0; i--) if (this.#queue[i]!.vmId === vmId) this.#queue.splice(i, 1);
    this.#queue.unshift({ vmId, actor });
    this.#d.logger.info('upgrade_queued', { vmId, auto: false });
    this.#pump();
    return { ok: true };
  }

  close(): void {
    this.#closed = true;
    this.#queue.length = 0;
    const a = this.#active;
    if (a?.timer !== undefined) this.#d.clock.clearTimeout(a.timer);
  }

  #queued(vmId: string): boolean {
    return this.#starting === vmId || this.#queue.some((j) => j.vmId === vmId);
  }

  /** 对 target 连续失败的次数（vms.upgrade 里记的是别的目标版本时为 0）。 */
  #failuresFor(vmId: string, target: string): number {
    const rec = upgradeRecordOf(this.#d.store.vms.get(vmId)?.upgrade);
    return rec !== null && rec.target === target ? rec.failures : 0;
  }

  /** 以 mgr 调 session.list：没有 running 的会话为真；调不通为假（下次健康检查再看）。 */
  async #idle(vmId: string): Promise<boolean> {
    const request = this.#request;
    if (request === undefined) return false;
    try {
      const r = await request(vmId, 'session.list', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.health'] });
      if (!r.ok) return false;
      return !r.result.sessions.some((s) => s.state === 'running');
    } catch {
      return false;
    }
  }

  #pump(): void {
    if (this.#closed || this.#active !== undefined || this.#starting !== undefined) return;
    const job = this.#queue.shift();
    if (job === undefined) return;
    void this.#run(job).catch((err: unknown) => {
      this.#d.logger.error('upgrade_internal_error', { vmId: job.vmId, errorName: err instanceof Error ? err.name : typeof err });
      const a = this.#active;
      if (a !== undefined && !a.done) this.#finish(a, false, 'internal');
    });
  }

  #write(a: Active, patch: Partial<UpgradeRecord>): void {
    const rec: UpgradeRecord = {
      target: a.target,
      phase: a.phase,
      startedAt: a.startedAt,
      finishedAt: null,
      ok: null,
      reason: null,
      failures: a.failuresBefore,
      ...patch,
    };
    this.#d.store.vms.update(a.vmId, { upgrade: rec });
  }

  #audit(a: Active, phase: 'start' | 'result', outcome: string, reason: string | null): void {
    this.#d.audit.admin({
      actor: a.actor,
      action: 'vm.upgrade',
      target: { type: 'vm', id: a.vmId, name: this.#d.store.vms.get(a.vmId)?.name ?? null },
      vmId: a.vmId,
      detail: { target: a.target, phase, reason },
      outcome,
    });
  }

  async #run(job: Job): Promise<void> {
    const { store, clock, logger } = this.#d;
    const pkg = this.#d.pkg!;
    const request = this.#request;
    const vm = store.vms.get(job.vmId);
    if (vm === undefined || vm.state === 'destroyed') {
      this.#pump();
      return;
    }
    if (job.actor === null) {
      // 自动的：排队到轮到它之间条件可能变了（管理员关了自动升级、开始了一轮对话），重新判断，不满足就丢掉（审查意见 F4）。
      // 之后的健康检查满足条件时会重新排
      let go = this.#d.auto();
      if (go) {
        this.#starting = job.vmId;
        try {
          go = await this.#idle(job.vmId);
        } finally {
          this.#starting = undefined;
        }
      }
      if (this.#closed) return;
      if (!go) {
        logger.info('upgrade_dropped', { vmId: job.vmId });
        this.#pump();
        return;
      }
    }
    const a: Active = {
      ...job,
      target: pkg.version,
      startedAt: clock.now(),
      failuresBefore: this.#failuresFor(job.vmId, pkg.version),
      phase: 'sending',
      waitingSince: 0,
      lastBefore: (store.vms.get(job.vmId)?.health as AgentHealth | null | undefined)?.lastUpgrade ?? null,
      timer: undefined,
      done: false,
    };
    this.#active = a;
    this.#write(a, {});
    this.#audit(a, 'start', 'started', null);
    logger.info('upgrade_started', { vmId: a.vmId, target: a.target, auto: a.actor === null });
    if (request === undefined || !this.#d.isOnline(a.vmId)) {
      this.#finish(a, false, 'agent_offline');
      return;
    }

    const call = async <M extends 'agent.upgrade.begin' | 'agent.upgrade.chunk' | 'agent.upgrade.commit'>(
      method: M,
      params: MgrParamsOf<M>,
    ): Promise<string | null> => {
      const r = await request(a.vmId, method, params, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS[method] });
      if (r.ok) return null;
      if (r.error !== 'rpc') return r.error;
      // 原因进数据库、审计和告警：UPGRADE_FAILED 只认规定的原因（其余记 unknown），别的错误码记错误码本身（审查意见 F13）
      return r.rpc.code === 'UPGRADE_FAILED' ? parseUpgradeFailedData(r.rpc.data).reason : r.rpc.code;
    };

    const tar = pkg.tar;
    const sha256 = createHash('sha256').update(tar).digest('hex');
    let failed = await call('agent.upgrade.begin', { version: a.target, size: tar.length, sha256 });
    if (a.done) return;
    if (failed === 'busy') {
      // 中转端上一次升级还没收尾（装包失败后的 10 分钟里也是这样）：这次没开始，不算失败，留给之后的健康检查再试（审查意见 F3）。
      // 只认 begin 回的 busy：别的步骤回 busy 不合协议，照常算失败
      this.#finish(a, null, 'busy');
      return;
    }
    for (let offset = 0; failed === null && offset < tar.length; offset += UPGRADE_CHUNK_BYTES) {
      if (a.done) return;
      const data = tar.subarray(offset, Math.min(offset + UPGRADE_CHUNK_BYTES, tar.length)).toString('base64');
      failed = await call('agent.upgrade.chunk', { offset, data });
    }
    if (a.done) return;
    if (failed === null) failed = await call('agent.upgrade.commit', {});
    if (a.done) return;
    if (failed !== null) {
      // 传包、commit 失败：告诉中转端丢掉收到一半的包（不等结果）
      if (failed !== 'agent_offline') void request(a.vmId, 'agent.upgrade.abort', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.upgrade.abort'] }).catch(() => {});
      this.#finish(a, false, failed);
      return;
    }
    a.phase = 'waiting';
    a.waitingSince = clock.now();
    this.#write(a, {});
    a.timer = clock.setTimeout(() => {
      a.timer = undefined;
      if (a.done) return;
      const now = store.vms.get(a.vmId);
      if (now?.agentVersion === a.target && (now.healthAt ?? 0) >= a.waitingSince) {
        this.#finish(a, true, null);
        return;
      }
      // 原因取 commit 之后报上来的 lastUpgrade（是这一次的失败结果），没有就是 timeout
      let reason = 'timeout';
      const h = now?.health as AgentHealth | null | undefined;
      const last = h?.lastUpgrade;
      if ((now?.healthAt ?? 0) >= a.waitingSince && freshFailure(a, last)) reason = last.reason;
      this.#finish(a, false, reason);
    }, UPGRADE_WAIT_MS);
  }

  /** ok 为 null：这次没开始（begin 回 busy），连续失败次数不变、不告警，审计结果记 skipped。 */
  #finish(a: Active, ok: boolean | null, reason: string | null): void {
    if (a.done) return;
    a.done = true;
    const { store, clock, logger } = this.#d;
    if (a.timer !== undefined) clock.clearTimeout(a.timer);
    a.timer = undefined;
    const failures = ok === true ? 0 : ok === false ? a.failuresBefore + 1 : a.failuresBefore;
    const vm = store.vms.get(a.vmId);
    if (vm !== undefined && vm.state !== 'destroyed') {
      store.vms.update(a.vmId, {
        upgrade: { target: a.target, phase: 'done', startedAt: a.startedAt, finishedAt: clock.now(), ok, reason, failures } satisfies UpgradeRecord,
      });
      // 连续第 3 次失败告警一次（之后不再自动重试；手动再失败不重复告警）
      if (ok === false && failures === UPGRADE_MAX_FAILURES) {
        store.alerts.insert({ at: clock.now(), kind: 'upgrade_failed', vmId: a.vmId, subAccountId: vm.assignedTo, source: null, detail: { target: a.target, reason } });
        logger.info('alert_raised', { kind: 'upgrade_failed', vmId: a.vmId });
      }
    }
    this.#audit(a, 'result', ok === true ? 'ok' : ok === null ? 'skipped' : (reason ?? 'failed'), reason);
    logger.info('upgrade_finished', { vmId: a.vmId, target: a.target, ok, reason, failures });
    if (this.#active === a) this.#active = undefined;
    this.#pump();
  }
}
