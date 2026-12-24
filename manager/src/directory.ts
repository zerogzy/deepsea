// 网关查身份的接口（p2-manager design.md 决策 5）和配置文件模式的实现。
//
// 网关不直接读 token 表，握手和转发前都经 Directory 查：
// - authenticateAgent：中转端握手的 Bearer 原文 → 这台中转端，无效时为 null；
// - authenticateClient：使用端握手的 Bearer 原文 → 身份和绑定的中转端，或 401 / 409。票据模式下这一步就作废票据，
//   之后的检查（连接数 429）失败，票据也已经用掉了；
// - ownsNow：转发使用端的每个请求前调，这个身份此刻是否仍拥有这台中转端。
//
// identity 是限速、连接数和断开的单位：配置文件模式下 `cfg:<客户端名>`，数据库模式下 `sub:<子账号 ID>`（accounts/directory.ts）。
// label 只用于日志（客户端名、子账号用户名、VM 名），不参与判断。
// 失败时的 reason 只是类别，记进日志，不含凭据。
import type { ManagerConfig } from './config.ts';
import { findTokenIndex } from './tokens.ts';

export interface AgentIdentity {
  agentId: string;
  label: string;
}

/** 握手失败的类别（只进日志）。 */
export type AuthFailReason = 'bad_token' | 'expired' | 'revoked' | 'disabled' | 'no_vm';

export type ClientAuthResult =
  | { ok: true; identity: string; label: string; agentId: string }
  | { ok: false; status: 401 | 409; reason: AuthFailReason };

export interface Directory {
  /** 中转端握手：Bearer 原文 → 这台中转端，凭据无效时为 null。 */
  authenticateAgent(bearer: string): AgentIdentity | null;
  /** 使用端握手：票据模式下会作废这张票据。 */
  authenticateClient(bearer: string): ClientAuthResult;
  /** 转发每个请求前调：这个身份此刻是否仍拥有这台中转端。 */
  ownsNow(identity: string, agentId: string): boolean;
}

/** 配置文件模式的身份。 */
export function configIdentity(clientName: string): string {
  return `cfg:${clientName}`;
}

/** 配置文件模式：查配置里的 token 哈希（固定时间比较），配置里的那一对总是拥有。 */
export class ConfigDirectory implements Directory {
  readonly #config: Pick<ManagerConfig, 'agents' | 'clients'>;

  constructor(config: Pick<ManagerConfig, 'agents' | 'clients'>) {
    this.#config = config;
  }

  authenticateAgent(bearer: string): AgentIdentity | null {
    const agents = this.#config.agents;
    const i = findTokenIndex(bearer, agents.map((a) => a.tokenSha256));
    return i < 0 ? null : { agentId: agents[i]!.id, label: agents[i]!.id };
  }

  authenticateClient(bearer: string): ClientAuthResult {
    const clients = this.#config.clients;
    const i = findTokenIndex(bearer, clients.map((c) => c.tokenSha256));
    if (i < 0) return { ok: false, status: 401, reason: 'bad_token' };
    const c = clients[i]!;
    return { ok: true, identity: configIdentity(c.name), label: c.name, agentId: c.agentId };
  }

  ownsNow(identity: string, agentId: string): boolean {
    return this.#config.clients.some((c) => configIdentity(c.name) === identity && c.agentId === agentId);
  }
}
