// 场景测试：vm-network-isolation / 按 VLAN 号分配地址（"换算"和"越界"）
// 依据：openspec/changes/p3a-vm-infra/specs/vm-network-isolation/spec.md「按 VLAN 号分配地址」；design.md 决策 6。
// "VM 拿到的地址"要真实 VM，放在端到端测试里，不在这里。
import { describe, expect, test } from 'vitest';
import { HyperVParamError } from '../../../src/hyperv/errors.ts';
import { vlanAddresses } from '../../../src/hyperv/vlan.ts';

describe('vm-network-isolation / 按 VLAN 号分配地址 / 换算', () => {
  const cases = [
    { vlan: 2, network: '10.64.0.8', subnet: '10.64.0.8/30', gateway: '10.64.0.9', vm: '10.64.0.10' },
    { vlan: 100, network: '10.64.1.144', subnet: '10.64.1.144/30', gateway: '10.64.1.145', vm: '10.64.1.146' },
    { vlan: 4094, network: '10.64.63.248', subnet: '10.64.63.248/30', gateway: '10.64.63.249', vm: '10.64.63.250' },
  ];
  for (const c of cases) {
    test(`VLAN 号 ${c.vlan} → 子网 ${c.subnet}，网关 ${c.gateway}，VM ${c.vm}`, () => {
      const a = vlanAddresses(c.vlan);
      expect(a.vlan).toBe(c.vlan);
      expect(a.subnet).toBe(c.subnet);
      expect(a.gateway).toBe(c.gateway);
      expect(a.vm).toBe(c.vm);
      expect(a.network).toBe(c.network);
      expect(a.prefixLength).toBe(30);
    });
  }
});

describe('vm-network-isolation / 按 VLAN 号分配地址 / 越界', () => {
  // 规格：1 和 4095 越界；VLAN 号是 2–4094 的整数，所以 0、负数、小数、NaN、无穷也不合格
  for (const v of [1, 4095, 0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    test(`VLAN 号 ${v} 以错误失败`, () => {
      let caught: unknown;
      try {
        vlanAddresses(v);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HyperVParamError);
      expect((caught as HyperVParamError).param).toBe('vlan');
    });
  }
});
