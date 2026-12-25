// 后台的告警接口（p2-manager design.md 决策 7 的表：GET alerts、POST alerts/:id/resolve；决策 13、11）。都要管理员会话。
//
// GET /admin/api/alerts?unresolved=1  新的在前，最多 ALERT_LIST_LIMIT 条；unresolved=1 时只列未处理的。
//   每条：{id, at, kind, vmId, vmName, subAccountId, source, detail, message, resolvedAt}，时间是 ISO 字符串；
//   message 是按种类给的中文提示（服务端的对照表），vmName 从数据库现查（VM 已删掉记录时为 null）。
// POST /admin/api/alerts/:id/resolve  标为已处理，回 {}；已处理过的照样回 {}（不改时间）；没有这一条回 404 not_found。
import type { AuditSink } from '../audit/index.ts';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { AlertKind, AlertRow, Store } from '../store/index.ts';
import { apiError } from './http.ts';
import type { Route } from './http.ts';

export const ALERT_LIST_LIMIT = 500;

/** 每种告警的提示（规格 vm-health、claude-sign-in、audit-log 的原话）。 */
export const ALERT_MESSAGES: Record<AlertKind, string> = {
  upgrade_failed: '这台 VM 的中转端连续 3 次没升级成功，已停止自动重试；看 VM 详情里最近一次升级的原因，处理后点"立即升级"',
  backup_failed: '备份失败，看备份页里最近一次的错误类别，处理后点"立即备份"，或等下一次到点',
  login_invalid: '这台 VM 的 Claude 登录已失效，请重新授权',
  connectors: '这个订阅账号接了 claude.ai 连接器，子账号能用到，请到 claude.ai 断开',
  duplicate_account: '这几台 VM 授权的是同一个 Claude 账号',
  credential_leak: '在子账号的操作里发现了 Claude 订阅凭据',
  image_build_failed: '镜像构建失败，看基础设施页里的错误信息，处理后点"重新构建"',
  network_failed: '隔离网络安装失败，看基础设施页里的错误信息',
  vm_stopped_repeatedly: '这台 VM 一小时内被关机多次，已不再自动开机，请查看原因',
  vm_missing: '这台 VM 在 Hyper-V 上找不到了',
  vm_orphan: 'Hyper-V 上有一台 DeepSea 的 VM 在数据库里没有记录',
  agent_entry_no_vm_network: '宿主机上找不到 VM 网络的网卡，中转端入口拒绝了所有连接',
  frpc_invalid: 'frpc 不在或者被换过（SHA-256 对不上），公网入口没有启动；重新运行 node scripts/fetch-frp.ts',
};

export interface AlertView {
  id: number;
  at: string;
  kind: AlertKind;
  vmId: string | null;
  vmName: string | null;
  subAccountId: number | null;
  source: string | null;
  detail: unknown;
  message: string;
  resolvedAt: string | null;
}

export interface AlertRoutesDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  /** 标为已处理时记一条管理操作 alert.resolve。 */
  audit?: AuditSink;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export function alertRoutes(deps: AlertRoutesDeps): Route[] {
  const { store, clock, logger } = deps;
  const view = (a: AlertRow): AlertView => ({
    id: a.id,
    at: new Date(a.at).toISOString(),
    kind: a.kind,
    vmId: a.vmId,
    vmName: a.vmId === null ? null : (store.vms.get(a.vmId)?.name ?? null),
    subAccountId: a.subAccountId,
    source: a.source,
    detail: a.detail,
    message: ALERT_MESSAGES[a.kind] ?? a.kind,
    resolvedAt: iso(a.resolvedAt),
  });
  return [
    {
      method: 'GET',
      pattern: '/admin/api/alerts',
      handler: (req) => {
        const unresolvedOnly = req.query.get('unresolved') === '1';
        return { status: 200, body: { alerts: store.alerts.list({ limit: ALERT_LIST_LIMIT, unresolvedOnly }).map(view) } };
      },
    },
    {
      method: 'POST',
      pattern: '/admin/api/alerts/:id/resolve',
      handler: (req) => {
        const raw = req.params.id!;
        const id = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : NaN;
        if (!Number.isSafeInteger(id) || !store.alerts.resolve(id, clock.now())) return apiError(404, 'not_found');
        logger.info('alert_resolved', { id, by: req.admin!.adminId });
        const row = store.alerts.get(id);
        deps.audit?.admin({
          actor: { id: req.admin!.adminId, username: req.admin!.username },
          action: 'alert.resolve',
          target: { type: 'alert', id, name: row?.kind ?? null },
          vmId: row?.vmId ?? null,
        });
        return { status: 200, body: {} };
      },
    },
  ];
}
