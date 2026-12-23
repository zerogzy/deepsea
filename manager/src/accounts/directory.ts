// 数据库模式的 Directory（p2-manager design.md 决策 3、4、5）：中转端用 VM 的接入凭据，使用端用连接票据。
//
// - authenticateAgent：按接入凭据的哈希查内存缓存（哈希 → vmId），只认未销毁、凭据哈希还在的 VM。
// - authenticateClient：
//   1. 票据从表里删掉（无论后面成不成功都只能用一次），查不到 401 bad_token，过期 401 expired；
//   2. 换这张票据的记住登录凭据已作废或过期 401 revoked，子账号已停用或不在了 401 disabled；
//   3. 子账号此刻没有分到 VM 409 no_vm；
//   4. 成功：identity 是 `sub:<子账号 ID>`，label 是用户名，agentId 是它的 VM。
// - ownsNow：查内存里的分配关系（VmLifecycle.ownerOf）。
import type { AgentIdentity, ClientAuthResult, Directory } from '../directory.ts';
import type { SubAccountService } from './sub-accounts.ts';
import type { VmLifecycle } from '../vm/lifecycle.ts';

export function subIdentity(subAccountId: number): string {
  return `sub:${subAccountId}`;
}

export interface DbDirectoryDeps {
  accounts: Pick<SubAccountService, 'redeemTicket'>;
  vms: Pick<VmLifecycle, 'authenticateAgent' | 'vmOf' | 'ownerOf'>;
}

export class DbDirectory implements Directory {
  readonly #d: DbDirectoryDeps;

  constructor(deps: DbDirectoryDeps) {
    this.#d = deps;
  }

  authenticateAgent(bearer: string): AgentIdentity | null {
    return this.#d.vms.authenticateAgent(bearer);
  }

  authenticateClient(bearer: string): ClientAuthResult {
    const r = this.#d.accounts.redeemTicket(bearer);
    if (!r.ok) return { ok: false, status: 401, reason: r.reason };
    const vmId = this.#d.vms.vmOf(r.subAccountId);
    if (vmId === undefined) return { ok: false, status: 409, reason: 'no_vm' };
    return { ok: true, identity: subIdentity(r.subAccountId), label: r.username, agentId: vmId };
  }

  ownsNow(identity: string, agentId: string): boolean {
    const owner = this.#d.vms.ownerOf(agentId);
    return owner !== undefined && subIdentity(owner) === identity;
  }
}
