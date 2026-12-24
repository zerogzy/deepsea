// 单元测试：后台审计接口的参数校验和分页（p2-manager 任务 13.6，design.md 决策 10「查询」）。
import { describe, expect, test } from 'vitest';
import { AUDIT_QUERY_DEFAULT_LIMIT, auditRoutes, parseAuditFilter } from '../src/admin/api-audit.ts';
import type { ApiRequest, Route } from '../src/admin/http.ts';
import { AUDIT_QUERY_MAX_LIMIT } from '../src/audit/query.ts';
import type { AuditView } from '../src/audit/query.ts';
import type { AuditIndexFilter } from '../src/store/index.ts';

const q = (s: string) => new URLSearchParams(s);

describe('parseAuditFilter', () => {
  test('全部参数', () => {
    expect(
      parseAuditFilter(q('subAccountId=7&vmId=vm-0123456789ab&from=2026-12-01T00:00:00Z&to=2026-12-24T08:00:00.500%2B08:00&category=exec&before=99&limit=200')),
    ).toEqual({
      subAccountId: 7,
      vmId: 'vm-0123456789ab',
      from: Date.parse('2026-12-01T00:00:00Z'),
      to: Date.parse('2026-12-24T00:00:00.500Z'),
      category: 'exec',
      before: 99,
      limit: AUDIT_QUERY_MAX_LIMIT,
    });
  });

  test('没有参数时只有默认的 limit', () => {
    expect(parseAuditFilter(q(''))).toEqual({ limit: AUDIT_QUERY_DEFAULT_LIMIT });
  });

  test.each([
    'limit=201',
    'limit=0',
    'limit=-1',
    'limit=1.5',
    'limit=abc',
    'subAccountId=0',
    'subAccountId=07',
    'subAccountId=99999999999999999',
    'vmId=vm-0123456789AB',
    'vmId=../x',
    'from=2026-12-01',
    'from=yesterday',
    'to=2026-13-01T00:00:00Z',
    'category=chats',
    'before=x',
    'limit=10&limit=20',
    'unknown=1',
  ])('%s 不合规', (s) => {
    expect(parseAuditFilter(q(s))).toBeNull();
  });
});

describe('auditRoutes', () => {
  const calls: Array<AuditIndexFilter | [string, string]> = [];
  const rec = (id: number): AuditView => ({ corrupt: true, id, at: '2026-12-24T00:00:00.000Z' });
  const routes = auditRoutes({
    query: {
      list: async (f) => {
        calls.push(f);
        return Array.from({ length: Math.min(f.limit, 3) }, (_v, i) => rec(100 - i));
      },
      session: async (vmId, sid) => {
        calls.push([vmId, sid]);
        return [rec(1)];
      },
    },
  });
  const route = (p: string): Route => routes.find((r) => r.pattern === p)!;
  const call = (p: string, query: string) => route(p).handler({ method: 'GET', path: p, params: {}, query: q(query), body: undefined } as ApiRequest);

  test('都要登录（没有关掉 auth）', () => {
    expect(routes.every((r) => r.auth !== false && r.pattern.startsWith('/admin/api/audit'))).toBe(true);
  });

  test('列表：满一页时给 nextBefore，不满时为 null', async () => {
    expect(await call('/admin/api/audit', 'limit=3')).toEqual({ status: 200, body: { records: [rec(100), rec(99), rec(98)], nextBefore: 98 } });
    expect(await call('/admin/api/audit', 'limit=5')).toEqual({ status: 200, body: { records: [rec(100), rec(99), rec(98)], nextBefore: null } });
  });

  test('列表参数不对回 400，不查', async () => {
    calls.length = 0;
    const r = await call('/admin/api/audit', 'limit=500');
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toBe('bad_request');
    expect(calls).toEqual([]);
  });

  test('会话：vmId 和 sid 各一个且合规', async () => {
    calls.length = 0;
    expect(await call('/admin/api/audit/session', 'vmId=vm-0123456789ab&sid=s-1.a_b')).toEqual({ status: 200, body: { records: [rec(1)] } });
    expect(calls).toEqual([['vm-0123456789ab', 's-1.a_b']]);
    for (const bad of ['vmId=vm-0123456789ab', 'sid=s1', 'vmId=vm-0123456789ab&sid=..%2Fx', 'vmId=vm-0123456789ab&sid=s1&sid=s2', 'vmId=x&sid=s1', `vmId=vm-0123456789ab&sid=${'a'.repeat(129)}`, 'vmId=vm-0123456789ab&sid=s1&x=1']) {
      expect((await call('/admin/api/audit/session', bad)).status, bad).toBe(400);
    }
    expect(calls).toHaveLength(1);
  });
});
