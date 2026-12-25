// Hyper-V 上的 VmProvider（p3b-vm-access design.md 决策 2）。
//
// - VM 名是 `<前缀><vmId>`（默认前缀 deepsea-，vmId 是 vm- 加 12 个十六进制字符），管理员填的名字不到 Hyper-V；
// - providerData 是 { v: 1, name, vlan }，之后的操作都按它；providerData 为空（create 没成功）时 destroy 按
//   `<前缀><vmId>` 删（P3a 的删除是幂等的），其余三个以 not_found 失败；
// - VLAN 号：建之前现查交换机上所有网卡用的 VLAN（list-switch-vlans），加上进程内登记的号，取 2 到 4094 里最小的空号；
//   取号和登记在同一个同步段里；建失败立即去掉登记，建成的留到一次在建成之后才开始的查询回来再去掉（审查意见 F7：
//   别的查询可能在它接上交换机之前查完、建成之后才回来）；不靠数据库。没有空号时以 HyperVOpError('hyperv') 失败；
// - 期限靠 P3a 的 runner（OP_TIMEOUTS_MS），超时以 HyperVOpError('timeout') 失败，和别的错误一样往上抛；
// - 日志只记操作名和 P3a 的错误码，不记参数的值（token 不进日志和错误信息）。
import { availableParallelism } from 'node:os';
import { HyperVOpError, HyperVParamError } from '../hyperv/errors.ts';
import type { Logger } from '../log.ts';
import { createVm, ejectSeed, getVmState, removeVm, restartVm, startVm } from '../hyperv/vms.ts';
import type { HyperVOptions, OpRunner } from '../hyperv/vms.ts';
import type { ValidateOptions } from '../hyperv/validate.ts';
import { VLAN_MAX, VLAN_MIN } from '../hyperv/validate.ts';
import type { Readiness, VmCreateSpec, VmPowerState, VmProvider } from './provider.ts';

/** Hyper-V 上的名字（决策 2）。 */
export interface HyperVNames {
  /** VM 名前缀，默认 deepsea-。 */
  vmPrefix: string;
  /** DeepSea 交换机，默认 deepsea-sw。 */
  switchName: string;
  /** 路由 VM，默认 deepsea-router。 */
  routerName: string;
  /** 上行交换机，默认 Default Switch（设置 hyperv.uplinkSwitch）。 */
  uplinkSwitch: string;
}

export const DEFAULT_HYPERV_NAMES: HyperVNames = {
  vmPrefix: 'deepsea-',
  switchName: 'deepsea-sw',
  routerName: 'deepsea-router',
  uplinkSwitch: 'Default Switch',
};

/** 基础设施的当前状态（决策 3 的 infra/prepare.ts 提供）。 */
export interface InfraView {
  readiness(): Readiness;
  /** 当前 agent 镜像的绝对路径；没就绪时 null。 */
  agentImage(): string | null;
}

/** providerData 的形状。 */
export interface HyperVProviderData {
  v: 1;
  name: string;
  vlan: number;
}

export interface HyperVProviderOptions {
  runner: OpRunner;
  names: HyperVNames;
  /** VM 根目录（已存在的绝对路径）。 */
  vmRoot: string;
  /** 中转端入口的实际端口（managerUrl = wss://deepsea-manager:<端口>/agent）。监听起来之后才知道，所以是函数。 */
  agentEntryPort: () => number;
  /** 数据目录里 ca.crt 的 PEM。 */
  caPem: string;
  infra: InfraView;
  /** CPU 上限之一：宿主机的逻辑核数，默认 os.availableParallelism()。 */
  logicalCpus?: number;
  /** 读黄金镜像的虚拟大小（测试换掉，见 P3a 的 ValidateOptions）。 */
  imageVirtualSizeBytes?: ValidateOptions['imageVirtualSizeBytes'];
  logger?: Logger;
}

/** CPU 的上限（Hyper-V 第 2 代 VM，决策 2）。 */
export const HYPERV_MAX_CPUS = 64;
/** 磁盘的上限（GiB，VHDX 的上限）。 */
export const HYPERV_MAX_DISK_GIB = 65536;

/** 基础设施没就绪时 create 抛这个（正常到不了：新建请求那一步 readiness() 已经挡住）。 */
export class InfraNotReadyError extends Error {
  constructor() {
    super('infrastructure is not ready');
    this.name = 'InfraNotReadyError';
  }
}

/** 读 providerData；形状不对时为 undefined。 */
export function parseProviderData(data: unknown): HyperVProviderData | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { v, name, vlan } = data as Record<string, unknown>;
  if (v !== 1 || typeof name !== 'string' || name === '' || !Number.isInteger(vlan)) return undefined;
  return { v: 1, name, vlan: vlan as number };
}

/** 2 到 4094 里不在 used 里的最小号；没有时为 undefined。 */
export function lowestFreeVlan(used: ReadonlySet<number>): number | undefined {
  for (let v = VLAN_MIN; v <= VLAN_MAX; v++) if (!used.has(v)) return v;
  return undefined;
}

export function createHyperVProvider(options: HyperVProviderOptions): VmProvider {
  const { names, vmRoot, infra } = options;
  const logger = options.logger;
  const maxCpus = Math.min(HYPERV_MAX_CPUS, options.logicalCpus ?? availableParallelism());
  /**
   * 进程内登记的 VLAN 号 → 建成时的序号（正在建的为 undefined）。建成后不立即去掉：另一台的 listSwitchVlans 可能在这台
   * 接上交换机之前就查完了、结果却在这台建成之后才回来（审查意见 F7）。只有在建成之后才开始的一次查询回来时才去掉
   * （那次查询已经能看到它，或者它已经被删了）。
   */
  const reserved = new Map<number, number | undefined>();
  /** 建成的次数（序号）。 */
  let createdSeq = 0;
  // P3a 的 runner 自带期限（OP_TIMEOUTS_MS），到期以 HyperVOpError('timeout') 失败
  const hv: HyperVOptions = {
    runner: options.runner,
    ...(options.imageVirtualSizeBytes === undefined ? {} : { imageVirtualSizeBytes: options.imageVirtualSizeBytes }),
  };
  const vmName = (vmId: string): string => `${names.vmPrefix}${vmId}`;

  /** 只记操作名和 P3a 的错误码（参数名），不记参数的值；再原样抛出。 */
  const logged = async <T>(op: string, vmId: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HyperVOpError) logger?.warn('hyperv_op_failed', { vmId, op: err.op, code: err.code });
      else if (err instanceof HyperVParamError) logger?.warn('hyperv_op_failed', { vmId, op, code: err.code, param: err.param });
      else logger?.warn('hyperv_op_failed', { vmId, op, code: 'internal', errorName: err instanceof Error ? err.name : typeof err });
      throw err;
    }
  };
  const nameOf = (op: string, vmId: string, data: unknown): string => {
    const pd = parseProviderData(data);
    if (pd === undefined) throw new HyperVOpError(op, 'not_found', 'the vm was not created');
    return pd.name;
  };

  return {
    validateSpec(spec) {
      if (!Number.isInteger(spec.cpuCount) || spec.cpuCount > maxCpus) return { field: 'cpuCount' };
      if (spec.memoryMiB % 2 !== 0) return { field: 'memoryMiB' };
      if (spec.diskGiB > HYPERV_MAX_DISK_GIB) return { field: 'diskGiB' };
      return null;
    },
    readiness: () => infra.readiness(),
    async create(spec: VmCreateSpec) {
      const ready = infra.readiness();
      const image = infra.agentImage();
      if (!ready.ok || image === null) throw new InfraNotReadyError();
      const name = vmName(spec.vmId);
      return logged('createVm', spec.vmId, async () => {
        const listStartSeq = createdSeq;
        const rows = (await options.runner('listSwitchVlans', { switchName: names.switchName })) as Array<{ vlan?: unknown }> | null;
        // 这次查询开始之前就建成的，查询结果里已经有（或已经被删了）：去掉登记
        for (const [v, doneSeq] of reserved) if (doneSeq !== undefined && doneSeq <= listStartSeq) reserved.delete(v);
        // 取号和登记在同一个同步段里：两台同时建拿不到同一个号
        const used = new Set<number>(reserved.keys());
        for (const r of rows ?? []) if (Number.isInteger(r.vlan)) used.add(r.vlan as number);
        const vlan = lowestFreeVlan(used);
        if (vlan === undefined) throw new HyperVOpError('createVm', 'hyperv', 'no free vlan on the switch');
        reserved.set(vlan, undefined);
        let created = false;
        try {
          await createVm(
            {
              name,
              cpus: spec.cpuCount,
              memoryMiB: spec.memoryMiB,
              diskGiB: spec.diskGiB,
              vlan,
              managerUrl: `wss://deepsea-manager:${options.agentEntryPort()}/agent`,
              caPem: options.caPem,
              token: spec.agentToken,
              switchName: names.switchName,
              baseImage: image,
              vmRoot,
            },
            hv,
          );
          created = true;
        } finally {
          // 建失败：P3a 的 createVm 已经清掉建了一半的 VM，号立即可以再用；建成：留到之后开始的一次查询
          if (created) reserved.set(vlan, ++createdSeq);
          else reserved.delete(vlan);
        }
        const providerData: HyperVProviderData = { v: 1, name, vlan };
        return { providerData };
      });
    },
    async ejectSeed(vmId, data) {
      await logged('ejectSeed', vmId, () => ejectSeed(nameOf('ejectSeed', vmId, data), vmRoot, hv));
    },
    async restart(vmId, data) {
      await logged('restartVm', vmId, () => restartVm(nameOf('restartVm', vmId, data), hv));
    },
    async destroy(vmId, data) {
      // 没有保存数据（建失败）时按 <前缀><vmId> 删；P3a 的删除是幂等的，不在也算成功
      const name = parseProviderData(data)?.name ?? vmName(vmId);
      await logged('removeVm', vmId, () => removeVm(name, vmRoot, hv));
    },
    async start(vmId, data) {
      await logged('startVm', vmId, () => startVm(nameOf('startVm', vmId, data), hv));
    },
    async listVms() {
      // 中转端 VM 的名字是 <前缀><vmId>，vmId 是 vm- 加 12 个十六进制字符；别的 VM（路由 VM、别人的）不算
      const prefix = `${names.vmPrefix}vm-`;
      const rows = (await options.runner('listVms', { prefix })) as Array<{ name?: unknown }> | null;
      const out: Array<{ name: string; vmId: string }> = [];
      for (const r of rows ?? []) {
        if (typeof r.name !== 'string' || r.name.length !== names.vmPrefix.length + 15) continue;
        const vmId = r.name.slice(names.vmPrefix.length);
        if (r.name.slice(0, names.vmPrefix.length).toLowerCase() === names.vmPrefix.toLowerCase() && /^vm-[0-9a-f]{12}$/i.test(vmId)) {
          out.push({ name: r.name, vmId: vmId.toLowerCase() });
        }
      }
      return out;
    },
    async state(vmId, data): Promise<VmPowerState> {
      return logged('getVmState', vmId, () => getVmState(nameOf('getVmState', vmId, data), hv));
    },
  };
}
