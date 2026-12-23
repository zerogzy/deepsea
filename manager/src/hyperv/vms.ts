// Hyper-V 编排的对外 API（p3a-vm-infra design.md 决策 1、3、5、8）。
//
// 每个函数先在 TS 里校验参数、算好要传的值，再经 runner 调一次或几次 runner.ps1 的操作。
// runner 可以注入：测试换成记录调用的假 runner，不启动任何 PowerShell 进程。
// token 只写进 seed ISO（TS 自己写文件），不交给 runner。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HyperVOpError } from './errors.ts';
import { runOp } from './powershell.ts';
import { buildSeed } from './seed.ts';
import { validateCreateVmParams } from './validate.ts';
import type { CreateVmParams, OpName, ValidateOptions } from './validate.ts';
import type { VlanAddresses } from './vlan.ts';

/** 调一次 runner.ps1 的操作，返回它的 result；失败抛 HyperVOpError。 */
export type OpRunner = (op: OpName, params: Record<string, unknown>) => Promise<unknown>;

export interface HyperVOptions extends ValidateOptions {
  /** 默认是 powershell.ts 的 runOp（真的启动 PowerShell）。 */
  runner?: OpRunner;
  /** 日志，一次一行。不会收到 token。默认不写。 */
  log?: (line: string) => void;
}

/** 查状态的结果（vm-provisioning「开机、关机、重启和查状态」）。 */
export type VmState = 'running' | 'stopped' | 'missing';

export interface CreatedVm {
  name: string;
  /** `<vmRoot>\<name>`。 */
  vmDir: string;
  /** `<vmDir>\seed.iso`。 */
  seedPath: string;
  /** `<vmDir>\disk.vhdx`。 */
  diskPath: string;
  addresses: VlanAddresses;
}

/**
 * 建 VM 并开机：校验参数 → 建 VM 目录（已存在就以 exists 失败，不动它）→ 写 seed.iso → runner 的 createVm。
 * runner 失败时删掉本次建的 VM 目录，再抛原来的错误。
 * 参数不合格抛 HyperVParamError，这时没有调用 runner，也没有写任何文件。
 */
export async function createVm(params: CreateVmParams, options: HyperVOptions = {}): Promise<CreatedVm> {
  const v = validateCreateVmParams(params, options);
  const run = runnerOf(options);
  const vmDir = path.win32.join(v.vmRoot, v.name);
  const seedPath = path.win32.join(vmDir, SEED_FILE);
  const diskPath = path.win32.join(vmDir, DISK_FILE);
  try {
    mkdirSync(vmDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new HyperVOpError('createVm', 'exists', 'vm directory already exists');
    throw new HyperVOpError('createVm', 'hyperv', 'cannot create vm directory');
  }
  // 从这里起目录是本次建的，失败时整个删掉
  try {
    const seed = buildSeed({ name: v.name, vlan: v.vlan, relayPort: v.relayPort, caPem: v.caPem, token: v.token });
    writeFileSync(seedPath, seed.iso, { flag: 'wx' });
    options.log?.(`createVm ${v.name}: seed written`);
    await run('createVm', {
      name: v.name,
      cpus: v.cpus,
      memoryMiB: v.memoryMiB,
      diskGiB: v.diskGiB,
      vlan: v.vlan,
      switchName: v.switchName,
      baseImage: v.baseImage,
      vmRoot: v.vmRoot,
      seedPath,
    });
    options.log?.(`createVm ${v.name}: created and started`);
    return { name: v.name, vmDir, seedPath, diskPath, addresses: seed.addresses };
  } catch (err) {
    options.log?.(`createVm ${v.name}: failed, removing the vm directory`);
    rmSync(vmDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw err;
  }
}

/** VM 目录里的文件名。 */
export const SEED_FILE = 'seed.iso';
export const DISK_FILE = 'disk.vhdx';

/** 各操作的期限，毫秒。没列出的用 DEFAULT_OP_TIMEOUT_MS。 */
export const OP_TIMEOUTS_MS: Partial<Record<OpName, number>> = {
  createVm: 5 * 60_000,
  createRouterVm: 5 * 60_000,
  createBuildVm: 5 * 60_000,
  removeVm: 5 * 60_000,
  convertVhd: 60 * 60_000,
};
export const DEFAULT_OP_TIMEOUT_MS = 2 * 60_000;

/** options.runner，没给时用按操作定期限的 runOp。 */
export function runnerOf(options: HyperVOptions): OpRunner {
  if (options.runner !== undefined) return options.runner;
  return (op, params) => {
    // stopVm、restartVm 的期限要比正常关机的期限长
    const grace = typeof params.graceSec === 'number' ? params.graceSec * 1000 : 0;
    const timeoutMs = (OP_TIMEOUTS_MS[op] ?? DEFAULT_OP_TIMEOUT_MS) + grace;
    return runOp(op, params, options.log === undefined ? { timeoutMs } : { timeoutMs, log: options.log });
  };
}

/** 开机。VM 已经在运行算成功。 */
export async function startVm(name: string, options: HyperVOptions = {}): Promise<void> {
  void name;
  void options;
  throw new Error('not implemented');
}

/** 关机：先正常关机，graceSec（默认 60）内没到 Off 就强制关。已经关着算成功。 */
export async function stopVm(name: string, options: HyperVOptions & { graceSec?: number } = {}): Promise<void> {
  void name;
  void options;
  throw new Error('not implemented');
}

/** 重启：关机（同 stopVm），再开机。 */
export async function restartVm(name: string, options: HyperVOptions & { graceSec?: number } = {}): Promise<void> {
  void name;
  void options;
  throw new Error('not implemented');
}

/**
 * 删除：强制关机、删 VM、删 `<vmRoot>\<name>\` 整个目录。VM 和目录都不存在算成功。
 * 删目录之前对 vmRoot 和 VM 目录都做 realpath，VM 目录的父目录必须等于 vmRoot、最后一段等于 name，
 * 否则以 HyperVParamError（参数名 "vmRoot"）拒绝，什么都不删、也不调 runner。
 */
export async function removeVm(name: string, vmRoot: string, options: HyperVOptions = {}): Promise<void> {
  void name;
  void vmRoot;
  void options;
  throw new Error('not implemented');
}

/** 弹出 seed：清空 DVD 驱动器，再删 `<vmRoot>\<name>\seed.iso`。已经弹出过算成功。VM 不关机。 */
export async function ejectSeed(name: string, vmRoot: string, options: HyperVOptions = {}): Promise<void> {
  void name;
  void vmRoot;
  void options;
  throw new Error('not implemented');
}

/** 查状态。找不到返回 'missing'，不报错。 */
export async function getVmState(name: string, options: HyperVOptions = {}): Promise<VmState> {
  void name;
  void options;
  throw new Error('not implemented');
}

/**
 * Hyper-V 的状态名（Get-VM 的 State，如 "Running"、"Off"）归类（design.md 决策 3）。
 * null 表示找不到。不认识的状态归 'stopped'，并经 log 记一行。
 */
export function classifyVmState(raw: string | null, log?: (line: string) => void): VmState {
  void raw;
  void log;
  throw new Error('not implemented');
}

export interface InstallNetworkParams {
  /** Private 交换机名。已存在且是 Private 类型就直接用，否则新建。 */
  switchName: string;
  /** 路由 VM 名。 */
  routerName: string;
  /** 上行交换机，默认 `Default Switch`。 */
  uplinkSwitch?: string;
  /** 路由镜像（router-<哈希>.vhdx）的绝对路径。 */
  routerImage: string;
  /** VM 根目录，路由 VM 的文件放在 `<vmRoot>\<routerName>\`。 */
  vmRoot: string;
  /** 管理端的中转端口：VM 连 moor-manager 的这个端口，转到宿主机的同一端口。 */
  relayPort: number;
}

export interface InstalledNetwork {
  switchName: string;
  /** 这次新建了交换机（false 表示用的是已有的）。 */
  switchCreated: boolean;
  routerName: string;
  trunkMac: string;
  uplinkMac: string;
}

/**
 * 网络安装：确认或新建 Private 交换机，再用路由镜像建路由 VM（自动启动）。
 * 建交换机返回 permission 时抛 HyperVOpError（code 'permission'），信息里写明要以管理员身份运行
 * `manager/hyperv/install-network-admin.ps1`；这时不建路由 VM。
 */
export async function installNetwork(params: InstallNetworkParams, options: HyperVOptions = {}): Promise<InstalledNetwork> {
  void params;
  void options;
  throw new Error('not implemented');
}

export interface RemoveNetworkParams {
  switchName: string;
  routerName: string;
  vmRoot: string;
  /** 为 true 时只删路由 VM，留下交换机（用户建的共用交换机）。 */
  keepSwitch?: boolean;
}

/** 删除网络安装：删路由 VM（同 removeVm），再删交换机。都不存在算成功。 */
export async function removeNetwork(params: RemoveNetworkParams, options: HyperVOptions = {}): Promise<void> {
  void params;
  void options;
  throw new Error('not implemented');
}
