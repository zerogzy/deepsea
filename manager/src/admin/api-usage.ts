// 后台的用量报表接口（p2-manager design.md 决策 7 的表：GET usage；决策 14）。要管理员会话；只挂在管理入口上。
//
// GET /admin/api/usage?from&to&groupBy&subAccountId&vmId&model
//   from、to 是 UTC 日期 YYYY-MM-DD（含两端，可省）；groupBy 是逗号分隔的 day、subAccount、vm、model（默认四个都选，
//   不能为空、不能重复）；subAccountId、vmId、model 是筛选。回 {rows, columns: {manager, reported}}，columns 是两栏的标题。
//   参数格式不对回 400 bad_request（同一个参数给两次、不认识的参数也算；不回显收到的值）。
import type { Store } from '../store/index.ts';
import { buildUsageReport, MANAGER_COLUMN_LABEL, REPORTED_COLUMN_LABEL, USAGE_DIMENSIONS } from '../usage/report.ts';
import type { UsageDimension, UsageReportQuery } from '../usage/report.ts';
import { MAX_MODEL_NAME } from '../usage/manager-usage.ts';
import { apiError } from './http.ts';
import type { Route } from './http.ts';

const VM_ID = /^vm-[0-9a-f]{12}$/;
const POSITIVE_INT = /^[1-9][0-9]{0,15}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** 真实存在的 UTC 日期（2026-02-30 这种不算）。 */
function isDay(s: string): boolean {
  if (!DAY.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00.000Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

/** 解析查询参数；不合规时返回 null。 */
export function parseUsageQuery(q: URLSearchParams): UsageReportQuery | null {
  const out: UsageReportQuery = { groupBy: [...USAGE_DIMENSIONS] };
  for (const key of new Set(q.keys())) {
    const all = q.getAll(key);
    if (all.length !== 1) return null;
    const v = all[0]!;
    switch (key) {
      case 'from':
      case 'to':
        if (!isDay(v)) return null;
        out[key === 'from' ? 'fromDay' : 'toDay'] = v;
        break;
      case 'groupBy': {
        const parts = v.split(',');
        if (parts.some((p) => !(USAGE_DIMENSIONS as readonly string[]).includes(p)) || new Set(parts).size !== parts.length) return null;
        out.groupBy = parts as UsageDimension[];
        break;
      }
      case 'subAccountId': {
        if (!POSITIVE_INT.test(v)) return null;
        const n = Number(v);
        if (!Number.isSafeInteger(n)) return null;
        out.subAccountId = n;
        break;
      }
      case 'vmId':
        if (!VM_ID.test(v)) return null;
        out.vmId = v;
        break;
      case 'model':
        if (v === '' || Array.from(v).length > MAX_MODEL_NAME || CONTROL.test(v)) return null;
        out.model = v;
        break;
      default:
        return null;
    }
  }
  return out;
}

export function usageRoutes(deps: { store: Store }): Route[] {
  return [
    {
      method: 'GET',
      pattern: '/admin/api/usage',
      handler: (req) => {
        const query = parseUsageQuery(req.query);
        if (query === null) return apiError(400, 'bad_request');
        return {
          status: 200,
          body: { rows: buildUsageReport(deps.store, query), columns: { manager: MANAGER_COLUMN_LABEL, reported: REPORTED_COLUMN_LABEL } },
        };
      },
    },
  ];
}
