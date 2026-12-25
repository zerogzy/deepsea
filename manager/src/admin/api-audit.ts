// 后台的审计接口（p2-manager design.md 决策 7 的表：GET audit、GET audit/session；决策 10「查询」）。都要管理员会话；
// 只挂在管理入口上，使用端入口上没有这些路径（404）。
//
// GET /admin/api/audit?subAccountId&vmId&from&to&category&before&limit
//   按条件查，id 倒序；limit 1 到 AUDIT_QUERY_MAX_LIMIT，默认 AUDIT_QUERY_DEFAULT_LIMIT。from、to 是 ISO 时间（from 含，
//   to 不含）；before 是上一页最小的 id。回 {records, nextBefore}：nextBefore 是这一页最小的 id，不满一页时为 null。
// GET /admin/api/audit/session?vmId&sid
//   一个会话的消息、缺口和指令，按时间排列。回 {records}。
// 参数格式不对回 400 bad_request（不回显收到的值）。读不出的一行显示为 {corrupt: true, id, at}。
import { ID_PATTERN, MAX_ID_LENGTH } from '@deepsea/protocol';
import type { AuditQuery } from '../audit/query.ts';
import { AUDIT_QUERY_MAX_LIMIT } from '../audit/query.ts';
import { AUDIT_CATEGORIES } from '../audit/types.ts';
import type { AuditCategory } from '../audit/types.ts';
import type { AuditIndexFilter } from '../store/index.ts';
import { apiError } from './http.ts';
import type { Route } from './http.ts';

export const AUDIT_QUERY_DEFAULT_LIMIT = 50;

const VM_ID = /^vm-[0-9a-f]{12}$/;
const POSITIVE_INT = /^[1-9][0-9]{0,15}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const isSid = (s: string): boolean => s.length <= MAX_ID_LENGTH && ID_PATTERN.test(s);

function positiveInt(s: string): number | null {
  if (!POSITIVE_INT.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

function isoTime(s: string): number | null {
  if (!ISO_TIME.test(s)) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/** 解析 GET audit 的查询参数；不合规时返回 null。 */
export function parseAuditFilter(q: URLSearchParams): AuditIndexFilter | null {
  const f: AuditIndexFilter = { limit: AUDIT_QUERY_DEFAULT_LIMIT };
  for (const key of new Set(q.keys())) {
    const all = q.getAll(key);
    if (all.length !== 1) return null;
    const v = all[0]!;
    switch (key) {
      case 'subAccountId': {
        const n = positiveInt(v);
        if (n === null) return null;
        f.subAccountId = n;
        break;
      }
      case 'vmId':
        if (!VM_ID.test(v)) return null;
        f.vmId = v;
        break;
      case 'from':
      case 'to': {
        const t = isoTime(v);
        if (t === null) return null;
        f[key] = t;
        break;
      }
      case 'category':
        if (!(AUDIT_CATEGORIES as readonly string[]).includes(v)) return null;
        f.category = v as AuditCategory;
        break;
      case 'before': {
        const n = positiveInt(v);
        if (n === null) return null;
        f.before = n;
        break;
      }
      case 'limit': {
        const n = positiveInt(v);
        if (n === null || n > AUDIT_QUERY_MAX_LIMIT) return null;
        f.limit = n;
        break;
      }
      default:
        return null;
    }
  }
  return f;
}

export function auditRoutes(deps: { query: AuditQuery }): Route[] {
  return [
    {
      method: 'GET',
      pattern: '/admin/api/audit',
      handler: async (req) => {
        const filter = parseAuditFilter(req.query);
        if (filter === null) return apiError(400, 'bad_request');
        const records = await deps.query.list(filter);
        const last = records[records.length - 1];
        return { status: 200, body: { records, nextBefore: records.length === filter.limit && last !== undefined ? last.id : null } };
      },
    },
    {
      method: 'GET',
      pattern: '/admin/api/audit/session',
      handler: async (req) => {
        const vmId = req.query.getAll('vmId');
        const sid = req.query.getAll('sid');
        const extra = [...req.query.keys()].some((k) => k !== 'vmId' && k !== 'sid');
        if (extra || vmId.length !== 1 || sid.length !== 1 || !VM_ID.test(vmId[0]!) || !isSid(sid[0]!)) return apiError(400, 'bad_request');
        return { status: 200, body: { records: await deps.query.session(vmId[0]!, sid[0]!) } };
      },
    },
  ];
}
