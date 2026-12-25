// 连接票据（p2-manager design.md 决策 4；规格 sub-accounts「连接票据」）。
//
// - 票据是 `deepsea_tk_` 加 generateToken()，60 秒有效，只能用一次。只在内存里：哈希 → {subAccountId, refreshHash, expiresAt}，
//   管理端重启就全部作废。
// - take 在握手时调（第 8 组的 DbDirectory）：先从表里删掉，再看过没过期，所以无论握手成不成功都只能用一次。
//   调用方再查 refreshHash 对应的记住登录凭据是否还有效、子账号是否启用。
// - 作废一个子账号的全部登录（改密码、停用、重置密码、删除）时，revokeFor 删掉它的票据。
// - 每个子账号最多留 MAX_TICKETS_PER_ACCOUNT 张没用的票据，再签时删掉它最早的那张；过期的在签新票据时顺手清掉。
//   免得拿着有效凭据反复换票据把内存占满。
import type { Clock } from '../clock.ts';
import { generateToken, hashToken } from '../tokens.ts';

export const TICKET_PREFIX = 'deepsea_tk_';
export const TICKET_TTL_MS = 60_000;
export const MAX_TICKETS_PER_ACCOUNT = 16;

export interface TicketEntry {
  subAccountId: number;
  /** 换这张票据用的记住登录凭据的 SHA-256。 */
  refreshHash: string;
  expiresAt: number;
}

export type TakeResult = { ok: true; entry: TicketEntry } | { ok: false; reason: 'unknown' | 'expired' };

const TICKET_PATTERN = /^deepsea_tk_[A-Za-z0-9_-]{43}$/;

export class TicketTable {
  readonly #clock: Clock;
  /** 哈希 → 票据。有效期相同，所以 Map 的顺序就是到期的先后。 */
  readonly #byHash = new Map<string, TicketEntry>();
  /** 子账号 ID → 它的票据哈希（按签发先后）。 */
  readonly #byAccount = new Map<number, string[]>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  #remove(hash: string): TicketEntry | undefined {
    const e = this.#byHash.get(hash);
    if (e === undefined) return undefined;
    this.#byHash.delete(hash);
    const list = this.#byAccount.get(e.subAccountId);
    if (list !== undefined) {
      const i = list.indexOf(hash);
      if (i >= 0) list.splice(i, 1);
      if (list.length === 0) this.#byAccount.delete(e.subAccountId);
    }
    return e;
  }

  /** 从最早的开始删掉已过期的。 */
  #sweep(now: number): void {
    for (const [hash, e] of this.#byHash) {
      if (e.expiresAt > now) break;
      this.#remove(hash);
    }
  }

  /** 签一张票据，返回原文。 */
  issue(subAccountId: number, refreshHash: string): string {
    const now = this.#clock.now();
    this.#sweep(now);
    const own = this.#byAccount.get(subAccountId);
    while (own !== undefined && own.length >= MAX_TICKETS_PER_ACCOUNT) this.#remove(own[0]!);
    const ticket = `${TICKET_PREFIX}${generateToken()}`;
    const hash = hashToken(ticket);
    this.#byHash.set(hash, { subAccountId, refreshHash, expiresAt: now + TICKET_TTL_MS });
    const list = this.#byAccount.get(subAccountId);
    if (list === undefined) this.#byAccount.set(subAccountId, [hash]);
    else list.push(hash);
    return ticket;
  }

  /** 用掉一张票据：先删掉，再判断过期。格式不对、没有（含用过的）回 unknown。 */
  take(ticket: string): TakeResult {
    if (!TICKET_PATTERN.test(ticket)) return { ok: false, reason: 'unknown' };
    const entry = this.#remove(hashToken(ticket));
    if (entry === undefined) return { ok: false, reason: 'unknown' };
    if (this.#clock.now() >= entry.expiresAt) return { ok: false, reason: 'expired' };
    return { ok: true, entry };
  }

  /** 删掉这个子账号的全部票据。 */
  revokeFor(subAccountId: number): void {
    for (const hash of [...(this.#byAccount.get(subAccountId) ?? [])]) this.#remove(hash);
  }

  /** 表里的票据数（测试用）。 */
  get size(): number {
    return this.#byHash.size;
  }
}
