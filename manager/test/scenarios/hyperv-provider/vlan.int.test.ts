// 场景测试：hyperv-provider / VLAN 号的分配
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「VLAN 号的分配」；
//       design.md 决策 2（建之前现查 list-switch-vlans {switchName}，加上进程内正在建的号，取 2–4094 最小空号；
//       取号和登记在同一个同步段里；建完去掉登记；不靠数据库；没有空号时 create 以 HyperVOpError('hyperv') 失败）。
//
// "交换机上已有的网卡"用假 Hyper-V 的 addVm 塞进去（数据库里没有记录），或经管理端建出来。
// "同时建两台"用 hv.hold('createVm') 让第一台停在建 VM 那一步，再建第二台（不用延时赛跑）。
import { afterEach, describe, expect, test } from 'vitest';
import type { FakeAdapter } from '../../../../packages/test-kit/src/index.ts';
import {
  createVmApi,
  createVmCall,
  destroyVm,
  HV_TEST_TIMEOUT_MS,
  startHvEnv,
  SWITCH,
  vmNameOf,
  waitCall,
  waitCreated,
  waitCreateFailed,
} from './helpers.ts';
import type { HvEnv } from './helpers.ts';

let env: HvEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

function accessAdapter(vlan: number): FakeAdapter {
  return {
    name: `Network Adapter ${vlan}`,
    switchName: SWITCH,
    accessVlan: vlan,
    mode: 'access',
    macAddress: `00155DF${vlan.toString(16).toUpperCase().padStart(5, '0')}`,
  };
}

/** 这台 VM 在 Hyper-V 上的网卡 VLAN、交给 createVm 的 VLAN、保存的 VLAN，三者一致时返回它。 */
async function vlanOf(e: HvEnv, vmId: string): Promise<number> {
  const pd = await waitCreated(e.m, vmId);
  const name = vmNameOf(vmId);
  const call = createVmCall(e.hv, name);
  expect(call.params['vlan'], `${name} 交给 createVm 的 vlan`).toBe(pd.vlan);
  expect(e.hv.vm(name)?.adapters.map((a) => a.accessVlan), `${name} 的网卡`).toEqual([pd.vlan]);
  return pd.vlan;
}

describe('hyperv-provider / VLAN 号的分配', () => {
  test(
    'hyperv-provider / VLAN 号的分配 / 第一台',
    async () => {
      env = await startHvEnv();
      const vmId = await createVmApi(env.s, 'vm-a');
      expect(await vlanOf(env, vmId)).toBe(2);
      // 建之前现查了 DeepSea 交换机上的 VLAN
      const listIdx = env.hv.calls.findIndex((c) => c.op === 'listSwitchVlans');
      const createIdx = env.hv.calls.findIndex((c) => c.op === 'createVm');
      expect(listIdx, '调了 listSwitchVlans').toBeGreaterThanOrEqual(0);
      expect(listIdx, 'listSwitchVlans 在 createVm 之前').toBeLessThan(createIdx);
      expect(env.hv.calls[listIdx]!.params).toEqual({ switchName: SWITCH });
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / VLAN 号的分配 / 补空号',
    async () => {
      env = await startHvEnv();
      const { s, hv } = env;
      // 经管理端依次建三台（2、3、4），销毁中间那台，交换机上剩 VLAN 2 和 4
      const a = await createVmApi(s, 'vm-a');
      expect(await vlanOf(env, a)).toBe(2);
      const b = await createVmApi(s, 'vm-b');
      expect(await vlanOf(env, b)).toBe(3);
      const c = await createVmApi(s, 'vm-c');
      expect(await vlanOf(env, c)).toBe(4);
      const d = await destroyVm(s, b, 'vm-b');
      expect(d.status, `销毁 vm-b（error=${String(d.body?.error)}）`).toBe(200);
      const onSwitch = hv.vms.flatMap((v) => v.adapters.filter((x) => x.switchName === 'deepsea-sw').map((x) => x.accessVlan));
      expect(onSwitch.sort(), '前提：交换机上是 VLAN 2 和 4').toEqual([2, 4]);

      const e = await createVmApi(s, 'vm-d');
      expect(await vlanOf(env, e)).toBe(3);
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / VLAN 号的分配 / 同时建两台',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const h = hv.hold('createVm');
      const a = await createVmApi(s, 'vm-a');
      // 第一台停在建 VM 那一步（已经拿到号、还没建出来，交换机上查不到它）
      const heldCall = await h.reached;
      expect(heldCall.params['name']).toBe(vmNameOf(a));
      expect(hv.vm(vmNameOf(a)), '前提：第一台还没建出来').toBeUndefined();

      const b = await createVmApi(s, 'vm-b');
      // 第二台不被 hold：建完了，第一台仍停着
      const vb = await vlanOf(env, b);
      expect(m.store.vms.get(a)!.providerData, '前提：第一台还没建完').toBeNull();

      h.release();
      const va = await vlanOf(env, a);
      expect(va).not.toBe(vb);
      expect([va, vb].sort()).toEqual([2, 3]);
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / VLAN 号的分配 / 数据库里没有记录的 VM 占着的号也避开',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const orphan = 'deepsea-vm-ffffffffffff';
      hv.addVm({ name: orphan, adapters: [accessAdapter(2)] });
      expect(m.store.vms.get('vm-ffffffffffff'), '前提：数据库里没有这台').toBeUndefined();

      const vmId = await createVmApi(s, 'vm-a');
      expect(await vlanOf(env, vmId)).toBe(3);
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / VLAN 号的分配 / 没有空号',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      // 一台数据库里没有的 VM，网卡占满 2 到 4094
      const adapters: FakeAdapter[] = [];
      for (let v = 2; v <= 4094; v++) adapters.push(accessAdapter(v));
      hv.addVm({ name: 'deepsea-vm-eeeeeeeeeeee', adapters });

      const vmId = await createVmApi(s, 'vm-a');
      await waitCreateFailed(m, vmId);
      expect(m.store.vms.get(vmId)!.createFailed).toBe('provider_error');
      // Hyper-V 上没有建出新的 VM
      expect(hv.count('createVm')).toBe(0);
      expect(hv.vms.map((v) => v.name)).toEqual(['deepsea-vm-eeeeeeeeeeee']);
      expect(hv.vm(vmNameOf(vmId))).toBeUndefined();
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / VLAN 号的分配 / 建失败后号可以再用',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      hv.failNext('createVm', 'hyperv');
      const a = await createVmApi(s, 'vm-a');
      await waitCreateFailed(m, a);
      const failed = await waitCall(hv, (c) => c.op === 'createVm' && c.params['name'] === vmNameOf(a), 'vm-a 的 createVm');
      expect(failed.params['vlan'], '前提：建失败的那台拿到的是 VLAN 2').toBe(2);

      const b = await createVmApi(s, 'vm-b');
      expect(await vlanOf(env, b)).toBe(2);
    },
    HV_TEST_TIMEOUT_MS,
  );
});
