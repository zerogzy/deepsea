// 假的 Hyper-V（p3b-vm-access 任务 1.1）：经 P3a 的 vms.ts API 驱动，和真的 runner 收到的调用一样。
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { HyperVOpError } from '../../../manager/src/hyperv/errors.ts';
import type { CreateVmParams } from '../../../manager/src/hyperv/validate.ts';
import { createVm, ejectSeed, getVmState, installNetwork, removeNetwork, removeVm, restartVm, startVm, stopVm } from '../../../manager/src/hyperv/vms.ts';
import { generateCa } from '../../../manager/src/tls.ts';
import { createFakeHyperV } from '../src/fake-hyperv.ts';
import type { FakeHyperV } from '../src/fake-hyperv.ts';
import { makeTempDir } from '../src/temp.ts';

const GiB = 1024 ** 3;
const TOKEN = 'deepsea_at_fake-token-for-fake-hyperv';

let caPem = '';
beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

let hv: FakeHyperV;
let vmRoot = '';
let baseImage = '';
beforeEach(() => {
  hv = createFakeHyperV();
  hv.addSwitch('deepsea-sw', 'Private');
  const root = makeTempDir('fakehv');
  vmRoot = path.join(root, 'vms');
  mkdirSync(vmRoot);
  baseImage = path.join(root, 'agent.vhdx');
  writeFileSync(baseImage, 'not a real vhdx');
});

const opts = () => ({ runner: hv.runner, imageVirtualSizeBytes: () => 10 * GiB });

function params(overrides: Partial<CreateVmParams> = {}): CreateVmParams {
  return {
    name: 'deepsea-vm-000000000001',
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 7,
    managerUrl: 'wss://deepsea-manager:8443/agent',
    caPem,
    token: TOKEN,
    switchName: 'deepsea-sw',
    baseImage,
    vmRoot,
    ...overrides,
  };
}

async function rejection(p: Promise<unknown>): Promise<HyperVOpError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HyperVOpError);
  return err as HyperVOpError;
}

describe('createFakeHyperV', () => {
  test('建 VM：开着机、接在交换机上、VLAN 对、记下的参数里没有 token', async () => {
    await createVm(params(), opts());
    const vm = hv.vm('deepsea-vm-000000000001');
    expect(vm?.state).toBe('Running');
    expect(vm?.path).toBe(path.win32.join(vmRoot, 'deepsea-vm-000000000001'));
    expect(vm?.adapters).toEqual([expect.objectContaining({ switchName: 'deepsea-sw', accessVlan: 7, mode: 'access' })]);
    expect(await getVmState('deepsea-vm-000000000001', opts())).toBe('running');
    expect(hv.count('createVm')).toBe(1);
    expect(JSON.stringify(hv.calls)).not.toContain(TOKEN);
  });

  test('开关机、重启、弹出 seed', async () => {
    await createVm(params(), opts());
    await stopVm('deepsea-vm-000000000001', opts());
    expect(await getVmState('deepsea-vm-000000000001', opts())).toBe('stopped');
    await startVm('deepsea-vm-000000000001', opts());
    expect(await getVmState('deepsea-vm-000000000001', opts())).toBe('running');
    hv.setVmState('deepsea-vm-000000000001', 'Off');
    await restartVm('deepsea-vm-000000000001', opts());
    expect(hv.vm('deepsea-vm-000000000001')?.state).toBe('Running');
    await ejectSeed('deepsea-vm-000000000001', vmRoot, opts());
    expect(hv.vm('deepsea-vm-000000000001')?.dvds).toEqual(['']);
  });

  test('删除：删掉 VM；不存在的算成功', async () => {
    await createVm(params(), opts());
    await removeVm('deepsea-vm-000000000001', vmRoot, opts());
    expect(hv.vm('deepsea-vm-000000000001')).toBeUndefined();
    expect(await getVmState('deepsea-vm-000000000001', opts())).toBe('missing');
    await removeVm('deepsea-vm-000000000001', vmRoot, opts());
  });

  test('不存在：开机以 not_found 失败，查状态是 missing', async () => {
    expect((await rejection(startVm('deepsea-vm-00000000000f', opts()))).code).toBe('not_found');
    expect(await getVmState('deepsea-vm-00000000000f', opts())).toBe('missing');
  });

  test('重名：已有只差大小写的 VM 时建 VM 以 exists 失败；同名两台时查状态以 exists 失败', async () => {
    hv.addVm({ name: 'DEEPSEA-VM-000000000001' });
    expect((await rejection(createVm(params(), opts()))).code).toBe('exists');
    hv.addVm({ name: 'deepsea-vm-000000000002' });
    hv.addVm({ name: 'deepsea-vm-000000000002' });
    expect((await rejection(getVmState('deepsea-vm-000000000002', opts()))).code).toBe('exists');
  });

  test('交换机：不存在以 not_found 失败；只差大小写的以 exists 失败', async () => {
    expect((await rejection(createVm(params({ switchName: 'deepsea-sw2' }), opts()))).code).toBe('not_found');
    hv.addSwitch('DEEPSEA-SW3', 'Private');
    expect((await rejection(createVm(params({ name: 'deepsea-vm-000000000003', switchName: 'deepsea-sw3' }), opts()))).code).toBe('exists');
  });

  test('路由 VM 的 trunk 交换机不是 Private：以 exists 失败；上行交换机不查类型', async () => {
    hv.addSwitch('Default Switch', 'Internal');
    hv.addSwitch('deepsea-int', 'Internal');
    const p = { name: 'deepsea-router', switchName: 'deepsea-int', uplinkSwitch: 'Default Switch', baseImage, vmRoot, seedPath: path.win32.join(vmRoot, 'seed.iso'), trunkMac: '02AABBCCDDEE', uplinkMac: '02AABBCCDDEF' };
    expect((await rejection(hv.runner('createRouterVm', p))).code).toBe('exists');
    expect(hv.vm('deepsea-router')).toBeUndefined();
    await hv.runner('createRouterVm', { ...p, switchName: 'deepsea-sw' });
    expect(hv.vm('deepsea-router')?.adapters.map((a) => a.switchName)).toEqual(['deepsea-sw', 'Default Switch']);
  });

  test('参数先过 validateOpParams：不合格以 bad_param 失败，带参数名', async () => {
    const err = await rejection(hv.runner('startVm', { name: 'Bad Name' }));
    expect(err.code).toBe('bad_param');
    expect(err.param).toBe('name');
    expect((await rejection(hv.runner('startVm', { name: 'deepsea-x', extra: 1 }))).code).toBe('bad_param');
  });

  test('注入失败：只让下一次失败，给定错误码，状态不变', async () => {
    hv.failNext('createVm', 'timeout');
    const err = await rejection(createVm(params(), opts()));
    expect(err.code).toBe('timeout');
    expect(hv.vm('deepsea-vm-000000000001')).toBeUndefined();
    await createVm(params(), opts());
    expect(hv.vm('deepsea-vm-000000000001')?.state).toBe('Running');
  });

  test('hold：停住的调用由测试放行后才完成', async () => {
    await createVm(params(), opts());
    await stopVm('deepsea-vm-000000000001', opts());
    const h = hv.hold('startVm');
    let done = false;
    const pending = startVm('deepsea-vm-000000000001', opts()).then(() => (done = true));
    const call = await h.reached;
    expect(call).toEqual({ op: 'startVm', params: { name: 'deepsea-vm-000000000001' } });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    expect(hv.vm('deepsea-vm-000000000001')?.state).toBe('Off');
    h.release();
    await pending;
    expect(hv.vm('deepsea-vm-000000000001')?.state).toBe('Running');
  });

  test('listSwitchVlans：只列这个交换机上 access 模式的 VLAN；路由的 trunk 不算；交换机不在是 not_found（p3b-vm-access 决策 2）', async () => {
    await createVm(params(), opts());
    await createVm(params({ name: 'deepsea-vm-000000000002', vlan: 3 }), opts());
    hv.addSwitch('other-sw', 'Private');
    hv.addVm({ name: 'elsewhere', adapters: [{ name: 'n', switchName: 'other-sw', accessVlan: 9, mode: 'access', macAddress: '00155D000099' }] });
    hv.addVm({ name: 'trunked', adapters: [{ name: 'trunk', switchName: 'DEEPSEA-SW', accessVlan: null, mode: 'trunk', macAddress: '00155D000098' }] });
    hv.addVm({ name: 'manual', adapters: [{ name: 'n', switchName: 'deepsea-sw', accessVlan: 2, mode: 'access', macAddress: '00155D000097' }] });
    const r = (await hv.runner('listSwitchVlans', { switchName: 'deepsea-sw' })) as Array<{ vmName: string; vlan: number }>;
    expect([...r].sort((a, b) => a.vlan - b.vlan)).toEqual([
      { vmName: 'manual', vlan: 2 },
      { vmName: 'deepsea-vm-000000000002', vlan: 3 },
      { vmName: 'deepsea-vm-000000000001', vlan: 7 },
    ]);
    expect((await rejection(hv.runner('listSwitchVlans', { switchName: 'no-such-sw' }))).code).toBe('not_found');
  });

  test('网络：建 Private 交换机和路由 VM；还接着中转端 VM 时不带 keepSwitch 的删除以 exists 失败', async () => {
    hv.addSwitch('Default Switch', 'Internal');
    const routerImage = baseImage;
    const net = await installNetwork({ switchName: 'deepsea-sw9', routerName: 'deepsea-router', routerImage, vmRoot, relayPort: 8443 }, opts());
    expect(net.switchCreated).toBe(true);
    expect(hv.switches.find((s) => s.name === 'deepsea-sw9')?.switchType).toBe('Private');
    expect(hv.vm('deepsea-router')?.adapters.map((a) => [a.name, a.switchName])).toEqual([
      ['trunk', 'deepsea-sw9'],
      ['uplink', 'Default Switch'],
    ]);
    await createVm(params({ switchName: 'deepsea-sw9' }), opts());
    expect((await rejection(removeNetwork({ switchName: 'deepsea-sw9', routerName: 'deepsea-router', vmRoot }, opts()))).code).toBe('exists');
    expect(hv.vm('deepsea-router')).toBeDefined();
    await removeVm('deepsea-vm-000000000001', vmRoot, opts());
    await removeNetwork({ switchName: 'deepsea-sw9', routerName: 'deepsea-router', vmRoot }, opts());
    expect(hv.vm('deepsea-router')).toBeUndefined();
    expect(hv.switches.some((s) => s.name === 'deepsea-sw9')).toBe(false);
  });
});
