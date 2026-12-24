// 后台登录、会话和管理员账号的 API（p2-manager design.md 决策 4、7；规格 admin-console「管理员登录和会话」「管理员账号」）。
//
// 都在 /admin/api 下：
//   POST login     {username, password}            → 200 {admin: {id, username}}，Set-Cookie 会话 cookie
//                  用户名或密码不对 401 bad_credentials；锁定 423 locked（带 retryAfterSec）；scrypt 排队满 503 busy
//                  （不要求登录）
//   POST logout                                    → 204，作废当前会话，清掉 cookie
//   GET  me                                        → 200 {id, username}
//   POST password  {oldPassword, newPassword}      → 204；依次查：锁定 423，旧密码不对 401 bad_credentials（计入锁定），
//                  新密码不合规 400 weak_password；成功后这个管理员的其他会话作废，当前会话保留
//   登录和改密码在 scrypt 之后同步地重新查锁定、按 ID 重读管理员（不在 401，哈希变了按密码不对计数）；
//   改密码算完新哈希后再查当前会话还在、哈希没变，否则 401 unauthorized（第 1 轮审查 A2）
//   GET  admins                                    → 200 {admins: [{id, username, createdAt}]}
//   POST admins    {username, password}            → 201 {id, username}；400 bad_username / weak_password；
//                  409 username_taken（和已有管理员同名，不分大小写；和子账号同名不算冲突）
//   DELETE admins/:id                              → 204；删自己 409 cannot_delete_self；删最后一个 409 last_admin；
//                  没有这个 ID 404 not_found
// 时间（createdAt）是 ISO 字符串。密码不进日志和错误响应。
// 审计（p2-manager 决策 10）：登录、登出、失败、锁定记登录记录（用户名，不记密码）；新建、删除管理员、改密码记管理操作。
import { noAudit } from '../audit/index.ts';
import type { AuditSink } from '../audit/index.ts';
import { DUMMY_PASSWORD_HASH, hashPassword, isValidPassword, isValidUsername, usernameKey, verifyPassword } from '../accounts/password.ts';
import { BusyError } from '../accounts/throttle.ts';
import type { ScryptGate, LoginThrottle } from '../accounts/throttle.ts';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import { UniqueError } from '../store/index.ts';
import type { Store } from '../store/index.ts';
import { apiError } from './http.ts';
import type { ApiRequest, ApiResponse, Route } from './http.ts';
import { clearedSessionCookie, sessionCookie } from './session.ts';
import type { AdminSessions } from './session.ts';

export interface AdminAccountsDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  sessions: AdminSessions;
  throttle: LoginThrottle;
  gate: ScryptGate;
  audit?: AuditSink;
  /** 算和校验密码哈希的函数，默认 password.ts 的；单元测试注入可控的。 */
  passwords?: { hash: (password: string) => Promise<string>; verify: (stored: string, password: string) => Promise<boolean> };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function locked(retryAfterSec: number): ApiResponse {
  return apiError(423, 'locked', { retryAfterSec });
}

export function adminAccountRoutes(deps: AdminAccountsDeps): Route[] {
  const { store, clock, logger, sessions, throttle, gate } = deps;
  const audit = deps.audit ?? noAudit;
  const hashPw = deps.passwords?.hash ?? hashPassword;
  const verifyPw = deps.passwords?.verify ?? verifyPassword;
  const actorOf = (req: ApiRequest) => ({ id: req.admin!.adminId, username: req.admin!.username });
  const loginAudit = (action: 'login' | 'logout' | 'login_failed' | 'locked', username: string, accountId: number | null, error: string | null = null) =>
    audit.login({ who: 'admin', action, username, accountId, error });

  /** 经 scrypt 队列执行；排队满时回 503 busy。 */
  const gated = async <T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; res: ApiResponse }> => {
    try {
      return { ok: true, value: await gate.run(fn) };
    } catch (err) {
      if (err instanceof BusyError) return { ok: false, res: apiError(503, 'busy') };
      throw err;
    }
  };

  const login: Route = {
    method: 'POST',
    pattern: '/admin/api/login',
    auth: false,
    async handler(req) {
      const b = req.body;
      if (!isRecord(b) || typeof b.username !== 'string' || typeof b.password !== 'string') return apiError(400, 'bad_request');
      const { username, password } = b;
      // 不合规的用户名不可能存在：照样跑一次 scrypt（耗时一样），但不占锁定表的位置
      const valid = isValidUsername(username);
      const key = usernameKey(username);
      if (valid) {
        const c = throttle.check(key);
        if (c.locked) {
          loginAudit('login_failed', username, store.admins.byUsername(username)?.id ?? null, 'locked');
          return locked(c.retryAfterSec);
        }
      }
      const admin = valid ? store.admins.byUsername(username) : undefined;
      const v = await gated(() => verifyPw(admin?.passwordHash ?? DUMMY_PASSWORD_HASH, password));
      if (!v.ok) {
        loginAudit('login_failed', username, admin?.id ?? null, 'busy');
        return v.res;
      }
      // scrypt 期间可能被锁定、改了密码或删除：从这里到签发都是同步的，先重新查锁定，
      // 再按 ID 重读账号行，哈希变了按密码不对处理（第 1 轮审查 A2）
      if (valid) {
        const c = throttle.check(key);
        if (c.locked) {
          loginAudit('login_failed', username, admin?.id ?? null, 'locked');
          return locked(c.retryAfterSec);
        }
      }
      const current = admin === undefined ? undefined : store.admins.get(admin.id);
      if (current === undefined || current.passwordHash !== admin!.passwordHash || !v.value) {
        if (valid) {
          const c = throttle.fail(key);
          if (c.locked) {
            logger.warn('admin_login_locked', { username: key });
            loginAudit('locked', username, admin?.id ?? null, 'bad_credentials');
            return locked(c.retryAfterSec);
          }
        }
        loginAudit('login_failed', username, admin?.id ?? null, 'bad_credentials');
        return apiError(401, 'bad_credentials');
      }
      throttle.succeed(key);
      const token = sessions.create(current.id);
      logger.info('admin_login', { adminId: current.id });
      loginAudit('login', current.username, current.id);
      return {
        status: 200,
        body: { admin: { id: current.id, username: current.username } },
        headers: { 'set-cookie': sessionCookie(token) },
      };
    },
  };

  const logout: Route = {
    method: 'POST',
    pattern: '/admin/api/logout',
    handler(req) {
      sessions.destroy(req.admin!.sessionHash);
      loginAudit('logout', req.admin!.username, req.admin!.adminId);
      return { status: 204, headers: { 'set-cookie': clearedSessionCookie() } };
    },
  };

  const me: Route = {
    method: 'GET',
    pattern: '/admin/api/me',
    handler(req) {
      return { status: 200, body: { id: req.admin!.adminId, username: req.admin!.username } };
    },
  };

  const changePassword: Route = {
    method: 'POST',
    pattern: '/admin/api/password',
    async handler(req) {
      const b = req.body;
      if (!isRecord(b) || typeof b.oldPassword !== 'string' || typeof b.newPassword !== 'string') return apiError(400, 'bad_request');
      const { oldPassword, newPassword } = b;
      // 检查顺序和子账号改密码相同（design.md 决策 6）：锁定 → 旧密码 → 新密码
      const principal = req.admin!;
      const key = usernameKey(principal.username);
      const c = throttle.check(key);
      if (c.locked) return locked(c.retryAfterSec);
      const admin = store.admins.get(principal.adminId);
      if (admin === undefined) return apiError(401, 'unauthorized');
      const v = await gated(() => verifyPw(admin.passwordHash, oldPassword));
      if (!v.ok) return v.res;
      // 和登录一样，scrypt 之后同步地重新查锁定和账号行（第 1 轮审查 A2）
      const relock = throttle.check(key);
      if (relock.locked) return locked(relock.retryAfterSec);
      const current = store.admins.get(admin.id);
      if (current === undefined) return apiError(401, 'unauthorized');
      if (!v.value || current.passwordHash !== admin.passwordHash) {
        const f = throttle.fail(key);
        return f.locked ? locked(f.retryAfterSec) : apiError(401, 'bad_credentials');
      }
      throttle.succeed(key);
      if (!isValidPassword(newPassword)) return apiError(400, 'weak_password');
      const h = await gated(() => hashPw(newPassword));
      if (!h.ok) return h.res;
      // 算新哈希期间会话可能被退出、作废（别的会话改了密码、删了这个管理员），哈希也可能被换了：变了就不改
      if (store.adminSessions.get(principal.sessionHash) === undefined || store.admins.get(admin.id)?.passwordHash !== admin.passwordHash) {
        return apiError(401, 'unauthorized');
      }
      store.transaction(() => {
        store.admins.setPassword(admin.id, h.value);
        sessions.destroyOthers(admin.id, principal.sessionHash);
      });
      logger.info('admin_password_changed', { adminId: admin.id });
      audit.admin({ actor: actorOf(req), action: 'admin.change_password', target: { type: 'admin', id: admin.id, name: admin.username } });
      return { status: 204 };
    },
  };

  const listAdmins: Route = {
    method: 'GET',
    pattern: '/admin/api/admins',
    handler() {
      const admins = store.admins.list().map((a) => ({ id: a.id, username: a.username, createdAt: new Date(a.createdAt).toISOString() }));
      return { status: 200, body: { admins } };
    },
  };

  const addAdmin: Route = {
    method: 'POST',
    pattern: '/admin/api/admins',
    async handler(req) {
      const b = req.body;
      if (!isRecord(b) || typeof b.username !== 'string' || typeof b.password !== 'string') return apiError(400, 'bad_request');
      const { username, password } = b;
      if (!isValidUsername(username)) return apiError(400, 'bad_username');
      if (!isValidPassword(password)) return apiError(400, 'weak_password');
      if (store.admins.byUsername(username) !== undefined) return apiError(409, 'username_taken');
      const h = await gated(() => hashPw(password));
      if (!h.ok) return h.res;
      let row;
      try {
        row = store.admins.insert({ username, passwordHash: h.value, createdAt: clock.now() });
      } catch (err) {
        // 算哈希期间别人用同一个名字建了
        if (err instanceof UniqueError) return apiError(409, 'username_taken');
        throw err;
      }
      logger.info('admin_created', { adminId: row.id, by: req.admin!.adminId });
      audit.admin({ actor: actorOf(req), action: 'admin.create', target: { type: 'admin', id: row.id, name: row.username } });
      return { status: 201, body: { id: row.id, username: row.username } };
    },
  };

  const deleteAdmin: Route = {
    method: 'DELETE',
    pattern: '/admin/api/admins/:id',
    handler(req) {
      const raw = req.params.id!;
      const id = /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : NaN;
      if (id === req.admin!.adminId) return apiError(409, 'cannot_delete_self');
      let name: string | null = null;
      const result = store.transaction((): ApiResponse | undefined => {
        const row = Number.isSafeInteger(id) ? store.admins.get(id) : undefined;
        if (row === undefined) return apiError(404, 'not_found');
        if (store.admins.count() <= 1) return apiError(409, 'last_admin');
        name = row.username;
        store.admins.delete(id);
        return undefined;
      });
      if (result !== undefined) return result;
      logger.info('admin_deleted', { adminId: id, by: req.admin!.adminId });
      audit.admin({ actor: actorOf(req), action: 'admin.delete', target: { type: 'admin', id, name } });
      return { status: 204 };
    },
  };

  return [login, logout, me, changePassword, listAdmins, addAdmin, deleteAdmin];
}
