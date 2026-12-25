// VLAN 号 → 地址（p3a-vm-infra design.md 决策 6；vm-network-isolation「按 VLAN 号分配地址」）。
//
// VLAN 号 v 的子网是 10.64.0.0 加 4v 起的 /30：网络地址加 1 是网关（路由 VM 在这个 VLAN 上的地址），加 2 是 VM。
// 全部子网都在 10.64.0.0/18 里。
import { validateVlan } from './validate.ts';

/** 一个 VLAN 的地址，都是点分十进制字符串。 */
export interface VlanAddresses {
  vlan: number;
  /** 网络地址，例如 VLAN 2 是 "10.64.0.8"。 */
  network: string;
  /** 前缀长度，总是 30。 */
  prefixLength: 30;
  /** `<network>/30`。 */
  subnet: string;
  /** 网关，也是 DNS 和 deepsea-manager。 */
  gateway: string;
  /** VM 的地址。 */
  vm: string;
}

/** 所有 VM 子网所在的网段。 */
export const VLAN_SUPERNET = '10.64.0.0/18';

/** VLAN 号换算成地址。v 不是 2–4094 的整数时抛 HyperVParamError（参数名 "vlan"）。 */
export function vlanAddresses(v: number): VlanAddresses {
  validateVlan(v);
  const base = (10 << 24) | (64 << 16); // 10.64.0.0
  const net = base + 4 * v;
  const network = ipv4(net);
  return { vlan: v, network, prefixLength: 30, subnet: `${network}/30`, gateway: ipv4(net + 1), vm: ipv4(net + 2) };
}

function ipv4(n: number): string {
  return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.');
}
