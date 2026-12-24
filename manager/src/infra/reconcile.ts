// 和 Hyper-V 核对（p3b-vm-access design.md 决策 4；规格 hyperv-provider「和 Hyper-V 对不上时只告警」）。
//
// 基础设施就绪（provider.readiness() ok）后跑一次，之后每 RECONCILE_MS 一次（没就绪时每 AUTO 检查一下就绪了没有）：
// - 库里未销毁、有 providerData 的 VM，provider.state 是 missing：告警 vm_missing，每台只告警一次（已有这台的未处理
//   vm_missing 就不再记），直到它再出现或被销毁；
// - provider.listVms() 里、库里没有对应未销毁记录的：告警 vm_orphan，detail 带名字，每个名字只告警一次。
// 都不自动删除任何 VM 或记录。核对期间库会变（审查意见 F11）：查完状态再读一次这台的记录，已销毁或在 destroying 的
// 不告 vm_missing；listVms 前后各读一次库，任一次里有未销毁记录的不算孤儿。
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import type { VmProvider } from '../vm/provider.ts';

export const RECONCILE_MS = 10 * 60_000;
/** 基础设施没就绪时，多久再看一次。 */
export const RECONCILE_READY_POLL_MS = 60_000;

export interface ReconcilerDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  provider: VmProvider;
}

export interface Reconciler {
  start(): void;
  /** 核对一次（不看就绪）。 */
  tick(): Promise<void>;
  close(): void;
}

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  const { store, clock, logger, provider } = deps;
  let timer: ReturnType<Clock['setTimeout']> | undefined;
  let closed = false;
  let ticking = false;

  const tick = async (): Promise<void> => {
    if (ticking || provider.listVms === undefined) return;
    ticking = true;
    try {
      const now = clock.now();
      const unresolved = store.alerts.list({ limit: 10_000, unresolvedOnly: true });
      const hasMissing = (vmId: string): boolean => unresolved.some((a) => a.kind === 'vm_missing' && a.vmId === vmId);
      const hasOrphan = (name: string): boolean =>
        unresolved.some((a) => a.kind === 'vm_orphan' && (a.detail as { name?: unknown } | null)?.name === name);
      const liveIdsNow = (): Set<string> => new Set(store.vms.list().filter((v) => v.state !== 'destroyed').map((v) => v.id));
      const live = store.vms.list().filter((v) => v.state !== 'destroyed');
      for (const vm of live) {
        if (closed) return;
        if (vm.providerData === null || vm.destroying) continue;
        let power;
        try {
          power = await provider.state(vm.id, vm.providerData);
        } catch (err) {
          logger.warn('reconcile_state_failed', { vmId: vm.id, errorName: err instanceof Error ? err.name : typeof err });
          continue;
        }
        // 查状态期间库可能变了（审查意见 F11）：被销毁或开始销毁的不算对不上
        const row = store.vms.get(vm.id);
        if (row === undefined || row.state === 'destroyed' || row.destroying) continue;
        if (power === 'missing') {
          if (!hasMissing(vm.id)) {
            store.alerts.insert({ at: now, kind: 'vm_missing', vmId: vm.id, subAccountId: vm.assignedTo, source: null, detail: null });
            logger.warn('vm_missing', { vmId: vm.id });
          }
        } else if (hasMissing(vm.id)) {
          // 又出现了：之前的告警标为已处理，之后再不见可以再告警
          for (const a of unresolved) if (a.kind === 'vm_missing' && a.vmId === vm.id) store.alerts.resolve(a.id, now);
        }
      }
      // 列表前后各读一次库（审查意见 F11）：列表期间新建的（之后的库里有）、销毁完的（之前的库里有）都不算孤儿
      const liveBefore = liveIdsNow();
      let listed: Array<{ name: string; vmId: string }>;
      try {
        listed = await provider.listVms();
      } catch (err) {
        logger.warn('reconcile_list_failed', { errorName: err instanceof Error ? err.name : typeof err });
        return;
      }
      const liveAfter = liveIdsNow();
      for (const { name, vmId } of listed) {
        if (liveBefore.has(vmId) || liveAfter.has(vmId) || hasOrphan(name)) continue;
        store.alerts.insert({ at: now, kind: 'vm_orphan', vmId: null, subAccountId: null, source: null, detail: { name } });
        logger.warn('vm_orphan', { name });
      }
    } finally {
      ticking = false;
    }
  };

  const schedule = (ms: number): void => {
    if (closed) return;
    timer = clock.setTimeout(() => {
      const ready = provider.readiness?.() ?? { ok: true };
      if (!ready.ok) {
        schedule(RECONCILE_READY_POLL_MS);
        return;
      }
      void tick().finally(() => schedule(RECONCILE_MS));
    }, ms);
  };

  return {
    start() {
      // 先等一个短间隔再看就绪：启动时基础设施通常还没准备好
      if (timer === undefined) schedule(RECONCILE_READY_POLL_MS);
    },
    tick,
    close() {
      closed = true;
      if (timer !== undefined) clock.clearTimeout(timer);
    },
  };
}
