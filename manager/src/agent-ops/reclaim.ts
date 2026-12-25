// 回收时长由管理端下发（p2-manager design.md 决策 7、9、15；规格 session-idle-reclaim「回收时长可以配置」）。
//
// - 中转端连上时，向它发 agent.setReclaim，值是后台设置里的 reclaim.idleMs、reclaim.unattendedMs；
// - 管理员改了这两项设置时，向所有在线的中转端各发一次；
// - 失败（中转端回错误、不在线、超时）只记日志 reclaim_push_failed，不重试：下次连上时会再发。
//   成功记 reclaim_pushed。日志只有 vmId、两个时长和结果类别。
import { MANAGER_METHOD_TIMEOUT_MS } from '@deepsea/protocol';
import type { Gateway } from '../gateway.ts';
import type { Logger } from '../log.ts';

export interface ReclaimValues {
  idleMs: number;
  unattendedMs: number;
}

export interface ReclaimPusherDeps {
  /** 当前的两项设置。 */
  values: () => ReclaimValues;
  /** 此刻在线的中转端（VM ID）。 */
  online: () => string[];
  logger: Logger;
}

export class ReclaimPusher {
  readonly #d: ReclaimPusherDeps;
  #request: Gateway['requestAgent'] | undefined;

  constructor(deps: ReclaimPusherDeps) {
    this.#d = deps;
  }

  /** 接上网关（app 在网关起来后调）。 */
  attach(request: Gateway['requestAgent']): void {
    this.#request = request;
  }

  /** 向一台中转端下发当前的回收时长。 */
  async pushTo(vmId: string): Promise<void> {
    const request = this.#request;
    if (request === undefined) return;
    const v = this.#d.values();
    const params = { idleMs: v.idleMs, unattendedMs: v.unattendedMs };
    const r = await request(vmId, 'agent.setReclaim', params, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.setReclaim'] });
    if (r.ok) this.#d.logger.info('reclaim_pushed', { vmId, ...params });
    else this.#d.logger.warn('reclaim_push_failed', { vmId, ...params, error: r.error === 'rpc' ? r.rpc.code : r.error });
  }

  /** 向所有在线的中转端下发（设置改了时）。 */
  pushAll(): Promise<void> {
    return Promise.all(this.#d.online().map((id) => this.pushTo(id))).then(() => {});
  }
}
