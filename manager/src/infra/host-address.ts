// 宿主机的公网地址（p3b-vm-access design.md 决策 5）和 IPv4 的小工具。
//
// hostPublicAddresses：网卡列表里 IPv4、非内部、不在路由 VM 丢弃集合（PRIVATE_RANGES）里的地址，按数值排序、去重。
// 这些地址交给 installNetwork 的 dropAddresses，VM 就连不到宿主机在公网地址上的端口。
import type { NetworkInterfaceInfo } from 'node:os';
import { PRIVATE_RANGES } from '../hyperv/router-config.ts';

/** 点分十进制的 IPv4（每段 0–255，不带前导零）。 */
const IPV4 = /^(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}$/;

/** 合法的点分十进制 IPv4 返回它的 32 位无符号整数，否则 undefined。 */
export function ipv4ToInt(addr: string): number | undefined {
  if (!IPV4.test(addr)) return undefined;
  return addr.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

/** addr 在 cidr（`a.b.c.d/n`）里。addr 或 cidr 不合规时为 false。 */
export function inCidr(addr: string, cidr: string): boolean {
  const slash = cidr.indexOf('/');
  if (slash < 0) return false;
  const base = ipv4ToInt(cidr.slice(0, slash));
  const bitsText = cidr.slice(slash + 1);
  const bits = /^(3[0-2]|[12]?[0-9])$/.test(bitsText) ? Number(bitsText) : NaN;
  const a = ipv4ToInt(addr);
  if (base === undefined || a === undefined || Number.isNaN(bits)) return false;
  if (bits === 0) return true;
  const size = 2 ** (32 - bits);
  return Math.floor(a / size) === Math.floor(base / size);
}

/** addr 落在路由 VM 的丢弃网段里（私有、保留、组播等）。 */
export function inDropRanges(addr: string): boolean {
  return PRIVATE_RANGES.some((r) => inCidr(addr, r));
}

/** 宿主机的公网 IPv4 地址，按数值排序、去重。interfaces 是 os.networkInterfaces() 的结果。 */
export function hostPublicAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const found = new Map<number, string>();
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const n = ipv4ToInt(info.address);
      if (n === undefined || inDropRanges(info.address)) continue;
      found.set(n, info.address);
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, a]) => a);
}
