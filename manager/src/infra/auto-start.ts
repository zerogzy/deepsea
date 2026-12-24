// 已分配的 VM 被关机后自动开机（p3b-vm-access design.md 决策 4；规格 hyperv-provider「已分配的 VM 被关机后自动开机」）。
//
// 每 AUTO_START_CHECK_MS 看一遍 assigned 的 VM：中转端不在线、离线（按 lastSeenAt，没有时按本进程启动的时间）超过
// AUTO_START_OFFLINE_MS 的，调 provider.state：
// - stopped：1 小时内已经自动开过 AUTO_START_MAX_PER_HOUR 次的不再开，记一条告警 vm_stopped_repeatedly（这台 VM
//   重新上线之前只告警一次）；否则调 provider.start，记管理审计 vm.auto_start（actor null 表示系统）；
// - running、missing：不处理（missing 由核对告警）。
// 计数在内存里，管理端重启后清零。没分配的 VM 不自动开机。
import type { AuditSink } from '../audit/index.ts';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import type { VmProvider } from '../vm/provider.ts';

export const AUTO_START_CHECK_MS = 60_000;
export const AUTO_START_OFFLINE_MS = 2 * 60_000;
export const AUTO_START_WINDOW_MS = 60 * 60_000;
export const AUTO_START_MAX_PER_HOUR = 3;

export interface AutoStarterDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  provider: VmProvider;
  isOnline(vmId: string): boolean;
  audit?: AuditSink;
}

export interface AutoStarter {
  /** 开始定时检查。 */
  start(): void;
  /** 检查一次（测试和定时器用）。 */
  tick(): Promise<void>;
  close(): void;
}

export function createAutoStarter(deps: AutoStarterDeps): AutoStarter {
  const { store, clock, logger, provider } = deps;
  const startedAt = clock.now();
  /** 每台 VM 最近自动开机的时间（1 小时窗口内的）。 */
  const starts = new Map<string, number[]>();
  /** 告过 vm_stopped_repeatedly、还没重新上线的 VM。 */
  const alerted = new Set<string>();
  let timer: ReturnType<Clock['setTimeout']> | undefined;
  let closed = false;
  let ticking = false;

  const tick = async (): Promise<void> => {
    if (ticking || provider.start === undefined) return;
    ticking = true;
    try {
      const now = clock.now();
      for (const vm of store.vms.list()) {
        if (closed) return;
        if (deps.isOnline(vm.id)) {
          // 重新上线：之后再被关机多次时可以再告警一次
          alerted.delete(vm.id);
          continue;
        }
        if (vm.state !== 'assigned' || vm.destroying || vm.providerData === null) continue;
        if (now - (vm.lastSeenAt ?? startedAt) < AUTO_START_OFFLINE_MS) continue;
        let power;
        try {
          power = await provider.state(vm.id, vm.providerData);
        } catch (err) {
          logger.warn('auto_start_state_failed', { vmId: vm.id, errorName: err instanceof Error ? err.name : typeof err });
          continue;
        }
        if (power !== 'stopped') continue;
        const recent = (starts.get(vm.id) ?? []).filter((t) => now - t < AUTO_START_WINDOW_MS);
        starts.set(vm.id, recent);
        if (recent.length >= AUTO_START_MAX_PER_HOUR) {
          if (!alerted.has(vm.id)) {
            alerted.add(vm.id);
            store.alerts.insert({ at: now, kind: 'vm_stopped_repeatedly', vmId: vm.id, subAccountId: vm.assignedTo, source: null, detail: { starts: recent.length } });
            logger.warn('vm_stopped_repeatedly', { vmId: vm.id });
          }
          continue;
        }
        try {
          await provider.start(vm.id, vm.providerData);
        } catch (err) {
          logger.warn('auto_start_failed', { vmId: vm.id, errorName: err instanceof Error ? err.name : typeof err });
          continue;
        }
        recent.push(now);
        logger.info('vm_auto_started', { vmId: vm.id });
        deps.audit?.admin({ actor: null, action: 'vm.auto_start', target: { type: 'vm', id: vm.id, name: vm.name }, vmId: vm.id, outcome: 'ok' });
      }
    } finally {
      ticking = false;
    }
  };

  const schedule = (): void => {
    if (closed) return;
    timer = clock.setTimeout(() => {
      void tick().finally(schedule);
    }, AUTO_START_CHECK_MS);
  };

  return {
    start() {
      if (timer === undefined) schedule();
    },
    tick,
    close() {
      closed = true;
      if (timer !== undefined) clock.clearTimeout(timer);
    },
  };
}
