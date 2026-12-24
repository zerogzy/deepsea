// 建 VM 的接口（p2-manager design.md 决策 8，照 architecture B.3）。P2 只有测试用的假实现（test-kit 的 fake-provider.ts）
// 和 UnavailableProvider；Hyper-V 的实现由 P3a 提供、P3b 接上。

export interface VmCreateSpec {
  vmId: string;
  cpuCount: number;
  memoryMiB: number;
  diskGiB: number;
  /** 接入凭据原文（moor_at_…）。只交给 create，管理端之后不再持有。 */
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
}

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
