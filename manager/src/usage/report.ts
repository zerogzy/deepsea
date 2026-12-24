// 用量报表（p2-manager design.md 决策 14；规格 usage-report「用量报表」）：管理端统计的和中转端上报的两份数字并列。
//
// - 按 groupBy 里的维度（day、subAccount、vm、model 的任意组合，至少一个）合并；没选的维度在行里为 null。
// - 中转端上报的只有 VM 维度：子账号取这台 VM 的 assignedTo（VM 分配后不再改分配，销毁了也保留，名下的用量不变成"没分配"）。
// - 管理端统计里没分配的（subAccountId 为 0）显示为 null。
// - 按子账号筛选时，上报的那一份只取归到这个子账号的 VM；按日期、VM、模型筛选两份都照筛。
// - 只有一边有数字的行：管理端那栏是全 0、美元 null；上报那栏是 null。
// - 美元：合并的几格里只要有一格是数字就加起来；全部没有价格时为 null。
// - 行按日期、子账号、VM、模型排序（null 在前）。
import type { Store, UsageTotals } from '../store/index.ts';

export const USAGE_DIMENSIONS = ['day', 'subAccount', 'vm', 'model'] as const;
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];

/** 中转端上报的那一栏的标题（规格原话）。 */
export const REPORTED_COLUMN_LABEL = 'VM 上报，含 exec 里跑的 claude，可能不准';
export const MANAGER_COLUMN_LABEL = '管理端统计';

export interface UsageReportQuery {
  fromDay?: string;
  toDay?: string;
  subAccountId?: number;
  vmId?: string;
  model?: string;
  groupBy: UsageDimension[];
}

export interface UsageReportRow {
  day: string | null;
  subAccountId: number | null;
  subAccountName: string | null;
  vmId: string | null;
  vmName: string | null;
  model: string | null;
  manager: UsageTotals;
  /** 这一行没有上报的数字时为 null。 */
  reported: UsageTotals | null;
}

interface Group {
  day: string | null;
  subAccountId: number | null;
  vmId: string | null;
  model: string | null;
  manager: UsageTotals | null;
  reported: UsageTotals | null;
}

function zero(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null };
}

function addInto(into: UsageTotals, t: UsageTotals): void {
  into.input += t.input;
  into.output += t.output;
  into.cacheRead += t.cacheRead;
  into.cacheWrite += t.cacheWrite;
  if (t.costUsd !== null) into.costUsd = (into.costUsd ?? 0) + t.costUsd;
}

function cmp<T extends string | number>(a: T | null, b: T | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

export function buildUsageReport(store: Store, q: UsageReportQuery): UsageReportRow[] {
  const dims = new Set(q.groupBy);
  const filter = {
    ...(q.fromDay === undefined ? {} : { fromDay: q.fromDay }),
    ...(q.toDay === undefined ? {} : { toDay: q.toDay }),
    ...(q.vmId === undefined ? {} : { vmId: q.vmId }),
    ...(q.model === undefined ? {} : { model: q.model }),
  };
  const groups = new Map<string, Group>();
  const groupOf = (day: string, subAccountId: number | null, vmId: string, model: string): Group => {
    const g: Group = {
      day: dims.has('day') ? day : null,
      subAccountId: dims.has('subAccount') ? subAccountId : null,
      vmId: dims.has('vm') ? vmId : null,
      model: dims.has('model') ? model : null,
      manager: null,
      reported: null,
    };
    const key = JSON.stringify([g.day, g.subAccountId, g.vmId, g.model]);
    const found = groups.get(key);
    if (found !== undefined) return found;
    groups.set(key, g);
    return g;
  };

  const managerRows = store.usageManager.list({ ...filter, ...(q.subAccountId === undefined ? {} : { subAccountId: q.subAccountId }) });
  for (const r of managerRows) {
    const g = groupOf(r.day, r.subAccountId === 0 ? null : r.subAccountId, r.vmId, r.model);
    addInto((g.manager ??= zero()), r);
  }

  const owners = new Map<string, number | null>();
  const ownerOf = (vmId: string): number | null => {
    if (!owners.has(vmId)) owners.set(vmId, store.vms.get(vmId)?.assignedTo ?? null);
    return owners.get(vmId)!;
  };
  for (const r of store.usageReported.list(filter)) {
    const sub = ownerOf(r.vmId);
    if (q.subAccountId !== undefined && sub !== q.subAccountId) continue;
    const g = groupOf(r.day, sub, r.vmId, r.model);
    addInto((g.reported ??= zero()), r);
  }

  const subNames = new Map<number, string | null>();
  const subName = (id: number): string | null => {
    if (!subNames.has(id)) subNames.set(id, store.subAccounts.get(id)?.username ?? null);
    return subNames.get(id)!;
  };
  return [...groups.values()]
    .sort((a, b) => cmp(a.day, b.day) || cmp(a.subAccountId, b.subAccountId) || cmp(a.vmId, b.vmId) || cmp(a.model, b.model))
    .map((g) => ({
      day: g.day,
      subAccountId: g.subAccountId,
      subAccountName: g.subAccountId === null ? null : subName(g.subAccountId),
      vmId: g.vmId,
      vmName: g.vmId === null ? null : (store.vms.get(g.vmId)?.name ?? null),
      model: g.model,
      manager: g.manager ?? zero(),
      reported: g.reported,
    }));
}
