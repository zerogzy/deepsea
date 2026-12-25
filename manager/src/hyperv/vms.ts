// Hyper-V 编排的对外 API（p3a-vm-infra design.md 决策 1、3、5、8）。
//
// 每个函数先在 TS 里校验参数、算好要传的值，再经 runner 调一次或几次 runner.ps1 的操作。
// runner 可以注入：测试换成记录调用的假 runner，不启动任何 PowerShell 进程。
// token 只写进 seed ISO（TS 自己写文件），不交给 runner。
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HyperVOpError, HyperVParamError } from './errors.ts';
import { runOp } from './powershell.ts';
import { routerMacs, routerSeed, validateDropAddresses } from './router-config.ts';
import { buildSeed } from './seed.ts';
import { checkRule, GRACE_SEC_MAX, GRACE_SEC_MIN, RULES, validateCreateVmParams, validateExistingPath, validateName } from './validate.ts';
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
 * runner 失败时按 cleanupFailedCreate 收拾（VM 可能已经建出来），再抛原来的错误。
 * 参数不合格（validateCreateVmParams）抛 HyperVParamError，这时没有调用 runner，也没有写任何文件。
 * 建出目录后马上定位它就失败（resolveVmDir 抛 HyperVParamError，或目录不见了）时，目录留着、不收拾。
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
  // 从这里起目录是本次建的，失败时按 cleanupFailedCreate 收拾
  let dirReal: string | undefined;
  try {
    dirReal = createdVmDir('createVm', v.name, v.vmRoot);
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
    options.log?.(`createVm ${v.name}: failed, cleaning up`);
    await cleanupFailedCreate('createVm', v.name, v.vmRoot, dirReal, err, run, options.log);
    throw err;
  }
}

/** 刚 mkdir 出来的 VM 目录的 realpath（resolveVmDir），收拾时拿它和再定位的结果比较。 */
function createdVmDir(op: string, name: string, vmRoot: string): string {
  const dir = resolveVmDir(name, vmRoot);
  if (dir === undefined) throw new HyperVOpError(op, 'hyperv', 'the vm directory disappeared right after it was created');
  return dir;
}

/**
 * 建 VM（中转端或路由）失败后的收拾（p3a-vm-infra review.md「建 VM 失败后收拾的各种情况（第 2 轮）」）。
 * 自己不抛错，调用方接着抛原来的错误。dirReal 是 mkdir 之后马上 resolveVmDir 的结果，那一步就失败时为 undefined：
 *   这时还没调 runner，什么都不删，只记日志（审查 R3-H-3）。
 * - exists（同名 VM 本来就在，不是这次建的）、bad_param（脚本侧校验没过，没碰 Hyper-V）：删目录；
 * - 其他错误（timeout、hyperv、permission、进程异常退出；还没调 runner 就失败的也按这样）：VM 可能已经建出来了。
 *   用 listVms 查（不碰盘）：没有就删目录；路径正是这次的目录就 removeVm，成功才删目录；在别处说明不是这次建的，
 *   不动它，删目录；查不清（重名、listVms 失败、形状不对）或 removeVm 失败就保留目录、记日志：关着的 VM 不锁盘，
 *   这时删目录会留下一台登记着却没有盘的 VM。调用方之后 removeVm 一次就能把 VM 和目录一起清掉。
 * - 删目录之前再定位一次，和 dirReal 一致才删（runner 跑的这几分钟里路径段可能被换成联接）；删目录失败只记日志。
 */
export async function cleanupFailedCreate(
  op: string,
  name: string,
  vmRoot: string,
  dirReal: string | undefined,
  runnerErr: unknown,
  run: OpRunner,
  log: ((line: string) => void) | undefined,
): Promise<void> {
  if (dirReal === undefined) {
    // mkdir 之后马上定位就失败：还没调 runner，VM 不可能是这次建的；目录说不清在哪，也不删（审查 R3-H-3）
    log?.(`${op} ${name}: the vm directory could not be located right after it was created, nothing is removed`);
    return;
  }
  const vmDir = path.win32.join(vmRoot, name);
  const vmMayExist = !(runnerErr instanceof HyperVOpError && (runnerErr.code === 'exists' || runnerErr.code === 'bad_param'));
  if (vmMayExist) {
    try {
      const vmPath = await listedVmPath(run, name);
      if (vmPath === undefined) {
        log?.(`${op} ${name}: no vm was created`);
      } else if (samePath(vmPath, vmDir) || samePath(vmPath, dirReal)) {
        await run('removeVm', { name });
        log?.(`${op} ${name}: removed the vm created by this call`);
      } else {
        log?.(`${op} ${name}: a vm with this name exists elsewhere, left alone`);
      }
    } catch (err) {
      log?.(
        `${op} ${name}: cannot check or remove the vm, the vm directory is kept (removeVm cleans up both): ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  }
  try {
    const again = resolveVmDir(name, vmRoot);
    if (again === undefined || again.toLowerCase() !== dirReal.toLowerCase()) {
      log?.(`${op} ${name}: the vm directory moved or is gone, left alone`);
      return;
    }
    rmSync(again, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    log?.(`${op} ${name}: cannot remove the vm directory: ${(err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : 'error')}`);
  }
}

/**
 * 按名字（区分大小写，和模块的 Find-DeepSeaVm 一样）在 listVms 的结果里找 VM，返回它的目录（Get-VM 的 Path）。
 * listVms 只读 Get-VM 的名字、状态和路径，不碰盘：盘文件不在的 VM 也查得到（审查 R2-S-2）。
 * 没有返回 undefined；不止一台以 HyperVOpError（exists）失败；结果形状不对以 hyperv 失败，不当成不存在。
 */
async function listedVmPath(run: OpRunner, name: string): Promise<string | undefined> {
  const list: unknown = await run('listVms', { prefix: name });
  if (!Array.isArray(list)) throw new HyperVOpError('listVms', 'hyperv', 'unexpected result shape');
  const found: string[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null || typeof (item as { name?: unknown }).name !== 'string') {
      throw new HyperVOpError('listVms', 'hyperv', 'unexpected result shape');
    }
    if ((item as { name: string }).name !== name) continue;
    const p = (item as { path?: unknown }).path;
    if (typeof p !== 'string') throw new HyperVOpError('listVms', 'hyperv', 'unexpected result shape');
    found.push(p);
  }
  if (found.length > 1) throw new HyperVOpError('listVms', 'exists', 'more than one vm has this name');
  return found[0];
}

/** Windows 路径比较：不分大小写，忽略结尾的反斜杠。 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => path.win32.normalize(p).replace(/\\+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * 删除、弹出 seed 之前核对：按名字找到的 VM 必须就在 `<vmRoot>\<name>`（审查 A6：Hyper-V 允许重名，别处的同名 VM 不是我们的）。
 * 不存在或就在这里时返回；在别处以 HyperVOpError（exists）失败，调用方什么都不动。
 * dir 是 resolveVmDir 的结果（realpath 后），和 `<vmRoot>\<name>` 两种写法都认。
 */
async function assertVmNotElsewhere(op: string, run: OpRunner, name: string, vmRoot: string, dir: string | undefined): Promise<void> {
  const p = await listedVmPath(run, name);
  if (p === undefined) return;
  if (samePath(p, path.win32.join(vmRoot, name)) || (dir !== undefined && samePath(p, dir))) return;
  throw new HyperVOpError(op, 'exists', 'a vm with this name exists outside <vmRoot>\\<name>');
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

/** 关机的默认期限（秒）：design.md 决策 3。 */
export const DEFAULT_GRACE_SEC = 60;

function graceOf(options: { graceSec?: number }): number {
  return expectGrace(options.graceSec ?? DEFAULT_GRACE_SEC);
}

function expectGrace(value: unknown): number {
  if (!checkRule(RULES.graceSec, value)) throw new HyperVParamError('graceSec', `integer ${GRACE_SEC_MIN}-${GRACE_SEC_MAX}`);
  return value as number;
}

/** 开机。VM 已经在运行算成功。 */
export async function startVm(name: string, options: HyperVOptions = {}): Promise<void> {
  const n = validateName(name);
  await runnerOf(options)('startVm', { name: n });
}

/** 关机：先正常关机，graceSec（默认 60）内没到 Off 就强制关。已经关着算成功。 */
export async function stopVm(name: string, options: HyperVOptions & { graceSec?: number } = {}): Promise<void> {
  const n = validateName(name);
  const graceSec = graceOf(options);
  await runnerOf(options)('stopVm', { name: n, graceSec });
}

/** 重启：关机（同 stopVm），再开机。 */
export async function restartVm(name: string, options: HyperVOptions & { graceSec?: number } = {}): Promise<void> {
  const n = validateName(name);
  const graceSec = graceOf(options);
  await runnerOf(options)('restartVm', { name: n, graceSec });
}

/**
 * 定位 `<vmRoot>\<name>\` 并确认它真在 vmRoot 下（design.md 决策 3「目录」）。
 * 返回 realpath 后的 VM 目录；目录不存在时返回 undefined。
 * vmRoot 和 VM 目录都做 realpath：VM 目录的父目录必须等于 vmRoot 的 realpath，最后一段必须等于 name（不分大小写，
 * Windows 的文件系统不分），否则以 HyperVParamError（参数名 "vmRoot"）拒绝。VM 目录本身是符号链接或目录联接时也拒绝。
 */
export function resolveVmDir(name: string, vmRoot: string): string | undefined {
  const root = validateExistingPath(vmRoot, 'vmRoot', 'dir');
  const rootReal = realpathSync.native(root);
  const dir = path.win32.join(root, name);
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new HyperVParamError('vmRoot', 'the vm directory is a link or not a directory');
  const dirReal = realpathSync.native(dir);
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  if (!same(path.win32.dirname(dirReal), rootReal) || !same(path.win32.basename(dirReal), name)) {
    throw new HyperVParamError('vmRoot', 'the vm directory does not resolve to <vmRoot>\\<name>');
  }
  return dirReal;
}

/**
 * 删除：强制关机、删 VM、删 `<vmRoot>\<name>\` 整个目录。VM 和目录都不存在算成功。
 * 删目录之前对 vmRoot 和 VM 目录都做 realpath，VM 目录的父目录必须等于 vmRoot、最后一段等于 name，
 * 否则以 HyperVParamError（参数名 "vmRoot"）拒绝，什么都不删、也不调 runner。
 */
export async function removeVm(name: string, vmRoot: string, options: HyperVOptions = {}): Promise<void> {
  const n = validateName(name);
  const dir = resolveVmDir(n, vmRoot);
  const run = runnerOf(options);
  await assertVmNotElsewhere('removeVm', run, n, vmRoot, dir);
  await run('removeVm', { name: n });
  // runner 可能跑了几分钟：删之前再定位一次，路径段在这期间被换成联接时，两次结果不同，不删
  const again = recheckVmDir(n, vmRoot, dir);
  if (again !== undefined) {
    rmSync(again, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    options.log?.(`removeVm ${n}: vm directory removed`);
  }
}

/** 再定位一次 VM 目录，和第一次的结果一致才返回；第一次就不存在时返回 undefined。不一致时以 vmRoot 参数错误拒绝。 */
function recheckVmDir(name: string, vmRoot: string, first: string | undefined): string | undefined {
  if (first === undefined) return undefined;
  const again = resolveVmDir(name, vmRoot);
  if (again === undefined) return undefined;
  if (again.toLowerCase() !== first.toLowerCase()) throw new HyperVParamError('vmRoot', 'the vm directory moved while the vm was being removed');
  return again;
}

/** 弹出 seed：清空 DVD 驱动器，再删 `<vmRoot>\<name>\seed.iso`。已经弹出过算成功。VM 不关机。 */
export async function ejectSeed(name: string, vmRoot: string, options: HyperVOptions = {}): Promise<void> {
  const n = validateName(name);
  const dir = resolveVmDir(n, vmRoot);
  const run = runnerOf(options);
  await assertVmNotElsewhere('ejectSeed', run, n, vmRoot, dir);
  await run('ejectSeed', { name: n });
  const again = recheckVmDir(n, vmRoot, dir);
  if (again !== undefined) rmSync(path.win32.join(again, SEED_FILE), { force: true, maxRetries: 5, retryDelay: 200 });
}

/** 查状态。找不到返回 'missing'，不报错。 */
export async function getVmState(name: string, options: HyperVOptions = {}): Promise<VmState> {
  const n = validateName(name);
  const result: unknown = await runnerOf(options)('getVmState', { name: n });
  // 模块总是回 { state: <状态名> | null }。别的形状不能当成 missing：调用方可能据此重建 VM 或回收 VLAN
  if (typeof result !== 'object' || result === null || Array.isArray(result) || !Object.hasOwn(result, 'state')) {
    throw new HyperVOpError('getVmState', 'hyperv', 'unexpected result shape');
  }
  const raw = (result as { state: unknown }).state;
  if (raw !== null && typeof raw !== 'string') throw new HyperVOpError('getVmState', 'hyperv', 'state is not a string or null');
  return classifyVmState(raw, options.log);
}

const RUNNING_STATES = new Set(['Running', 'Starting', 'Saving', 'Pausing', 'Resuming']);
const STOPPED_STATES = new Set(['Off', 'Stopping', 'Saved', 'Paused']);

/**
 * Hyper-V 的状态名（Get-VM 的 State，如 "Running"、"Off"）归类（design.md 决策 3）。
 * null 表示找不到。不认识的状态归 'stopped'，并经 log 记一行。
 */
export function classifyVmState(raw: string | null, log?: (line: string) => void): VmState {
  if (raw === null) return 'missing';
  if (RUNNING_STATES.has(raw)) return 'running';
  if (STOPPED_STATES.has(raw)) return 'stopped';
  log?.(`unknown hyper-v vm state ${JSON.stringify(raw.slice(0, 40))}, treated as stopped`);
  return 'stopped';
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
  /** 管理端的中转端口：VM 连 deepsea-manager 的这个端口，转到宿主机的同一端口。 */
  relayPort: number;
  /**
   * 宿主机的公网 IPv4 地址（p3b-vm-access design.md 决策 5），写进路由 VM 的丢弃集合。每项是点分十进制的 IPv4，最多 64 个；
   * 不合规时以 HyperVParamError（参数名 dropAddresses）失败，这时没有调用 runner。
   */
  dropAddresses?: readonly string[];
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
 * `manager/hyperv/install-network-admin.ps1`；这时不建路由 VM，也不建路由 VM 的目录。
 *
 * 经 runner 的调用依次是：
 * 1. `getSwitch {switchName}`：结果是 `null`（不存在）或 `{ name, switchType }`（switchType 是 Hyper-V 的类型名，如 "Private"）。
 *    存在但不是 Private：以 HyperVOpError（code 'exists'）失败。
 * 2. 不存在时 `createSwitch {switchName}`。
 * 3. 建 `<vmRoot>\<routerName>\`，写路由 seed，`createRouterVm {...}`；失败时按 cleanupFailedCreate 收拾（可能已建出的路由 VM 和这个目录），
 *    这次新建的交换机也删掉（尽力而为，删不掉只记日志），再抛原来的错误。
 */
export async function installNetwork(params: InstallNetworkParams, options: HyperVOptions = {}): Promise<InstalledNetwork> {
  const switchName = validateName(params.switchName, 'switchName');
  const routerName = validateName(params.routerName, 'routerName');
  const uplinkSwitch = params.uplinkSwitch ?? DEFAULT_UPLINK_SWITCH;
  if (!checkRule(RULES.switchRef, uplinkSwitch)) throw new HyperVParamError('uplinkSwitch', 'not a valid switch name');
  const routerImage = validateExistingPath(params.routerImage, 'routerImage', 'file');
  const vmRoot = validateExistingPath(params.vmRoot, 'vmRoot', 'dir');
  const relayPort = params.relayPort;
  if (!Number.isInteger(relayPort) || relayPort < 1 || relayPort > 65535) throw new HyperVParamError('relayPort', 'integer 1-65535');
  // 宿主机的公网地址（决策 5）：在动 Hyper-V 之前校验
  const dropAddresses = validateDropAddresses(params.dropAddresses);
  const run = runnerOf(options);

  const existing = (await run('getSwitch', { switchName })) as { switchType?: unknown } | null;
  let switchCreated = false;
  if (existing !== null && existing !== undefined) {
    if (existing.switchType !== 'Private') throw new HyperVOpError('installNetwork', 'exists', 'a switch with this name exists and is not Private');
    options.log?.(`installNetwork: using the existing private switch ${switchName}`);
  } else {
    try {
      await run('createSwitch', { switchName });
    } catch (err) {
      if (err instanceof HyperVOpError && err.code === 'permission') {
        throw new HyperVOpError(
          'createSwitch',
          'permission',
          `the current user may not create virtual switches; run ${ADMIN_SCRIPT} once from an elevated PowerShell ` +
            `(-SwitchName ${switchName}), then install the network again`,
          err.exitCode === undefined ? {} : { exitCode: err.exitCode },
        );
      }
      throw err;
    }
    switchCreated = true;
  }

  const { trunkMac, uplinkMac } = routerMacs(routerName);
  const vmDir = path.win32.join(vmRoot, routerName);
  const seedPath = path.win32.join(vmDir, SEED_FILE);
  try {
    try {
      mkdirSync(vmDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new HyperVOpError('installNetwork', 'exists', 'router vm directory already exists');
      throw new HyperVOpError('installNetwork', 'hyperv', 'cannot create router vm directory');
    }
    let dirReal: string | undefined;
    try {
      dirReal = createdVmDir('installNetwork', routerName, vmRoot);
      writeFileSync(seedPath, routerSeed(routerName, { relayPort, trunkMac, uplinkMac, dropAddresses }).iso, { flag: 'wx' });
      await run('createRouterVm', { name: routerName, switchName, uplinkSwitch, baseImage: routerImage, vmRoot, seedPath, trunkMac, uplinkMac });
    } catch (err) {
      await cleanupFailedCreate('installNetwork', routerName, vmRoot, dirReal, err, run, options.log);
      throw err;
    }
  } catch (err) {
    if (switchCreated) {
      try {
        await run('removeSwitch', { switchName });
      } catch {
        options.log?.(`installNetwork: cannot remove the switch ${switchName} created by this install`);
      }
    }
    throw err;
  }
  options.log?.(`installNetwork: router ${routerName} created on ${switchName}`);
  return { switchName, switchCreated, routerName, trunkMac, uplinkMac };
}

/** 上行交换机的默认值。 */
export const DEFAULT_UPLINK_SWITCH = 'Default Switch';
/** 没有权限建交换机时让管理员跑的脚本（相对仓库根目录）。 */
export const ADMIN_SCRIPT = 'manager/hyperv/install-network-admin.ps1';

export interface RemoveNetworkParams {
  switchName: string;
  routerName: string;
  vmRoot: string;
  /** 为 true 时只删路由 VM，留下交换机（用户建的共用交换机）。 */
  keepSwitch?: boolean;
}

/**
 * 删除网络安装：删路由 VM（同 removeVm），再删交换机。都不存在算成功。
 * 不带 keepSwitch 时先 checkSwitchFree：交换机上还有别的 VM 的网卡（中转端 VM 还在）就以 exists 失败，什么都不动，
 * 免得删掉路由 VM 之后才发现交换机删不了（审查 R2-F-3，review.md「removeNetwork 的各种情况」）。
 */
export async function removeNetwork(params: RemoveNetworkParams, options: HyperVOptions = {}): Promise<void> {
  const switchName = validateName(params.switchName, 'switchName');
  const routerName = validateName(params.routerName, 'routerName');
  const run = runnerOf(options);
  // vmRoot 不合格时什么都不调（removeVm 里还会再查一次）
  resolveVmDir(routerName, params.vmRoot);
  if (params.keepSwitch !== true) await run('checkSwitchFree', { switchName, exceptVm: routerName });
  await removeVm(routerName, params.vmRoot, options);
  if (params.keepSwitch === true) return;
  try {
    await run('removeSwitch', { switchName });
  } catch (err) {
    // 两次调用之间又有 VM 接上了交换机：路由 VM 已经删了，错误里写明
    if (err instanceof HyperVOpError) {
      throw new HyperVOpError(
        'removeNetwork',
        err.code,
        `the router vm was removed, but removing the switch failed: ${err.message}`,
        err.exitCode === undefined ? {} : { exitCode: err.exitCode },
      );
    }
    throw err;
  }
}
