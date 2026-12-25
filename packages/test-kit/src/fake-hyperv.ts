// 假的 Hyper-V（p3b-vm-access design.md 决策 16）：实现 P3a 的 OpRunner（manager/src/hyperv/vms.ts），在内存里记 VM 和交换机，
// 不启动任何 PowerShell。
//
//   const hv = createFakeHyperV();
//   hv.addSwitch('deepsea-sw', 'Private');
//   await createVm(params, { runner: hv.runner });   // 或交给 startTestManager({ hyperv: { runner: hv.runner } })
//   hv.vm('deepsea-vm-…')                              // { name, state, path, adapters, dvds }
//   hv.failNext('createVm', 'timeout')               // 只让下一次 createVm 以 HyperVOpError(timeout) 失败
//   const h = hv.hold('startVm');                    // 下一次 startVm 停住：await h.reached，h.release() 放行
//   hv.calls                                         // 每次收到的操作名和参数（参数里的 token 不记）
//
// 照 DeepSeaHyperV.psm1 的行为：
// - 参数先过 validateOpParams（和 runner.ps1 按 rules.json 的检查相同），不合格以 HyperVOpError(bad_param, param) 失败；
// - VM 名区分大小写地查找（Find-DeepSeaVm）；建 VM 时只差大小写的也算已存在（Assert-DeepSeaVmAbsent）；同名的不止一台时以 exists 失败；
// - 交换机名不分大小写：只差大小写算冲突（exists），同名不止一台也是 exists；
// - 状态用 Hyper-V 的状态名（Running、Off），getVmState 回 { state: 名字 | null }。
// 用 hold 不用延时赛跑（docs/lessons.md）。
import path from 'node:path';
import { HyperVOpError, HyperVParamError } from '../../../manager/src/hyperv/errors.ts';
import type { HyperVErrorCode } from '../../../manager/src/hyperv/errors.ts';
import { validateOpParams } from '../../../manager/src/hyperv/validate.ts';
import type { OpName } from '../../../manager/src/hyperv/validate.ts';
import type { OpRunner } from '../../../manager/src/hyperv/vms.ts';

/** 一张网卡：接在哪个交换机（名字，按建时的写法）、VLAN。 */
export interface FakeAdapter {
  name: string;
  switchName: string;
  /** access 模式的 VLAN 号；trunk 网卡和没设 VLAN 的为 null。 */
  accessVlan: number | null;
  mode: 'access' | 'trunk' | 'untagged';
  macAddress: string;
}

export interface FakeVm {
  name: string;
  /** Hyper-V 的状态名：Running、Off、Saved 等。 */
  state: string;
  /** Get-VM 的 Path：`<vmRoot>\<name>`。 */
  path: string;
  kind: 'vm' | 'router' | 'build';
  cpus: number;
  memoryMiB: number;
  adapters: FakeAdapter[];
  /** DVD 驱动器里的 ISO（弹出后为空字符串）。 */
  dvds: string[];
}

export interface FakeSwitch {
  name: string;
  /** Hyper-V 的类型名：Private、Internal、External。 */
  switchType: string;
}

export interface FakeHyperVCall {
  op: OpName;
  /** 收到的参数（深拷贝；名为 token 的键去掉）。 */
  params: Record<string, unknown>;
}

export interface FakeHyperVHold {
  /** 被 hold 的那次调用开始时完成（参数已经通过校验）。 */
  readonly reached: Promise<FakeHyperVCall>;
  /** 放行：那次调用继续往下走。 */
  release(): void;
}

export interface FakeHyperV {
  /** 交给 HyperVOptions.runner、startTestManager({ hyperv: { runner } })。 */
  readonly runner: OpRunner;
  readonly calls: FakeHyperVCall[];
  /** 只让下一次 op 以 HyperVOpError(code) 失败（在参数校验之后、改状态之前）。可以叠加。 */
  failNext(op: OpName, code: HyperVErrorCode): void;
  /** 让下一次 op 停住，由测试放行。 */
  hold(op: OpName): FakeHyperVHold;
  /** 加一台 VM（模拟 Hyper-V 上本来就有的，比如孤儿 VM、重名的 VM）。同名的可以加多台。 */
  addVm(vm: Partial<FakeVm> & { name: string }): FakeVm;
  /** 加一个交换机。同名的可以加多个。 */
  addSwitch(name: string, switchType?: string): FakeSwitch;
  /** 改 VM 的状态名（模拟子账号在 VM 里关机：'Off'）。找不到或重名时抛错。 */
  setVmState(name: string, state: string): void;
  /** 直接从内存里删掉一台 VM（模拟有人在 Hyper-V 管理器里删了它）。 */
  dropVm(name: string): void;
  /** 按名字（区分大小写）取唯一的一台；没有返回 undefined，重名时抛错。 */
  vm(name: string): FakeVm | undefined;
  readonly vms: readonly FakeVm[];
  readonly switches: readonly FakeSwitch[];
  /** 某个操作被调用的次数（含失败的）。 */
  count(op: OpName): number;
}

let macCounter = 0;
function nextMac(): string {
  macCounter += 1;
  return `00155D${macCounter.toString(16).toUpperCase().padStart(6, '0')}`;
}

export function createFakeHyperV(): FakeHyperV {
  const vms: FakeVm[] = [];
  const switches: FakeSwitch[] = [];
  const calls: FakeHyperVCall[] = [];
  const failures = new Map<OpName, HyperVErrorCode[]>();
  const holds = new Map<OpName, Array<{ gate: Promise<void>; reached: (c: FakeHyperVCall) => void }>>();

  const fail = (op: string, code: HyperVErrorCode, message: string): never => {
    throw new HyperVOpError(op, code, message, { exitCode: 1 });
  };

  const findVm = (op: string, name: string): FakeVm | undefined => {
    const found = vms.filter((v) => v.name === name);
    if (found.length > 1) fail(op, 'exists', 'more than one vm has this name');
    return found[0];
  };
  const getVm = (op: string, name: string): FakeVm => findVm(op, name) ?? fail(op, 'not_found', 'vm not found');
  const findSwitch = (op: string, name: string): FakeSwitch | undefined => {
    const found = switches.filter((s) => s.name.toLowerCase() === name.toLowerCase());
    if (found.length > 1) fail(op, 'exists', 'more than one switch has this name (ignoring case)');
    if (found.length === 1 && found[0]!.name !== name) fail(op, 'exists', 'a switch whose name differs only in case exists');
    return found[0];
  };
  const assertSwitchUnique = (op: string, name: string): FakeSwitch => findSwitch(op, name) ?? fail(op, 'not_found', 'switch not found');
  /** Get-DeepSeaPrivateSwitch：中转端 VM 和路由 VM 的 trunk 网卡只接 Private 交换机（p3b-vm-access 决策 14 的 R4-S-1）。 */
  const privateSwitch = (op: string, name: string): FakeSwitch => {
    const sw = assertSwitchUnique(op, name);
    if (sw.switchType !== 'Private') fail(op, 'exists', 'the switch exists and is not Private');
    return sw;
  };
  const assertVmAbsent = (op: string, name: string): void => {
    if (vms.some((v) => v.name.toLowerCase() === name.toLowerCase())) fail(op, 'exists', 'vm already exists');
  };
  const adaptersOn = (sw: FakeSwitch): Array<{ vm: FakeVm; adapter: FakeAdapter }> =>
    vms.flatMap((vm) => vm.adapters.filter((a) => a.switchName.toLowerCase() === sw.name.toLowerCase()).map((adapter) => ({ vm, adapter })));

  const ops: Record<OpName, (p: Record<string, any>) => unknown> = {
    createVm(p) {
      assertVmAbsent('createVm', p.name);
      const sw = privateSwitch('createVm', p.switchName);
      vms.push({
        name: p.name,
        state: 'Running',
        path: path.win32.join(p.vmRoot, p.name),
        kind: 'vm',
        cpus: p.cpus,
        memoryMiB: p.memoryMiB,
        adapters: [{ name: 'Network Adapter', switchName: sw.name, accessVlan: p.vlan, mode: 'access', macAddress: nextMac() }],
        dvds: [p.seedPath],
      });
      return null;
    },
    createRouterVm(p) {
      assertVmAbsent('createRouterVm', p.name);
      const trunk = privateSwitch('createRouterVm', p.switchName);
      const uplink = assertSwitchUnique('createRouterVm', p.uplinkSwitch);
      vms.push({
        name: p.name,
        state: 'Running',
        path: path.win32.join(p.vmRoot, p.name),
        kind: 'router',
        cpus: 1,
        memoryMiB: 1024,
        adapters: [
          { name: 'trunk', switchName: trunk.name, accessVlan: null, mode: 'trunk', macAddress: p.trunkMac },
          { name: 'uplink', switchName: uplink.name, accessVlan: null, mode: 'untagged', macAddress: p.uplinkMac },
        ],
        dvds: [p.seedPath],
      });
      return null;
    },
    createBuildVm(p) {
      assertVmAbsent('createBuildVm', p.name);
      const sw = assertSwitchUnique('createBuildVm', p.switchName);
      vms.push({
        name: p.name,
        state: 'Off',
        path: path.win32.join(p.vmRoot, p.name),
        kind: 'build',
        cpus: p.cpus,
        memoryMiB: p.memoryMiB,
        adapters: [{ name: 'Network Adapter', switchName: sw.name, accessVlan: null, mode: 'untagged', macAddress: nextMac() }],
        dvds: [...(p.dvdPaths as string[])],
      });
      return null;
    },
    startVm(p) {
      getVm('startVm', p.name).state = 'Running';
      return null;
    },
    stopVm(p) {
      getVm('stopVm', p.name).state = 'Off';
      return null;
    },
    restartVm(p) {
      const vm = getVm('restartVm', p.name);
      vm.state = 'Running';
      return null;
    },
    removeVm(p) {
      const vm = findVm('removeVm', p.name);
      if (vm === undefined) return { removed: false };
      vms.splice(vms.indexOf(vm), 1);
      return { removed: true };
    },
    ejectSeed(p) {
      const vm = getVm('ejectSeed', p.name);
      vm.dvds = vm.dvds.map(() => '');
      return null;
    },
    getVmState(p) {
      const vm = findVm('getVmState', p.name);
      return { state: vm === undefined ? null : vm.state };
    },
    inspectVm(p) {
      const vm = getVm('inspectVm', p.name);
      return {
        name: vm.name,
        state: vm.state,
        generation: 2,
        path: vm.path,
        processorCount: vm.cpus,
        dynamicMemory: false,
        memoryStartupMiB: vm.memoryMiB,
        checkpointType: 'Disabled',
        automaticStartAction: 'Start',
        secureBoot: 'On',
        secureBootTemplate: 'MicrosoftUEFICertificateAuthority',
        adapters: vm.adapters.map((a) => ({
          name: a.name,
          switchName: a.switchName,
          macAddress: a.macAddress,
          dhcpGuard: 'On',
          routerGuard: 'On',
          macAddressSpoofing: 'Off',
          vlanMode: a.mode === 'access' ? 'Access' : a.mode === 'trunk' ? 'Trunk' : 'Untagged',
          accessVlanId: a.accessVlan ?? 0,
          nativeVlanId: a.mode === 'trunk' ? 1 : 0,
          allowedVlanIdList: a.mode === 'trunk' ? '2-4094' : '',
        })),
        disks: [],
        dvds: [...vm.dvds],
      };
    },
    listVms(p) {
      return vms.filter((v) => v.name.startsWith(p.prefix)).map((v) => ({ name: v.name, state: v.state, path: v.path }));
    },
    getSwitch(p) {
      const sw = findSwitch('getSwitch', p.switchName);
      return sw === undefined ? null : { name: sw.name, switchType: sw.switchType };
    },
    listSwitches(p) {
      return switches.filter((s) => s.name.startsWith(p.prefix)).map((s) => ({ name: s.name, switchType: s.switchType }));
    },
    createSwitch(p) {
      if (findSwitch('createSwitch', p.switchName) !== undefined) fail('createSwitch', 'exists', 'switch already exists');
      switches.push({ name: p.switchName, switchType: 'Private' });
      return null;
    },
    removeSwitch(p) {
      const sw = findSwitch('removeSwitch', p.switchName);
      if (sw === undefined) return { removed: false };
      if (adaptersOn(sw).length > 0) fail('removeSwitch', 'exists', 'switch still has network adapters connected');
      switches.splice(switches.indexOf(sw), 1);
      return { removed: true };
    },
    checkSwitchFree(p) {
      const sw = findSwitch('checkSwitchFree', p.switchName);
      if (sw === undefined) return null;
      const except = findVm('checkSwitchFree', p.exceptVm);
      if (adaptersOn(sw).some((x) => x.vm !== except)) fail('checkSwitchFree', 'exists', 'switch still has network adapters of other vms connected');
      return null;
    },
    // Get-DeepSeaSwitchVlans：按对象取交换机（不在是 not_found），只算 access 模式、VLAN 非 0 的网卡
    listSwitchVlans(p) {
      const sw = assertSwitchUnique('listSwitchVlans', p.switchName);
      return adaptersOn(sw)
        .filter((x) => x.adapter.mode === 'access' && (x.adapter.accessVlan ?? 0) > 0)
        .map((x) => ({ vmName: x.vm.name, vlan: x.adapter.accessVlan }));
    },
    typeText(p) {
      getVm('typeText', p.name);
      return null;
    },
    convertVhd() {
      return null;
    },
    getVhd(p) {
      return { path: p.path, parentPath: '', vhdType: 'Dynamic', size: 16 * 1024 ** 3, fileSize: 1024 ** 3 };
    },
  };

  const runner: OpRunner = async (op, params) => {
    const recorded: FakeHyperVCall = { op, params: stripToken(params) };
    calls.push(recorded);
    try {
      validateOpParams(op, params);
    } catch (err) {
      if (err instanceof HyperVParamError) throw new HyperVOpError(op, 'bad_param', err.rule, { exitCode: 1, param: err.param });
      throw err;
    }
    const h = holds.get(op)?.shift();
    if (h !== undefined) {
      h.reached(recorded);
      await h.gate;
    }
    const code = failures.get(op)?.shift();
    if (code !== undefined) fail(op, code, 'injected failure');
    return ops[op](params);
  };

  return {
    runner,
    calls,
    failNext(op, code) {
      const q = failures.get(op) ?? [];
      q.push(code);
      failures.set(op, q);
    },
    hold(op) {
      let release!: () => void;
      let reached!: (c: FakeHyperVCall) => void;
      const gate = new Promise<void>((r) => (release = r));
      const reachedP = new Promise<FakeHyperVCall>((r) => (reached = r));
      const q = holds.get(op) ?? [];
      q.push({ gate, reached });
      holds.set(op, q);
      return { reached: reachedP, release };
    },
    addVm(v) {
      const vm: FakeVm = {
        state: 'Running',
        path: `C:\\fake-vms\\${v.name}`,
        kind: 'vm',
        cpus: 2,
        memoryMiB: 4096,
        adapters: [],
        dvds: [],
        ...v,
      };
      vms.push(vm);
      return vm;
    },
    addSwitch(name, switchType = 'Private') {
      const sw = { name, switchType };
      switches.push(sw);
      return sw;
    },
    setVmState(name, state) {
      const vm = findVm('setVmState', name);
      if (vm === undefined) throw new Error(`fake hyper-v: no vm ${name}`);
      vm.state = state;
    },
    dropVm(name) {
      const vm = findVm('dropVm', name);
      if (vm === undefined) throw new Error(`fake hyper-v: no vm ${name}`);
      vms.splice(vms.indexOf(vm), 1);
    },
    vm: (name) => findVm('vm', name),
    get vms() {
      return vms;
    },
    get switches() {
      return switches;
    },
    count: (op) => calls.filter((c) => c.op === op).length,
  };
}

function stripToken(params: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(params);
  if (typeof copy === 'object' && copy !== null) delete (copy as Record<string, unknown>)['token'];
  return copy;
}
