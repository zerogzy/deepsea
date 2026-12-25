// 管理端取中转端的健康信息（p2-manager design.md 决策 13；规格 vm-health、claude-sign-in「重复账号的警告」）。
//
// - 中转端连上后，用时钟每 HEALTH_POLL_INTERVAL_MS 取一次 agent.health，第一次在连上 60 秒后。计时器在到点时就排下一次
//   （不等这次的回应），所以在线 3 分钟正好取 3 次；上一次还没回来时这一次跳过。断开时停掉。
// - 连上时这台的升级在等新版本（vms.upgrade 的 phase 为 waiting，p3b-vm-access 决策 9）：另外立即取一次。
// - 授权成功后立即取一次（pollNow，SignInOps 的 onSignedIn）。正在取的那次可能是授权前发出的，所以 pollNow 等它结束后再取一次。
// - 失败（中转端回错误、不在线、超时、结果不合格式）只记日志 health_poll_failed，不改数据库。
// - 取到后在一个事务里：存进 vms.health、health_at，更新三个标记：
//   - loginInvalid：ready 或 assigned 的 VM，auth.loggedIn 为 false 时标上，由不标到标时告警一次；之后又是 true 时去掉。
//     auth 为 null（命令失败）时不动。重新授权成功时由 VmLifecycle.signedIn 去掉。
//   - connectors：列表不为空时存下列表（vms.connectors），和上次存的不同时告警一次；列表为空时清掉；为 null（检测失败）时不动。
//   - duplicateAccount：账号的键是 orgId + '\n' + email 转小写。在未销毁、健康信息里有这两项的 VM 里重算，
//     同一个键有两台以上的标上，其余去掉；这次由不标变成标的 VM 所在的每一组，告警页记一条（detail 里是这一组的 VM ID）。
//     键存在 vms.account_key：auth 为 null（命令失败）时沿用上次存下的，不因此去掉标记、恢复后再告警；auth 有但缺 orgId
//     或 email 时清空。VM 销毁成功后由 VmLifecycle 的 onDestroyed 调 recomputeDuplicates 重算一次（第 1 轮审查 B11）。
// - 已销毁的 VM 不再更新；正在销毁的只存健康信息，不告警。
// - 日志只有 vmId 和结果类别，不记 email、组织名、额度。
import { MANAGER_METHOD_TIMEOUT_MS } from '@deepsea/protocol';
import type { AgentHealth } from '@deepsea/protocol';
import type { Clock, TimerHandle } from '../clock.ts';
import type { Gateway } from '../gateway.ts';
import type { Logger } from '../log.ts';
import type { AlertKind, Store, VmRow } from '../store/index.ts';
import { upgradeRecordOf } from '../upgrade/upgrader.ts';

export const HEALTH_POLL_INTERVAL_MS = 60_000;

export interface HealthPollerDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  /** 存下一次健康信息之后调（升级调度，p3b-vm-access 决策 9）。 */
  onHealth?: (vmId: string, health: AgentHealth) => void;
}

/** 健康信息里的账号键（orgId + '\n' + email 转小写）；缺一项时为 null。stored 是数据库里原样存的 JSON。 */
export function accountKey(stored: unknown): string | null {
  if (typeof stored !== 'object' || stored === null) return null;
  const auth = (stored as { auth?: unknown }).auth;
  if (typeof auth !== 'object' || auth === null) return null;
  const { orgId, email } = auth as { orgId?: unknown; email?: unknown };
  if (typeof orgId !== 'string' || typeof email !== 'string' || orgId === '' || email === '') return null;
  return `${orgId}\n${email}`.toLowerCase();
}

function sameList(a: string[] | null, b: string[]): boolean {
  return a !== null && a.length === b.length && a.every((x, i) => x === b[i]);
}

export class HealthPoller {
  readonly #d: HealthPollerDeps;
  #request: Gateway['requestAgent'] | undefined;
  readonly #timers = new Map<string, TimerHandle>();
  readonly #inflight = new Map<string, Promise<void>>();
  #closed = false;

  constructor(deps: HealthPollerDeps) {
    this.#d = deps;
  }

  /** 接上网关（app 在网关起来后调）。 */
  attach(request: Gateway['requestAgent']): void {
    this.#request = request;
  }

  /** 中转端连上：60 秒后取第一次。这台的升级在等新版本（vms.upgrade 的 phase 为 waiting）时另外立即取一次。 */
  connected(vmId: string): void {
    if (this.#closed) return;
    this.#clear(vmId);
    this.#arm(vmId);
    // 升级脚本重启了中转端：立即取，升级调度才能在期限内看到新版本或脚本写下的失败结果（审查意见 F1）
    if (upgradeRecordOf(this.#d.store.vms.get(vmId)?.upgrade)?.phase === 'waiting') void this.pollNow(vmId);
  }

  /** 中转端断开：停掉计时器。 */
  disconnected(vmId: string): void {
    this.#clear(vmId);
  }

  /** 立即取一次（授权成功后）；正在取的那次结束后再取。 */
  pollNow(vmId: string): Promise<void> {
    const prev = this.#inflight.get(vmId);
    return prev === undefined ? this.#poll(vmId) : prev.then(() => this.#poll(vmId));
  }

  close(): void {
    this.#closed = true;
    for (const vmId of [...this.#timers.keys()]) this.#clear(vmId);
  }

  #arm(vmId: string): void {
    const { clock } = this.#d;
    this.#timers.set(
      vmId,
      clock.setTimeout(() => {
        this.#timers.delete(vmId);
        if (this.#closed) return;
        this.#arm(vmId);
        if (!this.#inflight.has(vmId)) void this.#poll(vmId);
      }, HEALTH_POLL_INTERVAL_MS),
    );
  }

  #clear(vmId: string): void {
    const t = this.#timers.get(vmId);
    if (t !== undefined) this.#d.clock.clearTimeout(t);
    this.#timers.delete(vmId);
  }

  #poll(vmId: string): Promise<void> {
    const p = this.#pollOnce(vmId).finally(() => {
      if (this.#inflight.get(vmId) === p) this.#inflight.delete(vmId);
    });
    this.#inflight.set(vmId, p);
    return p;
  }

  async #pollOnce(vmId: string): Promise<void> {
    const request = this.#request;
    if (request === undefined || this.#closed) return;
    const { logger } = this.#d;
    let r: Awaited<ReturnType<Gateway['requestAgent']>>;
    try {
      r = await request(vmId, 'agent.health', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.health'] });
    } catch (err) {
      logger.warn('health_poll_failed', { vmId, error: err instanceof Error ? err.name : typeof err });
      return;
    }
    if (!r.ok) {
      logger.warn('health_poll_failed', { vmId, error: r.error === 'rpc' ? r.rpc.code : r.error });
      return;
    }
    if (this.#closed) return;
    try {
      this.apply(vmId, r.result as AgentHealth);
    } catch (err) {
      logger.error('health_apply_failed', { vmId, errorName: err instanceof Error ? err.name : typeof err });
      return;
    }
    try {
      this.#d.onHealth?.(vmId, r.result as AgentHealth);
    } catch (err) {
      logger.error('internal_error', { what: 'health.onHealth', vmId, errorName: err instanceof Error ? err.name : typeof err });
    }
  }

  /** 存下一次健康信息、更新标记和告警（见文件头）。导出给单元测试。 */
  apply(vmId: string, health: AgentHealth): void {
    const { store, clock, logger } = this.#d;
    const now = clock.now();
    store.transaction(() => {
      const vm = store.vms.get(vmId);
      if (vm === undefined || vm.state === 'destroyed') return;
      const alerting = !vm.destroying;
      const alert = (kind: AlertKind, detail: unknown): void => {
        if (!alerting) return;
        store.alerts.insert({ at: now, kind, vmId, subAccountId: vm.assignedTo, source: null, detail });
        logger.info('alert_raised', { kind, vmId });
      };
      const patch: Partial<VmRow> = { health, healthAt: now, agentVersion: health.agentVersion };

      if (health.auth !== null) {
        const live = vm.state === 'ready' || vm.state === 'assigned';
        if (!health.auth.loggedIn && live) {
          if (!vm.loginInvalid) {
            patch.loginInvalid = true;
            alert('login_invalid', null);
          }
        } else if (health.auth.loggedIn && vm.loginInvalid) {
          patch.loginInvalid = false;
        }
      }

      if (health.connectors !== null) {
        if (health.connectors.length === 0) {
          if (vm.connectors !== null) patch.connectors = null;
        } else if (!sameList(vm.connectors, health.connectors)) {
          patch.connectors = health.connectors;
          alert('connectors', { names: health.connectors });
        }
      }

      // auth 为 null（命令失败）时沿用上次存下的键
      const key = health.auth !== null ? accountKey(health) : vm.accountKey;
      if (key !== vm.accountKey) patch.accountKey = key;

      store.vms.update(vmId, patch);
      this.#recomputeDuplicates(alert);
    });
    logger.info('health_polled', { vmId });
  }

  /** VM 销毁成功后重算一次 duplicateAccount（VmLifecycle 的 onDestroyed）。键没变，不会有新的重复，不告警。 */
  recomputeDuplicates(): void {
    this.#d.store.transaction(() => this.#recomputeDuplicates(() => {}));
  }

  /** 在未销毁的 VM 里重算 duplicateAccount（见文件头）。 */
  #recomputeDuplicates(alert: (kind: AlertKind, detail: unknown) => void): void {
    const { store } = this.#d;
    const live = store.vms.list().filter((v) => v.state !== 'destroyed');
    const groups = new Map<string, VmRow[]>();
    for (const v of live) {
      const key = v.accountKey;
      if (key === null) continue;
      const g = groups.get(key);
      if (g === undefined) groups.set(key, [v]);
      else g.push(v);
    }
    const duplicated = new Set<string>();
    for (const g of groups.values()) if (g.length > 1) for (const v of g) duplicated.add(v.id);
    const newlyIn = new Set<string>();
    for (const v of live) {
      const dup = duplicated.has(v.id);
      if (dup !== v.duplicateAccount) store.vms.update(v.id, { duplicateAccount: dup });
      if (dup && !v.duplicateAccount) newlyIn.add(v.id);
    }
    // 只有这次更新的 VM 换了键，新出现的重复总包含它；告警挂在它上面
    for (const g of groups.values()) {
      if (g.length > 1 && g.some((v) => newlyIn.has(v.id))) alert('duplicate_account', { vmIds: g.map((v) => v.id) });
    }
  }
}
