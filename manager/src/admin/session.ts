// 后台会话（p2-manager design.md 决策 4、7）。
//
// - 凭据是 `deepsea_as_` 加 generateToken()，cookie `deepsea_admin=<凭据>; HttpOnly; SameSite=Strict; Path=/`（后台是
//   127.0.0.1 上的 HTTP，不加 Secure）。数据库 admin_sessions 只存整串的 SHA-256。
// - 每次带会话的请求刷新 last_used_at；超过 IDLE_MS 没用，或签发满 MAX_AGE_MS，就作废（删掉这一行）。
import type { Clock } from '../clock.ts';
import { generateToken, hashToken } from '../tokens.ts';
import type { Store } from '../store/index.ts';
import type { AdminPrincipal } from './http.ts';

export const SESSION_PREFIX = 'deepsea_as_';
export const COOKIE_NAME = 'deepsea_admin';
export const IDLE_MS = 30 * 60 * 1000;
export const MAX_AGE_MS = 12 * 60 * 60 * 1000;

/** 凭据的样子：前缀加 43 个 base64url 字符（generateToken）。别的样子不查库。 */
const TOKEN_PATTERN = /^deepsea_as_[A-Za-z0-9_-]{43}$/;

/** 从 Cookie 头里取出 deepsea_admin 的值；没有时为 undefined。同名的有多个时取第一个。 */
export function sessionTokenFromCookie(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === COOKIE_NAME) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export class AdminSessions {
  readonly #store: Store;
  readonly #clock: Clock;

  constructor(store: Store, clock: Clock) {
    this.#store = store;
    this.#clock = clock;
  }

  /** 新建一个会话，返回凭据原文（只放进 Set-Cookie）。 */
  create(adminId: number): string {
    const token = `${SESSION_PREFIX}${generateToken()}`;
    const now = this.#clock.now();
    this.#store.adminSessions.insert({ tokenHash: hashToken(token), adminId, createdAt: now, lastUsedAt: now });
    return token;
  }

  /** 按 cookie 头找出管理员并刷新 last_used_at；过期的顺手删掉。 */
  authenticate(cookieHeader: string | undefined): AdminPrincipal | undefined {
    const token = sessionTokenFromCookie(cookieHeader);
    if (token === undefined || !TOKEN_PATTERN.test(token)) return undefined;
    const hash = hashToken(token);
    const row = this.#store.adminSessions.get(hash);
    if (row === undefined) return undefined;
    const now = this.#clock.now();
    if (now - row.lastUsedAt > IDLE_MS || now - row.createdAt >= MAX_AGE_MS) {
      this.#store.adminSessions.delete(hash);
      return undefined;
    }
    // 会话行随管理员一起删（外键 ON DELETE CASCADE），这里再查一次管理员还在
    const admin = this.#store.admins.get(row.adminId);
    if (admin === undefined) return undefined;
    this.#store.adminSessions.touch(hash, now);
    return { adminId: admin.id, username: admin.username, sessionHash: hash };
  }

  /** 作废这一个会话（退出）。 */
  destroy(sessionHash: string): void {
    this.#store.adminSessions.delete(sessionHash);
  }

  /** 作废这个管理员的其他会话（改密码）。 */
  destroyOthers(adminId: number, keepSessionHash: string): void {
    this.#store.adminSessions.deleteForAdmin(adminId, keepSessionHash);
  }
}

/** 登录成功时的 Set-Cookie。 */
export function sessionCookie(token: string): string {
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

/** 退出时清掉 cookie 的 Set-Cookie。 */
export function clearedSessionCookie(): string {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
