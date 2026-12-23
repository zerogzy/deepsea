// VM 的生命周期：新建、分配、重启，每台 VM 的操作队列，内存里的分配关系（p2-manager design.md 决策 3、8；规格 vm-lifecycle）。
// 收回和删除在第 9 组，中转端连上后的状态转换和在线状态在第 8 组，创建超时和授权在第 11 组。
//
// - 每台 VM 的操作（create、restart、assign，以及以后的 destroy）排进它自己的队列，依次执行。队列空闲时新操作同步开始
//   （新建时 provider.create 在 201 返回之前就已被调用），排着的等前一个结束（成功或失败都算结束）。
// - 新建：
//   1. 校验参数：name 是 1 到 64 个字符（按码点）的字符串；cpuCount ≥ 1、memoryMiB ≥ 1024、diskGiB ≥ 16，都是安全整数。
//      按 name、cpuCount、memoryMiB、diskGiB 的顺序，第一个不合规的作为 field，回 bad_spec；
//   2. 名字和未销毁的 VM 重复 → name_taken；建 VM 的接口不可用（UnavailableProvider）→ no_provider，不建记录；
//   3. 生成 vmId（`vm-` 加 12 个小写十六进制字符）和接入凭据（`moor_at_` 加 generateToken()），插入 creating 的记录
//      （只有凭据的 SHA-256）；
//   4. 排进队列调 provider.create，把凭据原文交给它，之后不再持有。成功存 providerData；失败标 createFailed
//      'provider_error'，日志 vm_create_failed 只记 vmId 和错误的类型名。
// - 分配：在一个事务里依次检查（决策 8）：destroyed → create_failed → destroying → already_assigned / not_ready
//   → no_such_sub_account / sub_account_disabled → already_has_vm。通过后 state = assigned，记下 assignedTo、
//   assignedUsername（快照）、assignedAt，更新内存里的分配关系。
// - 重启：destroyed → 409 destroyed；createFailed → 409 create_failed；否则调 provider.restart，失败回 restart_failed
//   （日志只记错误的类型名）。不改状态。
// - 内存里的分配关系（vmId → 子账号 ID）启动时从库里读出，分配、销毁时同步更新；网关转发前的 ownsNow（第 8 组）查它。
import { randomBytes } from 'node:crypto';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import { UniqueError } from '../store/index.ts';
import type { Store, VmRow } from '../store/index.ts';
import { generateToken, hashToken } from '../tokens.ts';
import { UnavailableProvider } from './provider.ts';
import type { VmCreateSpec, VmProvider } from './provider.ts';

export const AGENT_TOKEN_PREFIX = 'moor_at_';
export const VM_NAME_MAX = 64;
export const MIN_CPU = 1;
export const MIN_MEMORY_MIB = 1024;
export const MIN_DISK_GIB = 16;

export interface NewVmSpec {
  name: unknown;
  cpuCount: unknown;
  memoryMiB: unknown;
  diskGiB: unknown;
}

export type SpecField = 'name' | 'cpuCount' | 'memoryMiB' | 'diskGiB';

export type CreateVmResult =
  | { ok: true; vm: VmRow }
  | { ok: false; error: 'bad_spec'; field: SpecField }
  | { ok: false; error: 'name_taken' | 'no_provider' };

export type AssignError =
  | 'not_found'
  | 'destroyed'
  | 'create_failed'
  | 'destroying'
  | 'already_assigned'
  | 'not_ready'
  | 'no_such_sub_account'
  | 'sub_account_disabled'
  | 'already_has_vm';

export type AssignResult = { ok: true; vm: VmRow } | { ok: false; error: AssignError };

export type RestartResult = { ok: true; vm: VmRow } | { ok: false; error: 'not_found' | 'destroyed' | 'create_failed' | 'restart_failed' };

export interface VmLifecycleDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  provider: VmProvider;
}

/** VM 是否可以新建：建 VM 的接口不是 UnavailableProvider。 */
export function providerAvailable(provider: VmProvider): boolean {
  return !(provider instanceof UnavailableProvider);
}

const isInt = (v: unknown, min: number): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;

/** 校验新建的参数，返回第一个不合规的字段；都合规时 undefined。 */
export function checkSpec(spec: NewVmSpec): SpecField | undefined {
  const { name } = spec;
  if (typeof name !== 'string') return 'name';
  const len = [...name].length;
  if (len < 1 || len > VM_NAME_MAX) return 'name';
  if (!isInt(spec.cpuCount, MIN_CPU)) return 'cpuCount';
  if (!isInt(spec.memoryMiB, MIN_MEMORY_MIB)) return 'memoryMiB';
  if (!isInt(spec.diskGiB, MIN_DISK_GIB)) return 'diskGiB';
  return undefined;
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

export class VmLifecycle {
  readonly #d: VmLifecycleDeps;
  /** 每台 VM 的队列：最后一个排进去的操作（已吞掉异常）。 */
  readonly #queues = new Map<string, Promise<void>>();
  /** 内存里的分配关系：vmId → 子账号 ID（只含未销毁的）。 */
  readonly #owners = new Map<string, number>();

  constructor(deps: VmLifecycleDeps) {
    this.#d = deps;
    for (const vm of deps.store.vms.list()) {
      if (vm.state !== 'destroyed' && vm.assignedTo !== null) this.#owners.set(vm.id, vm.assignedTo);
    }
  }

  /** 排进这台 VM 的队列。队列空闲时 fn 同步开始。 */
  #enqueue<T>(vmId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(vmId);
    const run = prev === undefined ? fn() : prev.then(fn);
    const tail = run.then(
      () => {},
      () => {},
    );
    this.#queues.set(vmId, tail);
    // 队列跑空后删掉，免得 Map 越来越大
    void tail.then(() => {
      if (this.#queues.get(vmId) === tail) this.#queues.delete(vmId);
    });
    return run;
  }

  #newVmId(): string {
    for (;;) {
      const id = `vm-${randomBytes(6).toString('hex')}`;
      if (this.#d.store.vms.get(id) === undefined) return id;
    }
  }

  create(spec: NewVmSpec): CreateVmResult {
    const { store, clock, logger, provider } = this.#d;
    const field = checkSpec(spec);
    if (field !== undefined) return { ok: false, error: 'bad_spec', field };
    const name = spec.name as string;
    if (store.vms.list().some((v) => v.state !== 'destroyed' && v.name === name)) return { ok: false, error: 'name_taken' };
    if (!providerAvailable(provider)) return { ok: false, error: 'no_provider' };
    const vmId = this.#newVmId();
    const agentToken = `${AGENT_TOKEN_PREFIX}${generateToken()}`;
    let vm: VmRow;
    try {
      vm = store.vms.insert({
        id: vmId,
        name,
        cpuCount: spec.cpuCount as number,
        memoryMib: spec.memoryMiB as number,
        diskGib: spec.diskGiB as number,
        state: 'creating',
        agentTokenHash: hashToken(agentToken),
        createdAt: clock.now(),
      });
    } catch (err) {
      if (err instanceof UniqueError) return { ok: false, error: 'name_taken' };
      throw err;
    }
    logger.info('vm_created', { vmId });
    const createSpec: VmCreateSpec = { vmId, cpuCount: vm.cpuCount, memoryMiB: vm.memoryMib, diskGiB: vm.diskGib, agentToken };
    void this.#enqueue(vmId, async () => {
      try {
        const { providerData } = await provider.create(createSpec);
        store.vms.update(vmId, { providerData });
      } catch (err) {
        store.vms.update(vmId, { createFailed: 'provider_error' });
        logger.warn('vm_create_failed', { vmId, errorName: errorName(err) });
      }
    });
    return { ok: true, vm };
  }

  assign(vmId: string, subAccountId: unknown): Promise<AssignResult> {
    return this.#enqueue(vmId, async (): Promise<AssignResult> => {
      const { store, clock, logger } = this.#d;
      const result = store.transaction((): AssignResult => {
        const vm = store.vms.get(vmId);
        if (vm === undefined) return { ok: false, error: 'not_found' };
        if (vm.state === 'destroyed') return { ok: false, error: 'destroyed' };
        if (vm.createFailed !== null) return { ok: false, error: 'create_failed' };
        if (vm.destroying) return { ok: false, error: 'destroying' };
        if (vm.state === 'assigned') return { ok: false, error: 'already_assigned' };
        if (vm.state !== 'ready') return { ok: false, error: 'not_ready' };
        const account = typeof subAccountId === 'number' ? store.subAccounts.get(subAccountId) : undefined;
        if (account === undefined) return { ok: false, error: 'no_such_sub_account' };
        if (account.disabled) return { ok: false, error: 'sub_account_disabled' };
        if (store.vms.list().some((v) => v.state !== 'destroyed' && v.assignedTo === account.id)) return { ok: false, error: 'already_has_vm' };
        try {
          store.vms.update(vmId, { state: 'assigned', assignedTo: account.id, assignedUsername: account.username, assignedAt: clock.now() });
        } catch (err) {
          // 部分唯一索引兜底：一个子账号只有一台未销毁的 VM
          if (err instanceof UniqueError) return { ok: false, error: 'already_has_vm' };
          throw err;
        }
        return { ok: true, vm: store.vms.get(vmId)! };
      });
      if (result.ok) {
        this.#owners.set(vmId, result.vm.assignedTo!);
        logger.info('vm_assigned', { vmId, subAccountId: result.vm.assignedTo });
      }
      return result;
    });
  }

  restart(vmId: string): Promise<RestartResult> {
    return this.#enqueue(vmId, async (): Promise<RestartResult> => {
      const { store, logger, provider } = this.#d;
      const vm = store.vms.get(vmId);
      if (vm === undefined) return { ok: false, error: 'not_found' };
      if (vm.state === 'destroyed') return { ok: false, error: 'destroyed' };
      if (vm.createFailed !== null) return { ok: false, error: 'create_failed' };
      try {
        await provider.restart(vmId, vm.providerData);
      } catch (err) {
        logger.warn('vm_restart_failed', { vmId, errorName: errorName(err) });
        return { ok: false, error: 'restart_failed' };
      }
      logger.info('vm_restarted', { vmId });
      return { ok: true, vm: store.vms.get(vmId)! };
    });
  }

  /** 这台 VM 此刻分给了谁（内存里的分配关系）。 */
  ownerOf(vmId: string): number | undefined {
    return this.#owners.get(vmId);
  }

  /** 等这台 VM 队列里已排的操作都结束（测试和关闭时用）。 */
  idle(vmId: string): Promise<void> {
    return this.#queues.get(vmId) ?? Promise.resolve();
  }
}
