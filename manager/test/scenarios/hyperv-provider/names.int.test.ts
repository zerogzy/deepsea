// 场景测试：hyperv-provider / Hyper-V 上的 VM 名和保存的数据
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「Hyper-V 上的 VM 名和保存的数据」；
//       design.md 决策 2（VM 名 deepsea-<vmId>，管理员填的名字只显示、不交给 Hyper-V；providerData {v:1, name, vlan}，
//       之后的 ejectSeed、restart、destroy、state 分别调 P3a 的 ejectSeed、restartVm、removeVm、getVmState）。
//
// vmId 由管理端生成，场景里的 vm-0123456789ab 只是举例：按实际返回的 ID 断言 deepsea-<ID>。
// 弹出 seed 走真实流程（用 seed 里的接入凭据连中转端入口，管理端在中转端第一次连上时弹出）；重启、销毁走后台 API；
// 查状态管理端现在没有调用方（P2 的 VmProvider.state），这里直接调 m.provider.state（管理端实际用的那个实现）。
import { afterEach, describe, expect, test } from 'vitest';
import { mustConnectAgent } from '../helpers.ts';
import {
  createVmApi,
  createVmCall,
  destroyVm,
  getVm,
  HV_TEST_TIMEOUT_MS,
  readSeed,
  startHvEnv,
  vmNameOf,
  waitCreated,
} from './helpers.ts';
import type { HvEnv } from './helpers.ts';

const DISPLAY_NAME = '张三的机器';

let env: HvEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

describe('hyperv-provider / Hyper-V 上的 VM 名和保存的数据', () => {
  test(
    'hyperv-provider / Hyper-V 上的 VM 名和保存的数据 / 建一台 VM',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const vmId = await createVmApi(s, DISPLAY_NAME);
      const pd = await waitCreated(m, vmId);
      const name = vmNameOf(vmId);

      // Hyper-V 上建出的 VM 名是 deepsea-<vmId>
      const call = createVmCall(hv, name);
      expect(hv.vm(name), `Hyper-V 上有 ${name}`).toBeDefined();
      expect(hv.vms.map((v) => v.name)).toEqual([name]);

      // 保存的数据：{v: 1, name, vlan}，vlan 是 2 到 4094 的整数，和交给 Hyper-V 的一致
      expect(pd).toEqual({ v: 1, name, vlan: expect.any(Number) });
      expect(Number.isInteger(pd.vlan)).toBe(true);
      expect(pd.vlan).toBeGreaterThanOrEqual(2);
      expect(pd.vlan).toBeLessThanOrEqual(4094);
      expect(call.params['vlan']).toBe(pd.vlan);

      // 管理员填的名字只用来显示，不出现在任何交给 Hyper-V 的参数里，也不在 seed 里
      expect((await getVm(s, vmId)).name).toBe(DISPLAY_NAME);
      expect(JSON.stringify(hv.calls)).not.toContain(DISPLAY_NAME);
      expect(JSON.stringify(hv.calls)).not.toContain('张三');
      expect(readSeed(call.params['seedPath']).allText).not.toContain('张三');
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / Hyper-V 上的 VM 名和保存的数据 / 之后的操作按保存的名字',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const vmId = await createVmApi(s, DISPLAY_NAME);
      const pd = await waitCreated(m, vmId);
      const name = vmNameOf(vmId);
      const { token } = readSeed(createVmCall(hv, name).params['seedPath']);
      const before = hv.calls.length;

      // 弹出 seed：中转端第一次连上时管理端调 ejectSeed
      const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
      const ejected = m.waitForLog('seed_ejected', (e) => e.vmId === vmId);
      const agent = await mustConnectAgent(m, token);
      await online;
      await ejected;

      // 重启
      const r = await s.post(`/admin/api/vms/${vmId}/restart`);
      expect(r.status, `重启（error=${String(r.body?.error)}）`).toBe(200);

      // 查状态（管理端实际用的实现，传数据库里存的 providerData）
      expect(await m.provider.state(vmId, m.store.vms.get(vmId)!.providerData)).toBe('running');

      // 销毁之前让中转端下线：在线时管理端会发 agent.logout 等 30 秒，原始连接不回
      const offline = m.waitForLog('agent_offline', (e) => e.agentId === vmId);
      agent.terminate();
      await agent.closed;
      await offline;
      const d = await destroyVm(s, vmId, DISPLAY_NAME);
      expect(d.status, `销毁（error=${String(d.body?.error)}）`).toBe(200);
      expect(d.body.state).toBe('destroyed');

      const later = hv.calls.slice(before);
      for (const op of ['ejectSeed', 'restartVm', 'getVmState', 'removeVm'] as const) {
        const hits = later.filter((c) => c.op === op);
        expect(hits.length, `Hyper-V 收到了 ${op}`).toBeGreaterThan(0);
        for (const c of hits) expect(c.params['name'], `${op} 的 name`).toBe(name);
      }
      // 每个带名字的操作用的都是这个名字（listVms 按前缀查，前缀就是这个名字）
      for (const c of later) {
        if ('name' in c.params) expect(c.params['name'], `${c.op} 的 name`).toBe(pd.name);
        if (c.op === 'listVms') expect(c.params['prefix'], 'listVms 的 prefix').toBe(name);
      }
      expect(JSON.stringify(later)).not.toContain('张三');
      expect(hv.vm(name), '销毁后 Hyper-V 上没有这台 VM').toBeUndefined();
    },
    HV_TEST_TIMEOUT_MS,
  );
});
