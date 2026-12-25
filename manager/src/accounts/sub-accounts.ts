// 子账号：建账号、登录、记住登录的凭据、换票据、退出、改密码，以及管理员停用、启用、重置密码
// （p2-manager design.md 决策 4、6、7；规格 sub-accounts）。HTTP 的部分在 client-api.ts 和 admin/api-sub-accounts.ts。
//
// - 记住登录的凭据是 `deepsea_rt_` 加 generateToken()，从签发起 REFRESH_TTL_MS（30 天）有效，不因使用延长。
//   refresh_tokens 只存整串的 SHA-256；原文只在登录和改密码的结果里。
// - 凭据检查（ticket、logout、changePassword 的 Bearer）：格式不对或查不到 bad_credentials；已作废 revoked；
//   过期 expired（先看作废再看过期）。子账号被停用时它的凭据全部作废，所以停用也是 revoked。
// - 登录：锁定中 → 423（不校验密码）；用户名不存在时拿假哈希照样算一遍 scrypt；不存在或密码不对 → bad_credentials 并计数；
//   密码对但已停用 → disabled（不计数、不清零，不签发）；成功清零。
// - 改密码依次查：锁定 → 旧密码不对（bad_credentials，计数）→ 新密码不合规（weak_password）→ 成功：换哈希，作废这个子账号
//   全部凭据和票据，签一个新凭据，调 onLoginsRevoked(id, 'password')（第 8 组接到网关，以 4003 断开）。
// - 登录和改密码在 scrypt 算完后、签发之前（同一个同步段，不再 await）重新查锁定，按 ID 重读账号行：
//   不在了 bad_credentials；哈希和算之前读的不同按密码不对处理并计数；停用 disabled（改密码时凭据已作废，回 revoked）。
//   改密码算完新哈希后再查一次凭据和哈希（第 1 轮审查 A1）。
// - 停用：标记停用，作废全部凭据和票据，调 onLoginsRevoked(id, 'disabled')（4001）。启用只清标记。
//   重置密码：换哈希，作废全部凭据和票据，调 onLoginsRevoked(id, 'password')（4003），不要求子账号再改。
// - 删除子账号在第 9 组（要先销毁 VM）。
// - 过期超过 7 天的 refresh_tokens 行由 pruneRefreshTokens 删掉，app.ts 每天调一次。
// 密码、凭据、票据都不进日志和结果里的错误。
import { DUMMY_PASSWORD_HASH, hashPassword, isValidPassword, isValidUsername, usernameKey, verifyPassword } from './password.ts';
import { BusyError } from './throttle.ts';
import type { LoginThrottle, ScryptGate } from './throttle.ts';
import { TICKET_TTL_MS } from './tickets.ts';
import type { TicketTable } from './tickets.ts';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import { UniqueError } from '../store/index.ts';
import type { Store, SubAccountRow } from '../store/index.ts';
import { generateToken, hashToken } from '../tokens.ts';

export const REFRESH_PREFIX = 'deepsea_rt_';
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 过期超过这么久的 refresh_tokens 行删掉。 */
export const REFRESH_PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** 登录审计里 clientVersion 留的长度。 */
export const CLIENT_VERSION_MAX = 64;

export type BearerError = 'bad_credentials' | 'expired' | 'revoked';

export type CreateResult =
  | { ok: true; account: SubAccountRow }
  | { ok: false; error: 'bad_username' | 'weak_password' | 'username_taken' | 'busy' };

export type LoginResult =
  | { ok: true; subAccountId: number; refreshToken: string; expiresAt: number }
  | { ok: false; error: 'bad_credentials' | 'disabled' | 'busy' }
  | { ok: false; error: 'locked'; retryAfterSec: number };

/** 握手时用掉一张票据的结果（DbDirectory 用）。reason 只进日志。 */
export type RedeemResult =
  | { ok: true; subAccountId: number; username: string }
  | { ok: false; reason: 'bad_token' | 'expired' | 'revoked' | 'disabled' };

export type TicketResult =
  | { ok: true; ticket: string; expiresInMs: number; vm: { name: string } | null }
  | { ok: false; error: BearerError };

export type LogoutResult = { ok: true } | { ok: false; error: 'bad_credentials' };

export type ChangePasswordResult =
  | { ok: true; refreshToken: string; expiresAt: number }
  | { ok: false; error: BearerError | 'weak_password' | 'busy' }
  /** 旧密码不对。HTTP 层回 403。 */
  | { ok: false; error: 'wrong_password' }
  | { ok: false; error: 'locked'; retryAfterSec: number };

export type AdminActionResult = { ok: true } | { ok: false; error: 'not_found' | 'weak_password' | 'busy' };

export type RemoveResult = { ok: true } | { ok: false; error: 'not_found' | 'confirm_mismatch' | 'destroy_failed' };

/** 一次登录尝试（审计用，第 12 组接上）。 */
export interface LoginAttempt {
  username: string;
  /** 用户名存在时有。 */
  subAccountId?: number;
  ok: boolean;
  /** 失败的原因（LoginResult 的 error）。 */
  error?: string;
  /** 这一次失败让账号进入锁定（之前已锁定、直接回 locked 的不算）。 */
  lockedNow?: boolean;
  remote?: string;
  /** 已截到 CLIENT_VERSION_MAX 个字符。 */
  clientVersion?: string;
}

export interface SubAccountEvents {
  /** 一个子账号的全部登录被作废：改密码、重置密码为 'password'，停用为 'disabled'。 */
  onLoginsRevoked?(subAccountId: number, reason: 'password' | 'disabled'): void;
  onLoginAttempt?(attempt: LoginAttempt): void;
  /** 用一个有效的记住登录凭据退出（审计）。 */
  onLogout?(e: { subAccountId: number; username: string; remote?: string; clientVersion?: string }): void;
}

export interface SubAccountDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  /** 子账号自己的一份，和管理员的分开。 */
  throttle: LoginThrottle;
  gate: ScryptGate;
  tickets: TicketTable;
  events?: SubAccountEvents;
  /** 算和校验密码哈希的函数，默认 password.ts 的；单元测试注入计数的。 */
  passwords?: { hash: (password: string) => Promise<string>; verify: (stored: string, password: string) => Promise<boolean> };
}

/** 列表里的一项。 */
export interface SubAccountSummary {
  id: number;
  username: string;
  disabled: boolean;
  createdAt: number;
  /** 最近一次登录成功的时间和来源地址，只在后台显示（p3b-vm-access 决策 8）。 */
  lastLoginAt: number | null;
  lastLoginIp: string | null;
  /** 分给它的未销毁的 VM。 */
  vm: { id: string; name: string } | null;
}

const REFRESH_PATTERN = /^deepsea_rt_[A-Za-z0-9_-]{43}$/;

type Gated<T> = { ok: true; value: T } | { ok: false };

export class SubAccountService {
  readonly #d: SubAccountDeps;
  readonly #hash: (password: string) => Promise<string>;
  readonly #verify: (stored: string, password: string) => Promise<boolean>;

  constructor(deps: SubAccountDeps) {
    this.#d = deps;
    this.#hash = deps.passwords?.hash ?? hashPassword;
    this.#verify = deps.passwords?.verify ?? verifyPassword;
  }

  /** 经 scrypt 队列执行；排队满时 ok 为 false（调用方回 busy）。 */
  async #gated<T>(fn: () => Promise<T>): Promise<Gated<T>> {
    try {
      return { ok: true, value: await this.#d.gate.run(fn) };
    } catch (err) {
      if (err instanceof BusyError) return { ok: false };
      throw err;
    }
  }

  /** 签一个记住登录的凭据，返回原文和过期时刻。 */
  #issueRefresh(subAccountId: number): { refreshToken: string; expiresAt: number } {
    const now = this.#d.clock.now();
    const refreshToken = `${REFRESH_PREFIX}${generateToken()}`;
    const expiresAt = now + REFRESH_TTL_MS;
    this.#d.store.refreshTokens.insert({ tokenHash: hashToken(refreshToken), subAccountId, issuedAt: now, expiresAt, revokedAt: null });
    return { refreshToken, expiresAt };
  }

  /** 作废这个子账号的全部登录（数据库里的凭据和内存里的票据），换密码时 passwordHash 一并写入。 */
  #revokeAll(id: number, passwordHash?: string): void {
    const { store, clock, tickets } = this.#d;
    store.transaction(() => {
      if (passwordHash !== undefined) store.subAccounts.setPassword(id, passwordHash);
      store.refreshTokens.revokeAllFor(id, clock.now());
    });
    tickets.revokeFor(id);
  }

  #vmOf(id: number): { id: string; name: string } | null {
    const vm = this.#d.store.vms.list().find((v) => v.assignedTo === id && v.state !== 'destroyed');
    return vm === undefined ? null : { id: vm.id, name: vm.name };
  }

  async create(username: string, password: string): Promise<CreateResult> {
    const { store, clock, logger } = this.#d;
    if (!isValidUsername(username)) return { ok: false, error: 'bad_username' };
    if (!isValidPassword(password)) return { ok: false, error: 'weak_password' };
    if (store.subAccounts.byUsername(username) !== undefined) return { ok: false, error: 'username_taken' };
    const h = await this.#gated(() => this.#hash(password));
    if (!h.ok) return { ok: false, error: 'busy' };
    let account: SubAccountRow;
    try {
      account = store.subAccounts.insert({ username, passwordHash: h.value, disabled: false, createdAt: clock.now() });
    } catch (err) {
      // 算哈希期间别人用同一个名字建了
      if (err instanceof UniqueError) return { ok: false, error: 'username_taken' };
      throw err;
    }
    logger.info('sub_account_created', { subAccountId: account.id });
    return { ok: true, account };
  }

  list(): SubAccountSummary[] {
    return this.#d.store.subAccounts
      .list()
      .map((a) => ({
        id: a.id,
        username: a.username,
        disabled: a.disabled,
        createdAt: a.createdAt,
        lastLoginAt: a.lastLoginAt,
        lastLoginIp: a.lastLoginIp,
        vm: this.#vmOf(a.id),
      }));
  }

  async login(username: string, password: string, meta: { remote?: string; clientVersion?: string } = {}): Promise<LoginResult> {
    const { store, throttle, logger, events } = this.#d;
    const attempt = (r: LoginResult, subAccountId?: number, lockedNow = false): LoginResult => {
      events?.onLoginAttempt?.({
        username,
        ...(subAccountId !== undefined ? { subAccountId } : {}),
        ok: r.ok,
        ...(r.ok ? {} : { error: r.error }),
        ...(lockedNow ? { lockedNow } : {}),
        ...(meta.remote !== undefined ? { remote: meta.remote } : {}),
        ...(meta.clientVersion !== undefined ? { clientVersion: meta.clientVersion.slice(0, CLIENT_VERSION_MAX) } : {}),
      });
      return r;
    };
    // 不合规的用户名不可能存在：照样跑一次 scrypt（耗时一样），但不占锁定表的位置
    const valid = isValidUsername(username);
    const key = usernameKey(username);
    if (valid) {
      const c = throttle.check(key);
      if (c.locked) return attempt({ ok: false, error: 'locked', retryAfterSec: c.retryAfterSec });
    }
    const row = valid ? store.subAccounts.byUsername(username) : undefined;
    const v = await this.#gated(() => this.#verify(row?.passwordHash ?? DUMMY_PASSWORD_HASH, password));
    if (!v.ok) return attempt({ ok: false, error: 'busy' }, row?.id);
    // scrypt 期间可能被锁定（同名的并发猜测）、重置密码、停用或删除：从这里到签发都是同步的，
    // 先重新查锁定，再按 ID 重读账号行，哈希变了按密码不对处理（第 1 轮审查 A1）
    if (valid) {
      const c = throttle.check(key);
      if (c.locked) return attempt({ ok: false, error: 'locked', retryAfterSec: c.retryAfterSec }, row?.id);
    }
    const now = row === undefined ? undefined : store.subAccounts.get(row.id);
    if (now === undefined || now.passwordHash !== row!.passwordHash || !v.value) {
      if (valid) {
        const f = throttle.fail(key);
        if (f.locked) {
          logger.warn('sub_account_login_locked', { username: key });
          return attempt({ ok: false, error: 'locked', retryAfterSec: f.retryAfterSec }, row?.id, true);
        }
      }
      return attempt({ ok: false, error: 'bad_credentials' }, row?.id);
    }
    if (now.disabled) return attempt({ ok: false, error: 'disabled' }, now.id);
    throttle.succeed(key);
    const grant = this.#issueRefresh(now.id);
    store.subAccounts.setLastLogin(now.id, this.#d.clock.now(), meta.remote ?? null);
    logger.info('sub_account_login', { subAccountId: now.id });
    return attempt({ ok: true, subAccountId: now.id, ...grant }, now.id);
  }

  /** 查 Bearer 里的记住登录凭据（不改任何东西）。 */
  checkRefresh(token: string): { ok: true; subAccountId: number; refreshHash: string } | { ok: false; error: BearerError } {
    if (!REFRESH_PATTERN.test(token)) return { ok: false, error: 'bad_credentials' };
    const refreshHash = hashToken(token);
    const row = this.#d.store.refreshTokens.get(refreshHash);
    if (row === undefined) return { ok: false, error: 'bad_credentials' };
    if (row.revokedAt !== null) return { ok: false, error: 'revoked' };
    if (this.#d.clock.now() >= row.expiresAt) return { ok: false, error: 'expired' };
    return { ok: true, subAccountId: row.subAccountId, refreshHash };
  }

  ticket(refreshToken: string): TicketResult {
    const c = this.checkRefresh(refreshToken);
    if (!c.ok) return c;
    const vm = this.#vmOf(c.subAccountId);
    const ticket = this.#d.tickets.issue(c.subAccountId, c.refreshHash);
    // 正在销毁（含上次没销毁成功）的 VM 已经连不上（握手回 409），票据里也当作没有（review.md 第 70 条）
    const usable = vm !== null && this.#d.store.vms.get(vm.id)?.destroying !== true;
    return { ok: true, ticket, expiresInMs: TICKET_TTL_MS, vm: usable ? { name: vm.name } : null };
  }

  /**
   * 握手时用掉一张票据（决策 4）：先从表里删掉，再查换它的记住登录凭据是否还有效、子账号是否启用。
   * 查不到（含用过的）bad_token，过期 expired，凭据已作废或过期 revoked，子账号停用或不在了 disabled。
   */
  redeemTicket(ticket: string): RedeemResult {
    const { store, clock, tickets } = this.#d;
    const t = tickets.take(ticket);
    if (!t.ok) return { ok: false, reason: t.reason === 'expired' ? 'expired' : 'bad_token' };
    const refresh = store.refreshTokens.get(t.entry.refreshHash);
    if (refresh === undefined || refresh.revokedAt !== null || clock.now() >= refresh.expiresAt) return { ok: false, reason: 'revoked' };
    const row = store.subAccounts.get(t.entry.subAccountId);
    if (row === undefined || row.disabled) return { ok: false, reason: 'disabled' };
    return { ok: true, subAccountId: row.id, username: row.username };
  }

  /** 作废这一个凭据。已作废、已过期的也回 ok；格式不对或查不到回 bad_credentials。 */
  logout(refreshToken: string, meta: { remote?: string; clientVersion?: string } = {}): LogoutResult {
    const c = this.checkRefresh(refreshToken);
    if (!c.ok && c.error === 'bad_credentials') return { ok: false, error: 'bad_credentials' };
    const hash = hashToken(refreshToken);
    const row = this.#d.store.refreshTokens.get(hash);
    if (row !== undefined && row.revokedAt === null) this.#d.store.refreshTokens.revoke(hash, this.#d.clock.now());
    if (c.ok) {
      const username = this.#d.store.subAccounts.get(c.subAccountId)?.username ?? String(c.subAccountId);
      this.#d.events?.onLogout?.({
        subAccountId: c.subAccountId,
        username,
        ...(meta.remote !== undefined ? { remote: meta.remote } : {}),
        ...(meta.clientVersion !== undefined ? { clientVersion: meta.clientVersion.slice(0, CLIENT_VERSION_MAX) } : {}),
      });
    }
    return { ok: true };
  }

  async changePassword(refreshToken: string, oldPassword: string, newPassword: string): Promise<ChangePasswordResult> {
    const { store, throttle, logger, events } = this.#d;
    const c = this.checkRefresh(refreshToken);
    if (!c.ok) return c;
    const row = store.subAccounts.get(c.subAccountId);
    if (row === undefined) return { ok: false, error: 'bad_credentials' };
    const key = usernameKey(row.username);
    const lock = throttle.check(key);
    if (lock.locked) return { ok: false, error: 'locked', retryAfterSec: lock.retryAfterSec };
    const v = await this.#gated(() => this.#verify(row.passwordHash, oldPassword));
    if (!v.ok) return { ok: false, error: 'busy' };
    // 和登录一样，scrypt 之后同步地重新查锁定和账号行（第 1 轮审查 A1）；凭据作废在算完新哈希后查
    const relock = throttle.check(key);
    if (relock.locked) return { ok: false, error: 'locked', retryAfterSec: relock.retryAfterSec };
    const now = store.subAccounts.get(row.id);
    if (now === undefined) return { ok: false, error: 'bad_credentials' };
    if (!v.value || now.passwordHash !== row.passwordHash) {
      const f = throttle.fail(key);
      return f.locked ? { ok: false, error: 'locked', retryAfterSec: f.retryAfterSec } : { ok: false, error: 'wrong_password' };
    }
    throttle.succeed(key);
    if (!isValidPassword(newPassword)) return { ok: false, error: 'weak_password' };
    const h = await this.#gated(() => this.#hash(newPassword));
    if (!h.ok) return { ok: false, error: 'busy' };
    // 算哈希期间这个凭据可能已被作废（停用、重置密码、退出），哈希也可能被换了：重新查一次，变了就不改
    const again = this.checkRefresh(refreshToken);
    if (!again.ok) return again;
    if (store.subAccounts.get(row.id)?.passwordHash !== row.passwordHash) return { ok: false, error: 'revoked' };
    this.#revokeAll(row.id, h.value);
    const grant = this.#issueRefresh(row.id);
    logger.info('sub_account_password_changed', { subAccountId: row.id });
    events?.onLoginsRevoked?.(row.id, 'password');
    return { ok: true, ...grant };
  }

  disable(id: number): AdminActionResult {
    const { store, logger, events } = this.#d;
    if (store.subAccounts.get(id) === undefined) return { ok: false, error: 'not_found' };
    store.transaction(() => store.subAccounts.setDisabled(id, true));
    this.#revokeAll(id);
    logger.info('sub_account_disabled', { subAccountId: id });
    events?.onLoginsRevoked?.(id, 'disabled');
    return { ok: true };
  }

  /**
   * 删除子账号（决策 7）：confirmName 不是它的用户名 → confirm_mismatch，什么都不做。否则：
   * 1. 停用并作废全部登录（onLoginsRevoked 'disabled'，网关以 4001 断开）；
   * 2. destroyVm 销毁它的 VM（没有 VM 时直接返回 true）；失败 → destroy_failed，子账号保持停用，可以重试删除；
   * 3. 删掉这一行（记住登录随之级联删除，VM 记录的 assigned_to 置空，assignedUsername 快照保留）。
   */
  async remove(id: number, confirmName: unknown, destroyVm: (subAccountId: number) => Promise<boolean>): Promise<RemoveResult> {
    const { store, logger } = this.#d;
    const row = store.subAccounts.get(id);
    if (row === undefined) return { ok: false, error: 'not_found' };
    if (typeof confirmName !== 'string' || confirmName !== row.username) return { ok: false, error: 'confirm_mismatch' };
    this.disable(id);
    if (!(await destroyVm(id))) {
      logger.warn('sub_account_delete_failed', { subAccountId: id, reason: 'destroy_failed' });
      return { ok: false, error: 'destroy_failed' };
    }
    if (store.subAccounts.get(id) !== undefined) store.subAccounts.delete(id);
    logger.info('sub_account_deleted', { subAccountId: id });
    return { ok: true };
  }

  enable(id: number): AdminActionResult {
    const { store, logger } = this.#d;
    if (store.subAccounts.get(id) === undefined) return { ok: false, error: 'not_found' };
    store.subAccounts.setDisabled(id, false);
    logger.info('sub_account_enabled', { subAccountId: id });
    return { ok: true };
  }

  async resetPassword(id: number, password: string): Promise<AdminActionResult> {
    const { store, logger, events } = this.#d;
    if (store.subAccounts.get(id) === undefined) return { ok: false, error: 'not_found' };
    if (!isValidPassword(password)) return { ok: false, error: 'weak_password' };
    const h = await this.#gated(() => this.#hash(password));
    if (!h.ok) return { ok: false, error: 'busy' };
    // 算哈希期间可能被删了
    if (store.subAccounts.get(id) === undefined) return { ok: false, error: 'not_found' };
    this.#revokeAll(id, h.value);
    logger.info('sub_account_password_reset', { subAccountId: id });
    events?.onLoginsRevoked?.(id, 'password');
    return { ok: true };
  }

  /** 删掉过期超过 REFRESH_PRUNE_AFTER_MS 的行，返回删掉的行数。 */
  pruneRefreshTokens(): number {
    return this.#d.store.refreshTokens.deleteExpired(this.#d.clock.now() - REFRESH_PRUNE_AFTER_MS);
  }
}
