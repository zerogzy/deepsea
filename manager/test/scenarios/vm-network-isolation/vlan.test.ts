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

describe('vm-network-isolation / 按 VLAN 号分配地址 / 全部子网', () => {
  // 需求：所有 VM 的子网都在 10.64.0.0/18 里，互不重叠（审查 C1-5）
  test('VLAN 号 2–4094 的子网都在 10.64.0.0/18 里，网络地址两两不同', () => {
    const toInt = (a: string): number => a.split('.').reduce((n, p) => n * 256 + Number(p), 0);
    const base = toInt('10.64.0.0');
    const size = 2 ** (32 - 18);
    const seen = new Set<number>();
    for (let v = 2; v <= 4094; v++) {
      const a = vlanAddresses(v);
      const net = toInt(a.network);
      expect(a.prefixLength).toBe(30);
      expect(net % 4, `VLAN ${v}: ${a.subnet} 不是 /30 的边界`).toBe(0);
      // 整个 /30（网络地址到广播地址）都在 /18 里
      expect(net >= base && net + 3 < base + size, `VLAN ${v}: ${a.subnet} 不在 10.64.0.0/18 里`).toBe(true);
      expect(seen.has(net), `VLAN ${v}: ${a.subnet} 和别的 VLAN 重复`).toBe(false);
      seen.add(net);
    }
    expect(seen.size).toBe(4093);
  });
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
