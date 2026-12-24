// 中转端入口只接受 VM 网络来的连接（p3b-vm-access design.md 决策 6；规格 gateway-routing「中转端入口只接受 VM 网络来的连接」）。
//
// 设置 agentEntry.allowFrom 为 vm-network 时，中转端入口每来一条 TCP 连接，在 TLS 握手之前查来源地址：必须落在宿主机网卡
// `vEthernet (<上行交换机名>)` 的 IPv4 网段里（地址和掩码现读，结果缓存 AGENT_SOURCE_CACHE_MS）。
// - 不在网段里（含回环）：拒绝，记日志 agent_entry_rejected（带来源地址，没有凭据——这时还没握手，也拿不到凭据）；
// - 找不到这张网卡：全部拒绝，告警 agent_entry_no_vm_network，网卡出现之前只告警一次。
// 设为 any 时不查。改设置立即生效（setAllowFrom）。不依赖宿主机防火墙。
import { networkInterfaces as osNetworkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import type { Socket } from 'node:net';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import { ipv4ToInt } from './host-address.ts';

export type AllowFrom = 'vm-network' | 'any';
export const ALLOW_FROM_VALUES: readonly AllowFrom[] = ['vm-network', 'any'];

/** 网卡网段的缓存时长。 */
export const AGENT_SOURCE_CACHE_MS = 5_000;

export interface AgentSourceFilterOptions {
  allowFrom: AllowFrom;
  /** 上行交换机名，网卡名是 `vEthernet (<它>)`。 */
  uplinkSwitch: string;
  store: Store;
  clock: Clock;
  logger: Logger;
  /** 宿主机的网卡列表，默认 os.networkInterfaces。测试注入。 */
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** 连接的来源地址，默认 socket.remoteAddress。测试注入（真实连接都来自 127.0.0.1）。 */
  remoteAddress?: (socket: Socket) => string | undefined;
}

export interface AgentSourceFilter {
  /** 这条连接能不能继续（false 时调用方 destroy 它）。 */
  accept(socket: Socket): boolean;
  setAllowFrom(v: AllowFrom): void;
}

/** IPv4 的网段（网络地址和掩码，都是 32 位无符号整数）。 */
interface Subnet {
  network: number;
  mask: number;
}

/** 掩码文字转成整数；不是连续的 1 时为 undefined。 */
function maskOf(netmask: string): number | undefined {
  const m = ipv4ToInt(netmask);
  if (m === undefined) return undefined;
  // 连续的 1 后面跟连续的 0
  const inv = ~m >>> 0;
  return (inv & (inv + 1)) === 0 ? m : undefined;
}

/** 来源地址规范化：IPv4 映射的 IPv6（::ffff:a.b.c.d）取出 IPv4；别的 IPv6 为 undefined（VM 网络只有 IPv4）。 */
function sourceIpv4(addr: string | undefined): number | undefined {
  if (addr === undefined) return undefined;
  const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr)?.[1] ?? addr;
  return ipv4ToInt(v4);
}

export function createAgentSourceFilter(options: AgentSourceFilterOptions): AgentSourceFilter {
  const { store, clock, logger } = options;
  const ifName = `vEthernet (${options.uplinkSwitch})`;
  const readInterfaces = options.networkInterfaces ?? osNetworkInterfaces;
  const remoteOf = options.remoteAddress ?? ((socket: Socket) => socket.remoteAddress);
  let allowFrom = options.allowFrom;
  let cached: { at: number; subnets: Subnet[] | undefined } | undefined;
  /** 已经告过"找不到网卡"、网卡还没出现。 */
  let alerted = false;

  /** 这张网卡上的 IPv4 网段；没有这张网卡（或上面没有 IPv4）时为 undefined。 */
  const subnets = (): Subnet[] | undefined => {
    const now = clock.now();
    if (cached !== undefined && now - cached.at < AGENT_SOURCE_CACHE_MS) return cached.subnets;
    let list: NetworkInterfaceInfo[] | undefined;
    try {
      list = readInterfaces()[ifName];
    } catch {
      list = undefined;
    }
    const found: Subnet[] = [];
    for (const nic of list ?? []) {
      if (nic.family !== 'IPv4') continue;
      const addr = ipv4ToInt(nic.address);
      const mask = maskOf(nic.netmask);
      if (addr === undefined || mask === undefined) continue;
      found.push({ network: (addr & mask) >>> 0, mask });
    }
    cached = { at: now, subnets: found.length > 0 ? found : undefined };
    return cached.subnets;
  };

  return {
    accept(socket) {
      if (allowFrom === 'any') return true;
      const nets = subnets();
      const from = remoteOf(socket);
      if (nets === undefined) {
        logger.warn('agent_entry_rejected', { from: from ?? null, reason: 'no_vm_network', interface: ifName });
        if (!alerted) {
          alerted = true;
          store.alerts.insert({ at: clock.now(), kind: 'agent_entry_no_vm_network', vmId: null, subAccountId: null, source: null, detail: { interface: ifName } });
        }
        return false;
      }
      alerted = false;
      const ip = sourceIpv4(from);
      if (ip !== undefined && nets.some((n) => ((ip & n.mask) >>> 0) === n.network)) return true;
      logger.warn('agent_entry_rejected', { from: from ?? null, reason: 'not_vm_network' });
      return false;
    },
    setAllowFrom(v) {
      allowFrom = v;
    },
  };
}
