// 路由 VM 的配置和 seed（p3a-vm-infra design.md 决策 8；vm-network-isolation 全部需求）。
//
// 路由 VM 用路由镜像建，镜像里带着不依赖中转端口的东西（见 manager/hyperv/guest/router/）：
// - /etc/nftables.conf：开机最早加载的"全部丢弃"规则集，seed 里的规则集加载之前路由 VM 什么都不转发、不回应；
// - deepsea-router.service：cloud-init 写完 seed 的文件之后，加载 seed 里的 nftables 规则集、用 `ip -batch` 建 VLAN 子接口、
//   跑一次网关跟踪；
// - deepsea-router-gateway 脚本和每 10 秒一次的 timer；
// - dnsmasq（只在 vl* 上服务）。
// 这个模块生成依赖中转端口和网卡 MAC 的部分，经路由 VM 自己的 seed 写进去。
//
// nftables 的结构（table inet deepsea，IPv4 和 IPv6 都过它）：
// - 集合 vm_addr（ifname . ipv4_addr）：每个 VLAN 子接口 vl<v> 和它的 VM 地址；
// - 集合 gw_addr（ifname . ipv4_addr）：每个 vl<v> 和它的网关地址；
// - 集合 private（ipv4_addr，区间）：10/8、172.16/12、192.168/16、169.254/16、100.64/10；
// - 集合 host_target（ipv4_addr）：只放一个元素，上行的默认网关（宿主机），由网关跟踪脚本维护；
// - 链 relay_target（普通链）：只有一条规则 `meta l4proto tcp dnat ip to <host_target>:<中转端口>`，由网关跟踪脚本整条替换
//   （nft 要求带端口的 dnat 前面有传输层协议的匹配，2026-12-24 在 nftables 1.0.9 上实测）；
// - 链 antispoof（prerouting，优先级 raw 之前）：从 vl* 进来的 IPv6 丢弃；`iifname . ip saddr` 不在 vm_addr 里的丢弃；
// - 链 relay_dnat（nat prerouting）：`iifname . ip daddr` 在 gw_addr 里、TCP、目标端口是中转端口的，jump relay_target；
// - 链 input（默认丢弃）：回环、established/related、本 VLAN 网关地址的 UDP/TCP 53、上行接口的 DHCP 回应；
// - 链 forward（默认丢弃）：established/related；vl* 到 uplink0：经 DNAT 去 host_target 中转端口的放行，
//   去 private 的丢弃，去 host_target 的丢弃，其余 IPv4 放行；
// - 链 postrouting（nat）：出 uplink0 的 masquerade。
//
// 网关跟踪脚本 manager/hyperv/guest/router/deepsea-router-gateway（bash）的约定：
// - 从环境变量 DEEPSEA_ROUTER_CONF 指的文件（默认 /etc/deepsea-router/relay.env）读 `RELAY_PORT=<端口>`；
//   文件不存在、没有这一项、不是 1–65535 的数字：不调用 ip 和 nft，退出码非 0；
// - 运行 `ip -4 route show default dev uplink0`，取第一行 `via` 后面的地址作为新网关 B（多条默认路由只看第一行）；
// - 运行 `nft list set inet deepsea host_target`，取 `elements = { A }` 里的地址作为当前值 A（没有 elements 就是空）；
// - B 等于 A：不再调用 nft，退出码 0；
// - 没有默认路由：不改，退出码 0；
// - B 不是合法的点分十进制 IPv4 地址（含某段带前导零、大于 255）：不改，退出码非 0；
// - `nft -f -` 失败：退出码非 0；
// - B 不等于 A：只调用一次 `nft -f -`，stdin 是一个事务，正好这四行（顺序不变）：
//     flush chain inet deepsea relay_target
//     add rule inet deepsea relay_target meta l4proto tcp dnat ip to <B>:<端口>
//     flush set inet deepsea host_target
//     add element inet deepsea host_target { <B> }
//   成功退出码 0。
import { createHash } from 'node:crypto';
import { HyperVParamError } from './errors.ts';
import { buildIso } from './iso9660.ts';
import { metaDataJson } from './seed.ts';
import { checkRule, RULES, VLAN_MAX, VLAN_MIN } from './validate.ts';
import { vlanAddresses } from './vlan.ts';

export interface RouterConfigParams {
  /** 管理端的中转端口。 */
  relayPort: number;
  /** trunk 网卡（接 Private 交换机）的 MAC，12 位大写十六进制，不带分隔符。 */
  trunkMac: string;
  /** 上行网卡（接 Default Switch）的 MAC。 */
  uplinkMac: string;
  /**
   * 另外要丢弃的地址（宿主机的公网 IPv4，p3b-vm-access design.md 决策 5）：每项是点分十进制的 IPv4 地址，最多 64 个。
   * 不合规时以 HyperVParamError（参数名 dropAddresses）失败。
   */
  dropAddresses?: readonly string[];
}

export interface RouterConfig {
  /** `ip -batch` 的输入：建 vl2–vl4094 共 4093 个子接口，配上各自的网关地址 /30，并 up。 */
  vlanBatch: string;
  /** 完整的 nftables 规则集（`nft -f` 的输入），中转端口已写进去。 */
  nftRuleset: string;
  /** dnsmasq 的配置片段（/etc/dnsmasq.d/deepsea.conf）。 */
  dnsmasqConf: string;
  /** 路由 VM 的 network-config v2（JSON）：按 MAC 匹配两张网卡，命名为 trunk0、uplink0；uplink0 用 DHCP，trunk0 不配地址。 */
  networkConfig: string;
  /** /etc/deepsea-router/relay.env：`RELAY_PORT=<端口>`。 */
  relayEnv: string;
}

/** forward 规则里丢弃的私有和保留地址段（VM 不能访问内网）。防伪造源地址用的是 vm_addr 集合，不用它。 */
export const PRIVATE_RANGES = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
] as const;

/** dropAddresses 最多几个（p3b-vm-access design.md 决策 5）。 */
export const MAX_DROP_ADDRESSES = 64;

/** 校验 dropAddresses：每项是点分十进制的 IPv4（不带前导零），最多 64 个。错误信息里不带地址。 */
export function validateDropAddresses(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new HyperVParamError('dropAddresses', 'must be an array of IPv4 addresses');
  if (value.length > MAX_DROP_ADDRESSES) throw new HyperVParamError('dropAddresses', `at most ${MAX_DROP_ADDRESSES} addresses`);
  const out: string[] = [];
  for (const a of value as unknown[]) {
    if (typeof a !== 'string' || !checkRule(RULES.ipv4, a)) throw new HyperVParamError('dropAddresses', 'each item must be a dotted-quad IPv4 address');
    if (!out.includes(a)) out.push(a);
  }
  return out;
}

/** 所有 VLAN 号，2–4094。 */
function allVlans(): number[] {
  return Array.from({ length: VLAN_MAX - VLAN_MIN + 1 }, (_, i) => VLAN_MIN + i);
}

/** `AABBCCDDEEFF` → `aa:bb:cc:dd:ee:ff`（netplan 的写法）。 */
export function macColons(mac: string): string {
  if (!checkRule(RULES.mac, mac)) throw new HyperVParamError('mac', 'must be 12 upper-case hex digits');
  return mac.toLowerCase().replace(/(..)(?!$)/g, '$1:');
}

/** `ip -batch` 的输入：每个 VLAN 建子接口、配网关地址、up。 */
export function vlanBatch(): string {
  const lines: string[] = [];
  for (const v of allVlans()) {
    const a = vlanAddresses(v);
    lines.push(`link add link trunk0 name vl${v} type vlan id ${v}`, `addr add ${a.gateway}/30 dev vl${v}`, `link set vl${v} up`);
  }
  return `${lines.join('\n')}\n`;
}

/** 完整的 nftables 规则集，结构见文件头注释。 */
export function nftRuleset(relayPort: number, dropAddresses?: readonly string[]): string {
  if (!Number.isInteger(relayPort) || relayPort < 1 || relayPort > 65535) throw new HyperVParamError('relayPort', 'must be an integer 1-65535');
  const drops = validateDropAddresses(dropAddresses);
  const vms = allVlans().map((v) => `"vl${v}" . ${vlanAddresses(v).vm}`);
  const gws = allVlans().map((v) => `"vl${v}" . ${vlanAddresses(v).gateway}`);
  const elements = (items: string[]): string => items.join(',\n      ');
  return `#!/usr/sbin/nft -f
# 由 manager/src/hyperv/router-config.ts 生成，不要手改。中转端口 ${relayPort}。
flush ruleset

table inet deepsea {
  set vm_addr {
    type ifname . ipv4_addr
    elements = {
      ${elements(vms)}
    }
  }

  set gw_addr {
    type ifname . ipv4_addr
    elements = {
      ${elements(gws)}
    }
  }

  set private {
    type ipv4_addr
    flags interval
    elements = { ${PRIVATE_RANGES.join(', ')} }
  }

  # 宿主机的公网地址（p3b-vm-access design.md 决策 5），VM 去这些地址的包丢掉；空时不写 elements
  set host_public {
    type ipv4_addr${drops.length === 0 ? '' : `
    elements = { ${drops.join(', ')} }`}
  }

  # 上行的默认网关（宿主机），只放一个元素，由 deepsea-router-gateway 维护
  set host_target {
    type ipv4_addr
  }

  # 只有一条规则：meta l4proto tcp dnat ip to <host_target>:${relayPort}，由 deepsea-router-gateway 整条替换
  chain relay_target {
  }

  # 防伪造源地址：VLAN 一侧只接受源地址是本 VLAN 的 VM 地址的 IPv4 包；IPv6 一律丢弃
  chain antispoof {
    type filter hook prerouting priority raw - 10; policy accept;
    iifname "vl*" meta nfproto ipv6 drop
    iifname "vl*" iifname . ip saddr != @vm_addr drop
  }

  chain relay_dnat {
    type nat hook prerouting priority dstnat; policy accept;
    iifname "vl*" iifname . ip daddr @gw_addr tcp dport ${relayPort} jump relay_target
  }

  chain input {
    type filter hook input priority filter; policy drop;
    iif "lo" accept
    ct state invalid drop
    ct state established,related accept
    iifname "vl*" iifname . ip daddr @gw_addr udp dport 53 accept
    iifname "vl*" iifname . ip daddr @gw_addr tcp dport 53 accept
    iifname "uplink0" udp sport 67 udp dport 68 accept
  }

  chain forward {
    type filter hook forward priority filter; policy drop;
    ct state invalid drop
    ct state established,related accept
    iifname "vl*" oifname "uplink0" ct status dnat ip daddr @host_target tcp dport ${relayPort} accept
    iifname "vl*" oifname "uplink0" ip daddr @private drop
    iifname "vl*" oifname "uplink0" ip daddr @host_target drop
    iifname "vl*" oifname "uplink0" ip daddr @host_public drop
    iifname "vl*" oifname "uplink0" meta nfproto ipv4 accept
  }

  chain output {
    type filter hook output priority filter; policy accept;
  }

  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    oifname "uplink0" masquerade
  }
}
`;
}

/** dnsmasq 的配置：只在 vl* 上服务，不对上行和回环服务；上游用 systemd-resolved 从上行 DHCP 拿到的服务器。 */
export function dnsmasqConf(): string {
  return `# 由 manager/src/hyperv/router-config.ts 生成。只在 VLAN 一侧服务 DNS，不做 DHCP。
interface=vl*
except-interface=uplink0
except-interface=lo
bind-dynamic
no-dhcp-interface=
resolv-file=/run/systemd/resolve/resolv.conf
domain-needed
bogus-priv
no-hosts
cache-size=1000
`;
}

/** 生成路由 VM 依赖中转端口和 MAC 的配置。 */
export function routerConfig(params: RouterConfigParams): RouterConfig {
  const trunk = macColons(params.trunkMac);
  const uplink = macColons(params.uplinkMac);
  const networkConfig = {
    version: 2,
    ethernets: {
      trunk0: { match: { macaddress: trunk }, 'set-name': 'trunk0', dhcp4: false, dhcp6: false, 'accept-ra': false, 'link-local': [] },
      uplink0: { match: { macaddress: uplink }, 'set-name': 'uplink0', dhcp4: true, dhcp6: false, 'accept-ra': false, 'link-local': [] },
    },
  };
  return {
    vlanBatch: vlanBatch(),
    nftRuleset: nftRuleset(params.relayPort, params.dropAddresses),
    dnsmasqConf: dnsmasqConf(),
    networkConfig: `${JSON.stringify(networkConfig, null, 2)}\n`,
    relayEnv: `RELAY_PORT=${params.relayPort}\n`,
  };
}

export interface RouterSeed extends RouterConfig {
  /** `#cloud-config` 加一个 JSON 对象：write_files 写入上面的文件。 */
  userData: string;
  /** JSON：instance-id、local-hostname。 */
  metaData: string;
  /** 卷标 CIDATA 的 ISO，含 user-data、meta-data、network-config。 */
  iso: Buffer;
}

/** 路由 VM 里 seed 写的文件。 */
export const ROUTER_FILES = {
  vlanBatch: '/etc/deepsea-router/vlans.batch',
  nftRuleset: '/etc/deepsea-router/nftables.conf',
  dnsmasqConf: '/etc/dnsmasq.d/deepsea.conf',
  relayEnv: '/etc/deepsea-router/relay.env',
} as const;

/** 生成路由 VM 的 seed。name 是路由 VM 名（也是主机名）。 */
export function routerSeed(name: string, params: RouterConfigParams): RouterSeed {
  const config = routerConfig(params);
  const file = (p: string, content: string) => ({ path: p, owner: 'root:root', permissions: '0644', content });
  const userData = {
    preserve_hostname: false,
    write_files: [
      file(ROUTER_FILES.vlanBatch, config.vlanBatch),
      file(ROUTER_FILES.nftRuleset, config.nftRuleset),
      file(ROUTER_FILES.dnsmasqConf, config.dnsmasqConf),
      file(ROUTER_FILES.relayEnv, config.relayEnv),
    ],
  };
  const text = `#cloud-config\n${JSON.stringify(userData)}\n`;
  const metaData = metaDataJson(name);
  const iso = buildIso({
    volumeId: 'CIDATA',
    files: [
      { name: 'user-data', data: Buffer.from(text, 'utf8') },
      { name: 'meta-data', data: Buffer.from(metaData, 'utf8') },
      { name: 'network-config', data: Buffer.from(config.networkConfig, 'utf8') },
    ],
  });
  return { ...config, userData: text, metaData, iso };
}

/** 由路由 VM 名算出两张网卡的固定 MAC（本地管理位为 1、单播），同一个名字每次得到同样的值。 */
export function routerMacs(name: string): { trunkMac: string; uplinkMac: string } {
  const mac = (role: string): string => {
    const h = createHash('sha256').update(`deepsea-router:${name}:${role}`).digest();
    h[0] = (h[0]! & 0xfc) | 0x02; // 本地管理、单播
    return h.subarray(0, 6).toString('hex').toUpperCase();
  };
  return { trunkMac: mac('trunk'), uplinkMac: mac('uplink') };
}
