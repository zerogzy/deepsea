// 每台 VM 的 seed（p3a-vm-infra design.md 决策 5；vm-provisioning「seed 的内容」）。
//
// 三个 cloud-init 文件都写成 JSON（JSON 是合法的 YAML，cloud-init 按 YAML 读）：
// - user-data：第一行是 `#cloud-config`，换行后是一个 JSON 对象；
// - meta-data、network-config：整个文件是一个 JSON 对象。
// 所以测试可以去掉 user-data 的第一行后用 JSON.parse 解析。
//
// token 只出现在 user-data 的 write_files 里（/etc/deepsea/agent.token），不出现在别的文件和返回值的其他字段里。
import { randomBytes } from 'node:crypto';
import { buildIso } from './iso9660.ts';
import { vlanAddresses } from './vlan.ts';
import type { VlanAddresses } from './vlan.ts';

export interface SeedParams {
  /** VM 名，也是主机名。 */
  name: string;
  /** VLAN 号，2–4094。 */
  vlan: number;
  /** 管理端的中转端口：agent.json 的 managerUrl 是 `wss://deepsea-manager:<relayPort>/agent`。 */
  relayPort: number;
  /** CA 证书 PEM，写进 /etc/deepsea/ca.crt。 */
  caPem: string;
  /** 接入 token，写进 /etc/deepsea/agent.token。 */
  token: string;
}

export interface SeedFiles {
  /** `#cloud-config\n` 加一个 JSON 对象。 */
  userData: string;
  /** JSON：`{"instance-id": "<名字>-<16 位随机十六进制>", "local-hostname": "<名字>"}`。 */
  metaData: string;
  /** JSON：network-config v2。 */
  networkConfig: string;
}

export interface Seed extends SeedFiles {
  /** 卷标 CIDATA 的 ISO，含 user-data、meta-data、network-config 三个文件。 */
  iso: Buffer;
  addresses: VlanAddresses;
}

/** VM 里中转端配置的目录。 */
export const AGENT_CONFIG_DIR = '/etc/deepsea';
/** 镜像里 claude 的安装位置（deepsea 用户原生安装）。 */
export const CLAUDE_PATH = '/home/deepsea/.local/bin/claude';

/**
 * 生成 seed。参数由调用方先校验过（validate.ts）；这里只再检查 vlan 的范围（vlanAddresses 会抛错）。
 * 每次调用的 instance-id 都不同。
 */
export function buildSeed(params: SeedParams): Seed {
  const files = seedFiles(params);
  const iso = buildIso({
    volumeId: 'CIDATA',
    files: [
      { name: 'user-data', data: Buffer.from(files.userData, 'utf8') },
      { name: 'meta-data', data: Buffer.from(files.metaData, 'utf8') },
      { name: 'network-config', data: Buffer.from(files.networkConfig, 'utf8') },
    ],
  });
  return { ...files, iso };
}

/** VM 里 NoCloud 的本地 seed 目录下的 meta-data。 */
export const NOCLOUD_SEED_META_DATA = '/var/lib/cloud/seed/nocloud/meta-data';

/** cloud-init 的 meta-data：instance-id 每次不同（16 位随机十六进制），这样同名重建的 VM 也会重新跑 cloud-init。 */
export function metaDataJson(name: string): string {
  return `${JSON.stringify({ 'instance-id': `${name}-${randomBytes(8).toString('hex')}`, 'local-hostname': name })}\n`;
}

/** 只生成三个文件的文本，不打 ISO（buildSeed 用它）。 */
export function seedFiles(params: SeedParams): SeedFiles & { addresses: VlanAddresses } {
  const addresses = vlanAddresses(params.vlan);
  const metaData = metaDataJson(params.name);
  const agentJson = {
    managerUrl: `wss://deepsea-manager:${params.relayPort}/agent`,
    ca: 'ca.crt',
    tokenFile: 'agent.token',
    claudePath: CLAUDE_PATH,
  };
  const userData = {
    preserve_hostname: false,
    manage_etc_hosts: false,
    bootcmd: [hostsCommand(addresses.gateway)],
    // 只在第一次开机跑：把 /etc/resolv.conf（镜像里是指向 resolved 的符号链接）换成普通文件，带 options edns0
    // （p3b-vm-access design.md 决策 10）。写下的文件留在盘上，seed 弹出、重启之后还在
    runcmd: [resolvConfCommand(addresses.gateway)],
    write_files: [
      { path: `${AGENT_CONFIG_DIR}/agent.json`, owner: 'root:root', permissions: '0644', content: `${JSON.stringify(agentJson)}\n` },
      { path: `${AGENT_CONFIG_DIR}/ca.crt`, owner: 'root:root', permissions: '0644', content: params.caPem },
      // defer：等 users-groups 建好 deepsea 之后、在 final 阶段再写，属主才设得上
      { path: `${AGENT_CONFIG_DIR}/agent.token`, owner: 'deepsea:deepsea', permissions: '0600', defer: true, content: `${params.token}\n` },
      // 弹出 seed 后再开机时，cloud-init 只从这里读 instance-id 来判断缓存的实例还能不能用；读不到就落到 None 数据源，
      // 当成新实例，把网络改成 DHCP（design.md 决策 5「弹出 seed 之后的开机」）。内容和 seed 里的 meta-data 一样，没有 token
      { path: NOCLOUD_SEED_META_DATA, owner: 'root:root', permissions: '0644', content: metaData },
    ],
  };
  const networkConfig = {
    version: 2,
    ethernets: {
      eth0: {
        match: { driver: 'hv_netvsc' },
        'set-name': 'eth0',
        dhcp4: false,
        dhcp6: false,
        'accept-ra': false,
        addresses: [`${addresses.vm}/30`],
        routes: [{ to: 'default', via: addresses.gateway }],
        nameservers: { addresses: [addresses.gateway] },
      },
    },
  };
  return {
    userData: `#cloud-config\n${JSON.stringify(userData, null, 2)}\n`,
    metaData,
    networkConfig: `${JSON.stringify(networkConfig, null, 2)}\n`,
    addresses,
  };
}

/**
 * runcmd 里写 resolv.conf 的那条 shell 命令（p3b-vm-access design.md 决策 10）：把 `nameserver <gateway>` 和
 * `options edns0` 两行写进 `<file>.deepsea`，再 `mv -T` 到 file（file 原来是符号链接时换成普通文件，原来指向的文件不动）。
 * file 默认 /etc/resolv.conf（单元测试换成临时路径）。gateway 不是 IPv4、file 不是普通的绝对路径时抛错。
 */
export function resolvConfCommand(gateway: string, file = '/etc/resolv.conf'): string {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(gateway)) throw new Error('resolvConfCommand: gateway must be an IPv4 address');
  if (!/^\/[A-Za-z0-9._/-]+$/.test(file)) throw new Error('resolvConfCommand: file must be a plain absolute path');
  const tmp = `${file}.deepsea`;
  return `printf '%s\\n' 'nameserver ${gateway}' 'options edns0' > '${tmp}' && mv -T '${tmp}' '${file}'`;
}

/**
 * bootcmd 里维护 /etc/hosts 的那条 shell 命令：删掉旧的 deepsea-manager 行，再追加 `<gateway> deepsea-manager`。
 * 幂等：连跑多次，文件里只有一行 deepsea-manager。hostsFile 默认 /etc/hosts（单元测试换成临时文件）。
 */
export function hostsCommand(gateway: string, hostsFile = '/etc/hosts'): string {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(gateway)) throw new Error('hostsCommand: gateway must be an IPv4 address');
  if (!/^\/[A-Za-z0-9._/-]+$/.test(hostsFile)) throw new Error('hostsCommand: hostsFile must be a plain absolute path');
  return `sed -i -E '/[[:space:]]deepsea-manager([[:space:]]|$)/d' '${hostsFile}' && printf '%s\\n' '${gateway} deepsea-manager' >> '${hostsFile}'`;
}
