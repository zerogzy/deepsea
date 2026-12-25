// 管理端定时取中转端上报的用量（p2-manager design.md 决策 14）：中转端连上 USAGE_FIRST_POLL_MS 后第一次调 agent.usage，
// 之后每 USAGE_POLL_INTERVAL_MS 一次；断开时停。对返回的每个（VM、日期、模型）整格替换，没返回的格子不动。
// 取失败（离线、超时、出错、结果不合格式）只记 usage_poll_failed（vmId、错误类别），不改数据库。上一次还没回来时这一次跳过。
// 结果来自 VM：模型名超过 MAX_MODEL_NAME 个字符的截断（和管理端统计一致），截断后撞在一起的以后一条为准。
import { MANAGER_METHOD_TIMEOUT_MS } from '@deepsea/protocol';
import type { AgentUsageDay } from '@deepsea/protocol';
import type { Clock, TimerHandle } from '../clock.ts';
import type { Gateway } from '../gateway.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import { MAX_MODEL_NAME } from './manager-usage.ts';

export const USAGE_FIRST_POLL_MS = 5 * 60 * 1000;
export const USAGE_POLL_INTERVAL_MS = 60 * 60 * 1000;

export interface UsagePollerDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
}

export class UsagePoller {
  readonly #d: UsagePollerDeps;
  #request: Gateway['requestAgent'] | undefined;
  readonly #timers = new Map<string, TimerHandle>();
  readonly #inflight = new Set<string>();
  #closed = false;

  constructor(deps: UsagePollerDeps) {
    this.#d = deps;
  }

  /** 接上网关（app 在网关起来后调）。 */
  attach(request: Gateway['requestAgent']): void {
    this.#request = request;
  }

  /** 中转端连上：USAGE_FIRST_POLL_MS 后取第一次。 */
  connected(vmId: string): void {
    if (this.#closed) return;
    this.#clear(vmId);
    this.#arm(vmId, USAGE_FIRST_POLL_MS);
  }

  /** 中转端断开：停掉计时器。 */
  disconnected(vmId: string): void {
    this.#clear(vmId);
  }

  /** 立即取一次（测试和后台用）；返回是否取到并存下。 */
  async pollNow(vmId: string): Promise<boolean> {
    this.#inflight.add(vmId);
    try {
      return await this.#pollOnce(vmId);
    } finally {
      this.#inflight.delete(vmId);
    }
  }

  close(): void {
    this.#closed = true;
    for (const vmId of [...this.#timers.keys()]) this.#clear(vmId);
  }

  #arm(vmId: string, ms: number): void {
    this.#timers.set(
      vmId,
      this.#d.clock.setTimeout(() => {
        this.#timers.delete(vmId);
        if (this.#closed) return;
        this.#arm(vmId, USAGE_POLL_INTERVAL_MS);
        if (!this.#inflight.has(vmId)) void this.pollNow(vmId);
      }, ms),
    );
  }

  #clear(vmId: string): void {
    const t = this.#timers.get(vmId);
    if (t !== undefined) this.#d.clock.clearTimeout(t);
    this.#timers.delete(vmId);
  }

  async #pollOnce(vmId: string): Promise<boolean> {
    const request = this.#request;
    if (request === undefined || this.#closed) return false;
    const { logger } = this.#d;
    let r: Awaited<ReturnType<Gateway['requestAgent']>>;
    try {
      r = await request(vmId, 'agent.usage', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.usage'] });
    } catch (err) {
      logger.warn('usage_poll_failed', { vmId, error: err instanceof Error ? err.name : typeof err });
      return false;
    }
    if (!r.ok) {
      logger.warn('usage_poll_failed', { vmId, error: r.error === 'rpc' ? r.rpc.code : r.error });
      return false;
    }
    if (this.#closed) return false;
    try {
      this.store(vmId, (r.result as { days: AgentUsageDay[] }).days);
      return true;
    } catch (err) {
      logger.error('usage_store_failed', { vmId, errorName: err instanceof Error ? err.name : typeof err });
      return false;
    }
  }

  /** 存下一次结果（见文件头）。导出给单元测试。 */
  store(vmId: string, days: readonly AgentUsageDay[]): void {
    const { store, clock } = this.#d;
    if (store.vms.get(vmId) === undefined) return;
    store.usageReported.replace(
      vmId,
      days.map((d) => ({
        day: d.day,
        model: d.model.length <= MAX_MODEL_NAME ? d.model : Array.from(d.model).slice(0, MAX_MODEL_NAME).join(''),
        input: d.inputTokens,
        output: d.outputTokens,
        cacheRead: d.cacheReadTokens,
        cacheWrite: d.cacheWriteTokens,
        costUsd: d.costUsd,
      })),
      clock.now(),
    );
  }
}
