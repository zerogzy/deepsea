// VM 的生命周期：新建、分配、重启，每台 VM 的操作队列，内存里的分配关系（p2-manager design.md 决策 3、8；规格 vm-lifecycle）。
//
// - 每台 VM 的操作（create、restart、assign、destroy、ejectSeed）排进它自己的队列，依次执行。队列空闲时新操作同步开始
//   （新建时 provider.create 在 201 返回之前就已被调用），排着的等前一个结束（成功或失败都算结束）。
// - 新建：
//   1. 校验参数：name 是 1 到 64 个字符（按码点）的字符串；cpuCount ≥ 1、memoryMiB ≥ 1024、diskGiB ≥ 16，都是安全整数。
//      按 name、cpuCount、memoryMiB、diskGiB 的顺序，第一个不合规的作为 field，回 bad_spec；再交给 provider.validateSpec
//      （有的话，p3b-vm-access 决策 2：Hyper-V 建不出来的规格），不合规也回 bad_spec 和它给的 field；
//   2. 名字和未销毁的 VM 重复 → name_taken；建 VM 的接口不可用（UnavailableProvider）→ no_provider；provider.readiness()
//      不是 ok（决策 3：镜像或网络没就绪）→ 它给的 error。这几种都不建记录、不调 provider.create；
//   3. 生成 vmId（`vm-` 加 12 个小写十六进制字符）和接入凭据（`deepsea_at_` 加 generateToken()），插入 creating 的记录
//      （只有凭据的 SHA-256）；
//   4. 排进队列调 provider.create，把凭据原文交给它，之后不再持有。成功存 providerData；失败标 createFailed
//      'provider_error'，日志 vm_create_failed 只记 vmId 和错误的类型名。
// - 分配：在一个事务里依次检查（决策 8）：destroyed → create_failed → destroying → already_assigned / not_ready
//   → no_such_sub_account / sub_account_disabled → already_has_vm。通过后 state = assigned，记下 assignedTo、
//   assignedUsername（快照）、assignedAt，更新内存里的分配关系。
// - 重启：destroyed → 409 destroyed；createFailed → 409 create_failed；否则调 provider.restart，失败回 restart_failed
//   （日志只记错误的类型名）。不改状态。
// - 内存里的分配关系（vmId → 子账号 ID）启动时从库里读出（已销毁、正在销毁的不读），分配、销毁时同步更新；
//   网关转发前的 ownsNow 查它。
//   接入凭据也有一份内存缓存（哈希 → vmId），中转端握手时查，命中后再对一遍库里的行（哈希清空、已销毁的不认）。
// - 中转端连上（网关的 agentEvents）：creating 且没标 createFailed 的转为 awaiting_auth；seed 没弹出的排进队列
//   （在 create 之后）调 ejectSeed，成功置 seed_ejected，失败记 eject_seed_failed、下次连上再试。标了 createFailed 的
//   接受连接，状态、标记都不变，也不弹 seed。
// - 创建超时（决策 8）：新建时用时钟定 CREATE_TIMEOUT_MS 的计时器，启动时对还在 creating、没标 createFailed 的按
//   created_at 补算剩下的时间；到时还在 creating（中转端没连上过）就标 createFailed = timeout。中转端连上时取消。
// - Claude 授权成功（signedIn）：awaiting_auth 转为 ready，去掉 loginInvalid（agent-ops/sign-in.ts 调）。
// - 收回和删除（destroy）：步骤见 #destroy 的注释（决策 8）。网关由 app 用 attachAgents 接上。
// - 在线状态只在内存里；last_seen_at 在内存里随收到的帧更新，有在线的中转端时每 LAST_SEEN_FLUSH_MS 和断开时写回。
import { randomBytes } from 'node:crypto';
import { MANAGER_METHOD_TIMEOUT_MS, WS_CLOSE_CODES } from '@deepsea/protocol';
import type { AuditSink } from '../audit/index.ts';
import type { Clock, TimerHandle } from '../clock.ts';
import type { Gateway } from '../gateway.ts';
import type { Logger } from '../log.ts';
import { UniqueError } from '../store/index.ts';
import type { Store, VmRow } from '../store/index.ts';
import { generateToken, hashToken } from '../tokens.ts';
import { UnavailableProvider } from './provider.ts';
import type { NotReadyError } from './provider.ts';
import type { VmCreateSpec, VmProvider } from './provider.ts';

export const AGENT_TOKEN_PREFIX = 'deepsea_at_';
/** 接入凭据的格式：前缀加 generateToken() 的 43 个 base64url 字符（rename-to-deepsea 决策 10）。 */
const AGENT_TOKEN_PATTERN = /^deepsea_at_[A-Za-z0-9_-]{43}$/;
export const VM_NAME_MAX = 64;
/** 内存里的 last_seen_at 每隔这么久写回数据库（决策 8）。 */
export const LAST_SEEN_FLUSH_MS = 60_000;
/** 新建后多久中转端还没连上，就标 createFailed = timeout（决策 8）。 */
export const CREATE_TIMEOUT_MS = 15 * 60_000;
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
  | { ok: false; error: 'name_taken' | 'no_provider' | NotReadyError };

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

export type DestroyResult = { ok: true; vm: VmRow } | { ok: false; error: 'not_found' | 'confirm_mismatch' | 'destroyed' | 'destroy_failed' };

/** 销毁时要用到的网关操作（app 在网关起来后用 attachAgents 接上；没接上时当作中转端都不在线）。 */
export type AgentLink = Pick<Gateway, 'disconnectAgentClients' | 'disconnectAgent' | 'requestAgent'>;

export interface VmLifecycleDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  provider: VmProvider;
  /** 收回每一步的结果记进管理审计（action vm.destroy_step，操作者为 null；决策 8）。 */
  audit?: AuditSink;
  /** 销毁成功之后调（app 接到 HealthPoller.recomputeDuplicates，重算重复账号；第 1 轮审查 B11）。 */
  onDestroyed?: (vmId: string) => void;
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
  /** 内存里的接入凭据：哈希 → vmId（只含未销毁、哈希还在的）。 */
  readonly #agentTokens = new Map<string, string>();
  /** 中转端在线的 VM。 */
  readonly #online = new Set<string>();
  /** 在线 VM 最后一次收到数据的时间（管理端时钟），定时和断开时写回 last_seen_at。 */
  readonly #lastSeen = new Map<string, number>();
  /** 已排进队列、还没结束的 ejectSeed。 */
  readonly #ejecting = new Set<string>();
  #flushTimer: TimerHandle | undefined;
  #agents: AgentLink | undefined;
  /** 创建超时的计时器（还在 creating 的 VM）。 */
  readonly #createTimers = new Map<string, TimerHandle>();

  constructor(deps: VmLifecycleDeps) {
    this.#d = deps;
    for (const vm of deps.store.vms.list()) {
      // 上次标了 destroying、没销毁完就停了的 VM：不恢复分配关系和接入凭据缓存，中转端连不上、使用端换不到它，
      // 等管理员重试收回（按中转端不在线处理，第 1 轮审查 B2）
      if (vm.state === 'destroyed' || vm.destroying) continue;
      if (vm.assignedTo !== null) this.#owners.set(vm.id, vm.assignedTo);
      if (vm.agentTokenHash !== null) this.#agentTokens.set(vm.agentTokenHash, vm.id);
      // 创建超时（决策 8）：启动时对还在 creating（没连上过）、没标 createFailed 的，按 created_at 补算剩下的时间
      if (vm.state === 'creating' && vm.createFailed === null) {
        this.#armCreateTimeout(vm.id, Math.max(0, vm.createdAt + CREATE_TIMEOUT_MS - deps.clock.now()));
      }
    }
  }

  /** ms 后还在 creating、没标 createFailed、没在销毁、不在线的，标 createFailed = timeout。 */
  #armCreateTimeout(vmId: string, ms: number): void {
    const timer = this.#d.clock.setTimeout(() => {
      this.#createTimers.delete(vmId);
      const vm = this.#d.store.vms.get(vmId);
      if (vm === undefined || vm.state !== 'creating' || vm.createFailed !== null || vm.destroying || this.#online.has(vmId)) return;
      this.#d.store.vms.update(vmId, { createFailed: 'timeout' });
      this.#d.logger.warn('vm_create_timeout', { vmId });
    }, ms);
    this.#createTimers.set(vmId, timer);
  }

  #clearCreateTimeout(vmId: string): void {
    const t = this.#createTimers.get(vmId);
    if (t === undefined) return;
    this.#d.clock.clearTimeout(t);
    this.#createTimers.delete(vmId);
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
    const hvField = provider.validateSpec?.({ cpuCount: spec.cpuCount as number, memoryMiB: spec.memoryMiB as number, diskGiB: spec.diskGiB as number });
    if (hvField != null) return { ok: false, error: 'bad_spec', field: hvField.field };
    const name = spec.name as string;
    if (store.vms.list().some((v) => v.state !== 'destroyed' && v.name === name)) return { ok: false, error: 'name_taken' };
    if (!providerAvailable(provider)) return { ok: false, error: 'no_provider' };
    const ready = provider.readiness?.() ?? { ok: true };
    if (!ready.ok) return { ok: false, error: ready.error };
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
    this.#agentTokens.set(vm.agentTokenHash!, vmId);
    logger.info('vm_created', { vmId });
    this.#armCreateTimeout(vmId, CREATE_TIMEOUT_MS);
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

  /** 接上网关（销毁时断开连接、发 agent.logout 用）。 */
  attachAgents(link: AgentLink): void {
    this.#agents = link;
  }

  /**
   * 收回或删除（决策 8，`POST vms/:id/destroy {confirmName}`）：confirmName 和 VM 的名字不同 → confirm_mismatch，
   * 什么都不做；其余见 #destroy。
   */
  destroy(vmId: string, confirmName: unknown): Promise<DestroyResult> {
    const vm = this.#d.store.vms.get(vmId);
    if (vm === undefined) return Promise.resolve({ ok: false, error: 'not_found' });
    if (typeof confirmName !== 'string' || confirmName !== vm.name) return Promise.resolve({ ok: false, error: 'confirm_mismatch' });
    return this.#enqueue(vmId, () => this.#destroy(vmId));
  }

  /** 这个子账号未销毁的 VM（按数据库，含 destroying 的；删除子账号时用，内存的分配关系里已经没有 destroying 的）。 */
  liveVmOf(subAccountId: number): string | undefined {
    return this.#d.store.vms.list().find((v) => v.state !== 'destroyed' && v.assignedTo === subAccountId)?.id;
  }

  /** 删除子账号时销毁它的 VM：不核对名字，其余同 destroy。 */
  destroyForDeletion(vmId: string): Promise<DestroyResult> {
    return this.#enqueue(vmId, () => this.#destroy(vmId));
  }

  /**
   * 销毁的步骤（决策 8），每一步记日志：
   * 1. 已销毁 → destroyed；
   * 2. 持久化 destroying，从内存的分配关系里去掉（之后 ownsNow 为假）；
   * 3. 以 4002 断开连着这台 VM 的使用端连接；
   * 4. 中转端在线时发 agent.logout，最多等 MANAGER_METHOD_TIMEOUT_MS；失败、超时都继续；不在线跳过；
   * 5. 清空接入凭据的哈希并持久化（内存缓存也去掉），再断开中转端（之后它重连握手回 401）；
   * 6. 调 provider.destroy（没有 providerData 也调，接口幂等）；
   * 7. 成功：destroyed、destroying 清掉、记 destroyedAt，这台 VM 的未处理告警标为已处理（同一个事务），再调 onDestroyed（抛错只记日志）；失败：保持 destroying，回 destroy_failed。
   * 重试时凭据哈希已空，第 3 到 5 步跳过，直接到第 6 步。
   */
  async #destroy(vmId: string): Promise<DestroyResult> {
    const { store, clock, logger, provider } = this.#d;
    const vm = store.vms.get(vmId);
    if (vm === undefined) return { ok: false, error: 'not_found' };
    if (vm.state === 'destroyed') return { ok: false, error: 'destroyed' };
    const step = (name: string, outcome: string, detail: Record<string, unknown> = {}): void => {
      this.#d.audit?.admin({
        actor: null,
        action: 'vm.destroy_step',
        target: { type: 'vm', id: vmId, name: vm.name },
        vmId,
        detail: { step: name, ...detail },
        outcome,
      });
    };
    if (!vm.destroying) store.vms.update(vmId, { destroying: true });
    this.#owners.delete(vmId);
    logger.info('vm_destroying', { vmId });
    step('mark_destroying', 'ok');
    if (vm.agentTokenHash !== null) {
      const agents = this.#agents;
      const kicked = agents?.disconnectAgentClients(vmId, WS_CLOSE_CODES.vmReclaimed) ?? 0;
      logger.info('vm_destroy_clients_closed', { vmId, count: kicked });
      step('close_clients', 'ok', { count: kicked });
      if (agents !== undefined && this.isOnline(vmId)) {
        const r = await agents.requestAgent(vmId, 'agent.logout', {}, { timeoutMs: MANAGER_METHOD_TIMEOUT_MS['agent.logout'] });
        const outcome = r.ok ? 'ok' : r.error === 'rpc' ? r.rpc.code : r.error;
        (r.ok ? logger.info : logger.warn).call(logger, 'vm_destroy_logout', { vmId, outcome });
        step('logout', outcome);
      } else {
        logger.info('vm_destroy_logout', { vmId, outcome: 'skipped_offline' });
        step('logout', 'skipped_offline');
      }
      store.vms.update(vmId, { agentTokenHash: null });
      this.#agentTokens.delete(vm.agentTokenHash);
      const was = agents?.disconnectAgent(vmId) ?? false;
      logger.info('vm_destroy_token_revoked', { vmId, agentWasOnline: was });
      step('revoke_token', 'ok', { agentWasOnline: was });
    }
    try {
      await provider.destroy(vmId, store.vms.get(vmId)!.providerData);
    } catch (err) {
      logger.warn('vm_destroy_failed', { vmId, errorName: errorName(err) });
      step('provider_destroy', 'destroy_failed', { errorName: errorName(err) });
      return { ok: false, error: 'destroy_failed' };
    }
    step('provider_destroy', 'ok');
    const at = clock.now();
    store.transaction(() => {
      store.vms.update(vmId, { state: 'destroyed', destroying: false, destroyedAt: at });
      store.alerts.resolveForVm(vmId, at);
    });
    logger.info('vm_destroyed', { vmId });
    try {
      this.#d.onDestroyed?.(vmId);
    } catch (err) {
      logger.error('vm_on_destroyed_failed', { vmId, errorName: errorName(err) });
    }
    return { ok: true, vm: store.vms.get(vmId)! };
  }

  /** 这台 VM 此刻分给了谁（内存里的分配关系）。 */
  ownerOf(vmId: string): number | undefined {
    return this.#owners.get(vmId);
  }

  /** 这个子账号此刻分到的 VM（内存里的分配关系），没有时 undefined。 */
  vmOf(subAccountId: number): string | undefined {
    for (const [vmId, owner] of this.#owners) if (owner === subAccountId) return vmId;
    return undefined;
  }

  /**
   * 中转端握手：按接入凭据原文查未销毁、凭据哈希还在的 VM（内存缓存：哈希 → vmId）。
   * 缓存命中后再对一遍数据库里的行：销毁时清空了哈希的、已销毁的都不认。
   * 格式不对的（含旧前缀的）先拒，不求哈希、不查缓存：改名前的数据目录里登记过的旧前缀凭据也不认（rename-to-deepsea 决策 10）。
   */
  authenticateAgent(bearer: string): { agentId: string; label: string } | null {
    if (!AGENT_TOKEN_PATTERN.test(bearer)) return null;
    const hash = hashToken(bearer);
    const vmId = this.#agentTokens.get(hash);
    if (vmId === undefined) return null;
    const vm = this.#d.store.vms.get(vmId);
    if (vm === undefined || vm.state === 'destroyed' || vm.agentTokenHash !== hash) {
      this.#agentTokens.delete(hash);
      return null;
    }
    return { agentId: vm.id, label: vm.name };
  }

  /**
   * 只从内存的分配关系里去掉这台 VM，不改数据库、不断开连接（之后 ownsNow 为假）。
   * 收回的第 2 步用它（第 9 组）；测试用它模拟"分配关系改了、断开的通知还没执行"。
   */
  dropOwner(vmId: string): void {
    this.#owners.delete(vmId);
  }

  /**
   * 中转端连上（决策 8）：creating 且没标 createFailed 的转为 awaiting_auth；seed_ejected 为 0 时排进队列调 ejectSeed，
   * 成功后置 1，失败记 eject_seed_failed、下次连上再试。标了 createFailed 的接受连接，状态和标记都不变，也不弹 seed。
   * 置为在线。
   */
  agentConnected(vmId: string): void {
    const { store, clock, logger, provider } = this.#d;
    this.#online.add(vmId);
    this.#lastSeen.set(vmId, clock.now());
    this.#armFlush();
    this.#clearCreateTimeout(vmId);
    const vm = store.vms.get(vmId);
    if (vm === undefined || vm.state === 'destroyed' || vm.createFailed !== null) return;
    if (vm.state === 'creating') {
      store.vms.update(vmId, { state: 'awaiting_auth' });
      logger.info('vm_agent_first_connected', { vmId });
    }
    if (vm.seedEjected || this.#ejecting.has(vmId)) return;
    this.#ejecting.add(vmId);
    // 排在 create 之后：create 还没回来时 providerData 还没有
    void this.#enqueue(vmId, async () => {
      try {
        const row = store.vms.get(vmId);
        if (row === undefined || row.state === 'destroyed' || row.seedEjected) return;
        await provider.ejectSeed(vmId, row.providerData);
        store.vms.update(vmId, { seedEjected: true });
        logger.info('seed_ejected', { vmId });
      } catch (err) {
        logger.warn('eject_seed_failed', { vmId, errorName: errorName(err) });
      } finally {
        this.#ejecting.delete(vmId);
      }
    });
  }

  /** 中转端断开：清掉在线，把内存里的 last_seen_at 写回数据库。 */
  agentDisconnected(vmId: string): void {
    this.#online.delete(vmId);
    this.#flushOne(vmId);
    this.#lastSeen.delete(vmId);
  }

  /** 收到中转端的一帧：只更新内存里的 last_seen_at（每 LAST_SEEN_FLUSH_MS 和断开时写回）。 */
  agentSeen(vmId: string): void {
    if (this.#online.has(vmId)) this.#lastSeen.set(vmId, this.#d.clock.now());
  }

  isOnline(vmId: string): boolean {
    return this.#online.has(vmId);
  }

  /** 此刻在线的中转端（VM ID）。 */
  onlineIds(): string[] {
    return [...this.#online];
  }

  /**
   * Claude 授权成功（决策 12）：awaiting_auth 转为 ready，去掉 loginInvalid；ready、assigned 的状态不变。
   * 已销毁或正在销毁的不动（授权和销毁同时发生时，以销毁为准）。
   */
  signedIn(vmId: string): void {
    const vm = this.#d.store.vms.get(vmId);
    if (vm === undefined || vm.state === 'destroyed' || vm.destroying) return;
    this.#d.store.vms.update(vmId, { ...(vm.state === 'awaiting_auth' ? { state: 'ready' as const } : {}), loginInvalid: false });
  }

  /** 停掉 last_seen_at 的定时写回，并把内存里的值写回（关闭时）。 */
  close(): void {
    if (this.#flushTimer !== undefined) this.#d.clock.clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    for (const vmId of [...this.#createTimers.keys()]) this.#clearCreateTimeout(vmId);
    for (const vmId of this.#lastSeen.keys()) this.#flushOne(vmId);
  }

  #flushOne(vmId: string): void {
    const at = this.#lastSeen.get(vmId);
    if (at === undefined) return;
    try {
      if (this.#d.store.vms.get(vmId) !== undefined) this.#d.store.vms.update(vmId, { lastSeenAt: at });
    } catch (err) {
      this.#d.logger.error('last_seen_flush_failed', { vmId, errorName: errorName(err) });
    }
  }

  /** 有在线的中转端时，每 LAST_SEEN_FLUSH_MS 写回一次；都不在线时停下。 */
  #armFlush(): void {
    if (this.#flushTimer !== undefined) return;
    this.#flushTimer = this.#d.clock.setTimeout(() => {
      this.#flushTimer = undefined;
      for (const vmId of this.#lastSeen.keys()) this.#flushOne(vmId);
      if (this.#online.size > 0) this.#armFlush();
    }, LAST_SEEN_FLUSH_MS);
  }

  /** 等这台 VM 队列里已排的操作都结束（测试和关闭时用）。 */
  idle(vmId: string): Promise<void> {
    return this.#queues.get(vmId) ?? Promise.resolve();
  }

  /** 等所有 VM 队列里的操作都结束，等的时候又排进来的也等（关闭时在关审计之前调；第 1 轮审查 B13）。 */
  async drain(): Promise<void> {
    while (this.#queues.size > 0) await Promise.all([...this.#queues.values()]);
  }
}
