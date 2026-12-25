// 后台的 Claude 授权（p2-manager design.md 决策 12，规格 claude-sign-in）：POST vms/:id/sign-in/{start,submit,cancel}
// 背后的逻辑。只给管理员用（后台会话），使用端发 agent.signIn.* 由网关回 UNKNOWN_METHOD。
//
// start：
//   1. VM 不存在 → 404 not_found；已销毁 → 409 destroyed；标了 createFailed → 409 create_failed；正在销毁 → 409 destroying；
//      中转端不在线 → 409 agent_offline；
//   2. 发 agent.signIn.start（等 75 秒）；
//   3. 收到的链接用 link-check.ts 再查一遍，不合格回 502 bad_link，并发 agent.signIn.cancel（不等结果）；
//   4. 回 200 {url, expiresAt, warning?}：expiresAt 是从现在起 10 分钟（中转端同样的期限），已分配的 VM 带
//      warning: 'assigned_vm'。
// submit {code}：
//   1. code 不是字符串、含空白或控制字符、超过 4096 个字符 → 400 bad_code；不含 `#` → 400 incomplete_code。都不发给中转端；
//   2. VM 的检查同 start；
//   3. 发 agent.signIn.submit（等 90 秒），结果按 resultError 映射；成功时 awaiting_auth 转为 ready、去掉 loginInvalid
//      （VmLifecycle.signedIn），再调 onSignedIn（第 12 组接健康信息和重复账号）。
// cancel：VM 不存在 404、已销毁 409、不在线 409 agent_offline；发 agent.signIn.cancel（等 10 秒）。
//
// 中转端的错误映射（决策 12 的表）：
//   SIGN_IN_FAILED reason 为 code_rejected、incomplete_code、not_started、timeout、cancelled → 409，error 同 reason；
//   reason 为 no_link → 502 no_link；reason 不认识或别的错误码 → 409 sign_in_failed（"授权失败"）；
//   中转端离线、连接断开 → 409 agent_offline；等不到回应 → 504 agent_timeout；结果不合格式 → 502 bad_agent_result。
//
// code 和链接都不进日志、数据库和错误信息：日志只记 vmId、管理员 ID 和结果类别。
import { MANAGER_METHOD_TIMEOUT_MS, MAX_SIGN_IN_CODE_LENGTH, parseSignInFailedData } from '@deepsea/protocol';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { AgentRequestResult, MgrMethod } from '../router.ts';
import type { Gateway } from '../gateway.ts';
import type { VmRow } from '../store/index.ts';
import { checkSignInLink } from './link-check.ts';

/** 授权的期限（和中转端的 LOGIN_TIMEOUT_MS 相同），用来给页面一个 expiresAt。 */
export const SIGN_IN_WINDOW_MS = 600_000;

export type SignInOutcome<T> = { ok: true; body: T } | { ok: false; status: number; error: string };

export interface SignInStartBody {
  url: string;
  /** ISO 时间。 */
  expiresAt: string;
  warning?: 'assigned_vm';
}

export interface SignInOpsDeps {
  get(vmId: string): VmRow | undefined;
  isOnline(vmId: string): boolean;
  /** 授权成功：awaiting_auth 转为 ready，去掉 loginInvalid（VmLifecycle.signedIn）。 */
  signedIn(vmId: string): void;
  /** 授权成功、状态改完之后调（第 12 组：取健康信息、查重复账号）。 */
  onSignedIn?: (vmId: string) => void;
  clock: Clock;
  logger: Logger;
}

const fail = (status: number, error: string): { ok: false; status: number; error: string } => ({ ok: false, status, error });

/** 含空白、控制字符或超过上限的 code（不会被送去中转端）。 */
function badCode(code: unknown): boolean {
  // eslint-disable-next-line no-control-regex
  return typeof code !== 'string' || code.length === 0 || code.length > MAX_SIGN_IN_CODE_LENGTH || /[\s\x00-\x1f\x7f-\x9f]/u.test(code);
}

/** 中转端的请求结果不成功时，后台回什么（见文件头）。 */
export function resultError(r: Exclude<AgentRequestResult<MgrMethod>, { ok: true }>): { ok: false; status: number; error: string } {
  if (r.error !== 'rpc') {
    if (r.error === 'agent_offline') return fail(409, 'agent_offline');
    if (r.error === 'timeout') return fail(504, 'agent_timeout');
    return fail(502, 'bad_agent_result');
  }
  if (r.rpc.code !== 'SIGN_IN_FAILED') return fail(409, 'sign_in_failed');
  const { reason } = parseSignInFailedData(r.rpc.data);
  if (reason === 'unknown') return fail(409, 'sign_in_failed');
  if (reason === 'no_link') return fail(502, 'no_link');
  return fail(409, reason);
}

export class SignInOps {
  readonly #d: SignInOpsDeps;
  #request: Gateway['requestAgent'] | undefined;

  constructor(deps: SignInOpsDeps) {
    this.#d = deps;
  }

  /** 接上网关（app 在网关起来后调）。 */
  attach(request: Gateway['requestAgent']): void {
    this.#request = request;
  }

  /** VM 能不能做授权操作：不能时给出错误。 */
  #check(vmId: string): { ok: false; status: number; error: string } | VmRow {
    const vm = this.#d.get(vmId);
    if (vm === undefined) return fail(404, 'not_found');
    if (vm.state === 'destroyed') return fail(409, 'destroyed');
    if (vm.createFailed !== null) return fail(409, 'create_failed');
    if (vm.destroying) return fail(409, 'destroying');
    if (!this.#d.isOnline(vmId) || this.#request === undefined) return fail(409, 'agent_offline');
    return vm;
  }

  async start(vmId: string, adminId: number): Promise<SignInOutcome<SignInStartBody>> {
    const vm = this.#check(vmId);
    if ('ok' in vm) return vm;
    const request = this.#request!;
    this.#d.logger.info('admin_sign_in_started', { vmId, by: adminId });
    const r = await request(vmId, 'agent.signIn.start', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.signIn.start'] });
    if (!r.ok) {
      const e = resultError(r);
      this.#d.logger.warn('admin_sign_in_failed', { vmId, step: 'start', error: e.error });
      return e;
    }
    if (!checkSignInLink(r.result.url)) {
      this.#d.logger.warn('admin_sign_in_failed', { vmId, step: 'start', error: 'bad_link' });
      void request(vmId, 'agent.signIn.cancel', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.signIn.cancel'] });
      return fail(502, 'bad_link');
    }
    const body: SignInStartBody = {
      url: r.result.url,
      expiresAt: new Date(this.#d.clock.now() + SIGN_IN_WINDOW_MS).toISOString(),
      ...(vm.state === 'assigned' ? { warning: 'assigned_vm' as const } : {}),
    };
    return { ok: true, body };
  }

  async submit(vmId: string, code: unknown, adminId: number): Promise<SignInOutcome<Record<string, never>>> {
    if (this.#d.get(vmId) === undefined) return fail(404, 'not_found');
    if (badCode(code)) return fail(400, 'bad_code');
    if (!(code as string).includes('#')) return fail(400, 'incomplete_code');
    const vm = this.#check(vmId);
    if ('ok' in vm) return vm;
    const r = await this.#request!(vmId, 'agent.signIn.submit', { code: code as string }, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.signIn.submit'] });
    if (!r.ok) {
      const e = resultError(r);
      this.#d.logger.warn('admin_sign_in_failed', { vmId, step: 'submit', error: e.error, by: adminId });
      return e;
    }
    this.#d.signedIn(vmId);
    this.#d.logger.info('admin_sign_in_succeeded', { vmId, by: adminId });
    this.#d.onSignedIn?.(vmId);
    return { ok: true, body: {} };
  }

  async cancel(vmId: string, adminId: number): Promise<SignInOutcome<Record<string, never>>> {
    const vm = this.#d.get(vmId);
    if (vm === undefined) return fail(404, 'not_found');
    if (vm.state === 'destroyed') return fail(409, 'destroyed');
    if (!this.#d.isOnline(vmId) || this.#request === undefined) return fail(409, 'agent_offline');
    const r = await this.#request(vmId, 'agent.signIn.cancel', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.signIn.cancel'] });
    if (!r.ok) return resultError(r);
    this.#d.logger.info('admin_sign_in_cancelled', { vmId, by: adminId });
    return { ok: true, body: {} };
  }
}
