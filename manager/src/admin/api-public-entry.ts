// 后台的公网入口接口（p3b-vm-access design.md 决策 7「配置」；规格 public-entry「在后台配置公网入口」）。都要管理员会话，只在后台入口上。
//
// GET /admin/api/public-entry  → 200 PublicEntryView（没有 token，只有 tokenSet）
// PUT /admin/api/public-entry  {enabled?, serverAddr?, serverPort?, remotePort?, token?}
//                              → 200 PublicEntryView；不认识的键、值不合规、启用时缺项：400 bad_setting + field，一项都不改。
//                                错误响应里不回显填的值。保存后立即生效（不用重启）。
import type { PublicEntry } from '../frp/public-entry.ts';
import { apiError } from './http.ts';
import type { Route } from './http.ts';

export interface PublicEntryRoutesDeps {
  publicEntry: PublicEntry;
}

export function publicEntryRoutes(deps: PublicEntryRoutesDeps): Route[] {
  const { publicEntry } = deps;
  return [
    { method: 'GET', pattern: '/admin/api/public-entry', handler: () => ({ status: 200, body: publicEntry.view() }) },
    {
      method: 'PUT',
      pattern: '/admin/api/public-entry',
      handler: async (req) => {
        const b = req.body;
        if (typeof b !== 'object' || b === null || Array.isArray(b)) return apiError(400, 'bad_request');
        const r = await publicEntry.update(b, { id: req.admin!.adminId, username: req.admin!.username });
        // 只回出问题的字段名，不回显填的值（token 不能出现在响应里）
        if (!r.ok) return apiError(400, 'bad_setting', { field: r.field });
        return { status: 200, body: r.view };
      },
    },
  ];
}
