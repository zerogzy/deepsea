// 单元测试：路由 VM 的配置（manager/src/hyperv/router-config.ts，design.md 决策 8）。
// 断言规则集文本里的关键规则；规则真的生效与否在端到端测试里从 VM 里实际去连。
// 2026-12-24 在开发 VM 的独立网络命名空间里用 nftables 1.0.9 加载过一次整套规则集（0.13 秒）和 4093 个子接口（3.4 秒）。
import { describe, expect, test } from 'vitest';
import { readIso } from '../scenarios/vm-provisioning/iso-reader.ts';
import { dnsmasqConf, macColons, nftRuleset, PRIVATE_RANGES, routerConfig, routerMacs, routerSeed, vlanBatch } from '../../src/hyperv/router-config.ts';
import { VLAN_MAX, VLAN_MIN } from '../../src/hyperv/validate.ts';
import { vlanAddresses } from '../../src/hyperv/vlan.ts';

const rules = nftRuleset(8443);

/** 取出某条链的正文。 */
function chain(name: string): string {
  const m = new RegExp(`\\n  chain ${name} \\{\\n([\\s\\S]*?)^  \\}`, 'm').exec(rules);
  if (m === null) throw new Error(`no chain ${name}`);
  return m[1]!;
}

/** 取出某个集合的正文。 */
function set(name: string): string {
  const m = new RegExp(`\\n  set ${name} \\{\\n([\\s\\S]*?)\\n  \\}`).exec(rules);
  if (m === null) throw new Error(`no set ${name}`);
  return m[1]!;
}

describe('nftRuleset', () => {
  test('防伪造源地址：vm_addr 集合含 VLAN 2 和 4094 的 VM 地址，antispoof 按它丢弃', () => {
    expect(set('vm_addr')).toContain('"vl2" . 10.64.0.10');
    expect(set('vm_addr')).toContain('"vl4094" . 10.64.63.250');
    // 网关地址不在 VM 地址集合里（按整个地址比，10.64.0.9 不能误配 10.64.0.90）
    expect(set('vm_addr')).not.toMatch(/ 10\.64\.0\.9(,|\n)/);
    expect(chain('antispoof')).toContain('priority raw - 10');
    expect(chain('antispoof')).toContain('iifname "vl*" iifname . ip saddr != @vm_addr drop');
    expect(chain('antispoof')).toContain('iifname "vl*" meta nfproto ipv6 drop');
  });

  test('vm_addr 和 gw_addr 各正好 4093 项', () => {
    expect(set('vm_addr').match(/"vl\d+" \. /g)).toHaveLength(4093);
    expect(set('gw_addr').match(/"vl\d+" \. /g)).toHaveLength(4093);
  });

  test('vm_addr、gw_addr 逐个 VLAN 核对：vlN 配的正是 vlanAddresses(N) 的 VM 地址和网关地址，没有重复项', () => {
    // input 放行 53、中转端口的 DNAT 都靠 iifname . ip daddr @gw_addr 配对，错一项那个 VLAN 就不通或串到别的 VLAN
    const items = (name: string): string[] => [...set(name).matchAll(/"vl\d+" \. [\d.]+/g)].map((m) => m[0]);
    const vm = items('vm_addr');
    const gw = items('gw_addr');
    const wantVm: string[] = [];
    const wantGw: string[] = [];
    for (let v = VLAN_MIN; v <= VLAN_MAX; v++) {
      const a = vlanAddresses(v);
      wantVm.push(`"vl${v}" . ${a.vm}`);
      wantGw.push(`"vl${v}" . ${a.gateway}`);
    }
    expect(new Set(vm)).toEqual(new Set(wantVm));
    expect(new Set(gw)).toEqual(new Set(wantGw));
    expect(new Set(vm).size).toBe(vm.length);
    expect(new Set(gw).size).toBe(gw.length);
  });

  test('DNAT 只匹配网关地址集合加中转端口', () => {
    const body = chain('relay_dnat');
    expect(body).toContain('type nat hook prerouting priority dstnat');
    const rulesInChain = body.split('\n').slice(1).map((l) => l.trim()).filter((l) => l !== '');
    expect(rulesInChain).toEqual(['iifname "vl*" iifname . ip daddr @gw_addr tcp dport 8443 jump relay_target']);
    // relay_target 开始是空的，由网关跟踪脚本填
    expect(chain('relay_target').trim()).toBe('');
  });

  test('forward 的私有地址集合包含规格列出的 14 个网段（p3b-vm-access 补全），去私有和宿主机的丢弃，VLAN 之间不放行', () => {
    for (const r of PRIVATE_RANGES) expect(set('private')).toContain(r);
    expect([...PRIVATE_RANGES].sort()).toEqual(
      [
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
      ].sort(),
    );
    const body = chain('forward');
    expect(body).toContain('policy drop;');
    const lines = body.split('\n').map((l) => l.trim());
    const dnatAccept = lines.indexOf('iifname "vl*" oifname "uplink0" ct status dnat ip daddr @host_target tcp dport 8443 accept');
    const privateDrop = lines.indexOf('iifname "vl*" oifname "uplink0" ip daddr @private drop');
    const hostDrop = lines.indexOf('iifname "vl*" oifname "uplink0" ip daddr @host_target drop');
    const accept = lines.indexOf('iifname "vl*" oifname "uplink0" meta nfproto ipv4 accept');
    expect(dnatAccept).toBeGreaterThan(0);
    expect(privateDrop).toBeGreaterThan(dnatAccept);
    expect(hostDrop).toBeGreaterThan(privateDrop);
    expect(accept).toBeGreaterThan(hostDrop);
    // 只有出 uplink0 的才可能放行：除 established 外，每条 accept 都限定 oifname "uplink0"
    for (const l of lines.filter((x) => x.endsWith('accept') && !x.startsWith('ct state'))) expect(l).toContain('oifname "uplink0"');
  });

  test('input 默认丢弃，只放行本 VLAN 网关地址的 53 端口', () => {
    const body = chain('input');
    expect(body).toContain('policy drop;');
    const accepts = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.endsWith('accept'));
    expect(accepts).toEqual([
      'iif "lo" accept',
      'ct state established,related accept',
      'iifname "vl*" iifname . ip daddr @gw_addr udp dport 53 accept',
      'iifname "vl*" iifname . ip daddr @gw_addr tcp dport 53 accept',
      'iifname "uplink0" udp sport 67 udp dport 68 accept',
    ]);
  });

  test('出 uplink0 的做 masquerade', () => {
    expect(chain('postrouting')).toContain('oifname "uplink0" masquerade');
  });

  test('中转端口不合法时抛错', () => {
    for (const p of [0, 65536, 1.5]) expect(() => nftRuleset(p)).toThrow(/relayPort/);
  });
});

describe('vlanBatch', () => {
  test('批处理文件正好 4093 个子接口，每个配网关地址并 up', () => {
    const lines = vlanBatch().trim().split('\n');
    expect(lines.filter((l) => l.startsWith('link add '))).toHaveLength(4093);
    expect(lines.filter((l) => l.startsWith('addr add '))).toHaveLength(4093);
    expect(lines.filter((l) => / up$/.test(l))).toHaveLength(4093);
    expect(lines).toContain('link add link trunk0 name vl2 type vlan id 2');
    expect(lines).toContain('addr add 10.64.0.9/30 dev vl2');
    expect(lines).toContain('addr add 10.64.63.249/30 dev vl4094');
    expect(lines.some((l) => / vl1 /.test(l) || / vl4095 /.test(l))).toBe(false);
  });
});

describe('dnsmasqConf', () => {
  test('只在 vl* 上服务，不对 uplink0 和回环服务', () => {
    const c = dnsmasqConf().split('\n');
    expect(c).toContain('interface=vl*');
    expect(c).toContain('except-interface=uplink0');
    expect(c).toContain('except-interface=lo');
    expect(c).toContain('bind-dynamic');
    expect(c).toContain('resolv-file=/run/systemd/resolve/resolv.conf');
    expect(c.some((l) => l.startsWith('dhcp-range'))).toBe(false);
  });
});

describe('routerMacs 和 netplan', () => {
  test('MAC 固定、本地管理位为 1、单播、两张网卡不同', () => {
    const a = routerMacs('deepsea-router');
    expect(routerMacs('deepsea-router')).toEqual(a);
    expect(a.trunkMac).not.toBe(a.uplinkMac);
    for (const m of [a.trunkMac, a.uplinkMac]) {
      expect(m).toMatch(/^[0-9A-F]{12}$/);
      expect(parseInt(m.slice(0, 2), 16) & 0x03).toBe(0x02);
    }
    expect(routerMacs('other')).not.toEqual(a);
  });

  test('netplan 按 MAC 匹配，命名为 trunk0、uplink0；只有 uplink0 用 DHCP', () => {
    const macs = routerMacs('r');
    const nc = JSON.parse(routerConfig({ relayPort: 8443, ...macs }).networkConfig) as { version: number; ethernets: Record<string, Record<string, unknown>> };
    expect(nc.version).toBe(2);
    expect(nc.ethernets.trunk0).toMatchObject({ match: { macaddress: macColons(macs.trunkMac) }, 'set-name': 'trunk0', dhcp4: false, dhcp6: false });
    expect(nc.ethernets.uplink0).toMatchObject({ match: { macaddress: macColons(macs.uplinkMac) }, 'set-name': 'uplink0', dhcp4: true, dhcp6: false });
    expect(macColons('02AABBCCDDEE')).toBe('02:aa:bb:cc:dd:ee');
  });
});

describe('routerSeed', () => {
  test('ISO 里的 user-data 写入四个文件，中转端口写进 relay.env 和规则集', () => {
    const seed = routerSeed('deepsea-router', { relayPort: 9443, ...routerMacs('deepsea-router') });
    const iso = readIso(seed.iso);
    expect(iso.volumeId).toBe('CIDATA');
    const ud = iso.files.find((f) => f.name === 'user-data')!.data.toString('utf8');
    expect(ud.startsWith('#cloud-config\n')).toBe(true);
    const parsed = JSON.parse(ud.slice(ud.indexOf('\n') + 1)) as { write_files: { path: string; content: string }[] };
    const files = Object.fromEntries(parsed.write_files.map((f) => [f.path, f.content]));
    expect(Object.keys(files).sort()).toEqual(['/etc/deepsea-router/nftables.conf', '/etc/deepsea-router/relay.env', '/etc/deepsea-router/vlans.batch', '/etc/dnsmasq.d/deepsea.conf']);
    expect(files['/etc/deepsea-router/relay.env']).toBe('RELAY_PORT=9443\n');
    expect(files['/etc/deepsea-router/nftables.conf']).toContain('tcp dport 9443 jump relay_target');
    const meta = JSON.parse(iso.files.find((f) => f.name === 'meta-data')!.data.toString('utf8')) as Record<string, string>;
    expect(meta['local-hostname']).toBe('deepsea-router');
  });
});
