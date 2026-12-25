// 建 VM 的接口（p2-manager design.md 决策 8，照 architecture B.3）。P2 只有测试用的假实现（test-kit 的 fake-provider.ts）
// 和 UnavailableProvider；Hyper-V 的实现由 P3a 提供、P3b 接上。

export interface VmCreateSpec {
  vmId: string;
  cpuCount: number;
  memoryMiB: number;
  diskGiB: number;
  /** 接入凭据原文（deepsea_at_…）。只交给 create，管理端之后不再持有。 */
  agentToken: string;
}

export type VmPowerState = 'running' | 'stopped' | 'missing';

export interface VmProvider {
  create(spec: VmCreateSpec): Promise<{ providerData: unknown }>;
  ejectSeed(vmId: string, providerData: unknown): Promise<void>;
  restart(vmId: string, providerData: unknown): Promise<void>;
  /** 关机并删除 VM 和它的文件。VM 已不存在算成功（幂等）。 */
  destroy(vmId: string, providerData: unknown): Promise<void>;
  state(vmId: string, providerData: unknown): Promise<VmPowerState>;
  /**
   * 规格在这个实现上建不出来时，返回是哪个字段；能建返回 null（p3b-vm-access design.md 决策 2）。新建 VM 在插入记录之前调，
   * 不为 null 时回 400 bad_spec 和 field，不建记录。
   */
  validateSpec?(spec: Omit<VmCreateSpec, 'vmId' | 'agentToken'>): { field: 'cpuCount' | 'memoryMiB' | 'diskGiB' } | null;
  /** 现在能不能建 VM（决策 3）。新建 VM 在插入记录之前调，ok 为 false 时回 503 和 error，不建记录。 */
  readiness?(): Readiness;
  /** 开机（已分配的 VM 被关机后自动开机，决策 4）。 */
  start?(vmId: string, providerData: unknown): Promise<void>;
  /**
   * 宿主机上属于 DeepSea 中转端 VM 的名字（`<前缀>vm-` 开头的，决策 4 的核对）和每个名字对应的 vmId。
   * 名字是 `<前缀><vmId>` 的才算，别的 VM（路由 VM、别人的 VM）不在里面。
   */
  listVms?(): Promise<Array<{ name: string; vmId: string }>>;
}

/** 基础设施没准备好的原因（host-infra「没准备好时不能新建 VM」）。 */
export type NotReadyError = 'image_building' | 'image_failed' | 'network_not_ready' | 'hyperv_unavailable';
export type Readiness = { ok: true } | { ok: false; error: NotReadyError };

/** 没有建 VM 的能力（serve 在 P2 用它）：新建回 503 no_provider，不建记录（决策 2）。 */
export class ProviderUnavailableError extends Error {
  constructor() {
    super('no VM provider');
    this.name = 'ProviderUnavailableError';
  }
}

export class UnavailableProvider implements VmProvider {
  /** 管理端据此在新建前就回 503，不插记录。 */
  readonly unavailable = true;
  async create(): Promise<{ providerData: unknown }> {
    throw new ProviderUnavailableError();
  }
  async ejectSeed(): Promise<void> {
    throw new ProviderUnavailableError();
  }
  async restart(): Promise<void> {
    throw new ProviderUnavailableError();
  }
  async destroy(): Promise<void> {
    throw new ProviderUnavailableError();
  }
  async state(): Promise<VmPowerState> {
    throw new ProviderUnavailableError();
  }
}
