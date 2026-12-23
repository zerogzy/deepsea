// 后台的子账号 API（p2-manager design.md 决策 7；规格 sub-accounts「子账号的用户名和密码」「管理员停用、启用、重置密码和
// 删除子账号」）。都在 /admin/api 下，要登录：
//   GET  sub-accounts                       → 200 {subAccounts: [{id, username, disabled, createdAt(ISO), vm: {id, name}|null}]}
//   POST sub-accounts {username, password}  → 201 {id, username}；400 bad_username / weak_password；
//                                             409 username_taken（和已有子账号同名，不分大小写；和管理员同名不算）；503 busy
//   POST sub-accounts/:id/disable           → 204；没有这个 ID 404 not_found。已停用的再停用也是 204
//   POST sub-accounts/:id/enable            → 204；404
//   POST sub-accounts/:id/reset-password {password} → 204；400 weak_password；404；503 busy
//   DELETE sub-accounts/:id {confirmName}   → 204；404；400 confirm_mismatch（confirmName 不是它的用户名，什么都不做）；
//                                             502 destroy_failed（它的 VM 没销毁成功，子账号保持停用，可以重试）。
//                                             先停用、以 4001 断开，再销毁它的 VM，最后删掉（决策 7）
// 密码不进日志和错误响应。
import type { AdminActionResult, SubAccountService } from '../accounts/sub-accounts.ts';
import type { Logger } from '../log.ts';
import { apiError } from './http.ts';
import type { ApiRequest, ApiResponse, Route } from './http.ts';

export interface SubAccountRoutesDeps {
  accounts: SubAccountService;
  logger: Logger;
  /** 删除子账号时销毁它的 VM（没有 VM 时返回 true）；返回是否成功。默认当作没有 VM。 */
  destroyVmOf?: (subAccountId: number) => Promise<boolean>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 路径里的 ID：正整数，不带前导 0；不合格的当作没有这个 ID。 */
function parseId(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^[1-9][0-9]{0,15}$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function actionResult(r: AdminActionResult): ApiResponse {
  if (r.ok) return { status: 204 };
  if (r.error === 'not_found') return apiError(404, 'not_found');
  if (r.error === 'busy') return apiError(503, 'busy');
  return apiError(400, r.error);
}

export function subAccountRoutes(deps: SubAccountRoutesDeps): Route[] {
  const { accounts, logger } = deps;
  const withId =
    (fn: (id: number, req: ApiRequest) => ApiResponse | Promise<ApiResponse>) =>
    (req: ApiRequest): ApiResponse | Promise<ApiResponse> => {
      const id = parseId(req.params.id);
      return id === undefined ? apiError(404, 'not_found') : fn(id, req);
    };

  return [
    {
      method: 'GET',
      pattern: '/admin/api/sub-accounts',
      handler: () => ({
        status: 200,
        body: { subAccounts: accounts.list().map((a) => ({ ...a, createdAt: new Date(a.createdAt).toISOString() })) },
      }),
    },
    {
      method: 'POST',
      pattern: '/admin/api/sub-accounts',
      async handler(req) {
        const b = req.body;
        if (!isRecord(b) || typeof b.username !== 'string' || typeof b.password !== 'string') return apiError(400, 'bad_request');
        const r = await accounts.create(b.username, b.password);
        if (r.ok) {
          logger.info('admin_sub_account_created', { subAccountId: r.account.id, by: req.admin!.adminId });
          return { status: 201, body: { id: r.account.id, username: r.account.username } };
        }
        if (r.error === 'username_taken') return apiError(409, 'username_taken');
        if (r.error === 'busy') return apiError(503, 'busy');
        return apiError(400, r.error);
      },
    },
    {
      method: 'POST',
      pattern: '/admin/api/sub-accounts/:id/disable',
      handler: withId((id) => actionResult(accounts.disable(id))),
    },
    {
      method: 'POST',
      pattern: '/admin/api/sub-accounts/:id/enable',
      handler: withId((id) => actionResult(accounts.enable(id))),
    },
    {
      method: 'POST',
      pattern: '/admin/api/sub-accounts/:id/reset-password',
      handler: withId(async (id, req) => {
        const b = req.body;
        if (!isRecord(b) || typeof b.password !== 'string') return apiError(400, 'bad_request');
        return actionResult(await accounts.resetPassword(id, b.password));
      }),
    },
    {
      method: 'DELETE',
      pattern: '/admin/api/sub-accounts/:id',
      handler: withId(async (id, req) => {
        const b = req.body;
        const r = await accounts.remove(id, isRecord(b) ? b.confirmName : undefined, deps.destroyVmOf ?? (async () => true));
        if (r.ok) {
          logger.info('admin_sub_account_deleted', { subAccountId: id, by: req.admin!.adminId });
          return { status: 204 };
        }
        if (r.error === 'not_found') return apiError(404, 'not_found');
        if (r.error === 'destroy_failed') return apiError(502, 'destroy_failed');
        return apiError(400, 'confirm_mismatch');
      }),
    },
  ];
}
