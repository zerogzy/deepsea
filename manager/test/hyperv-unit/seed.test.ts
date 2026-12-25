// 单元测试：每台 VM 的 seed（manager/src/hyperv/seed.ts，design.md 决策 5）。
// 场景测试在 manager/test/scenarios/vm-provisioning/seed-content.test.ts；这里补 design 里写了、规格场景没写的细节。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { parseAgentConfig } from '../../../agent/src/config.ts';
import { makeTempDir, testShell, toPosixPath } from '../../../packages/test-kit/src/index.ts';
import { buildSeed, hostsCommand, seedFiles } from '../../src/hyperv/seed.ts';
import { generateCa } from '../../src/tls.ts';

const TOKEN = 'deepsea_at_unit-test-token';
let caPem = '';

beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

interface WriteFile {
  path: string;
  owner: string;
  permissions: string;
  content: string;
  defer?: boolean;
}

function userData(vlan = 100): { write_files: WriteFile[]; bootcmd: string[]; manage_etc_hosts: boolean } {
  const text = seedFiles({ name: 'vm-a', vlan, relayPort: 8443, caPem, token: TOKEN }).userData;
  return JSON.parse(text.slice(text.indexOf('\n') + 1)) as never;
}

describe('seed', () => {
  test('instance-id 每次不同，后缀是 16 位十六进制', () => {
    const ids = [1, 2, 3].map(() => (JSON.parse(seedFiles({ name: 'vm-a', vlan: 2, relayPort: 1, caPem, token: TOKEN }).metaData) as Record<string, string>)['instance-id']);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^vm-a-[0-9a-f]{16}$/);
  });

  test('agent.json 能被中转端的 parseAgentConfig 解析', () => {
    const dir = makeTempDir('seed-agent');
    for (const f of userData().write_files) writeFileSync(path.join(dir, path.posix.basename(f.path)), f.content);
    const cfg = parseAgentConfig(JSON.parse(readFileSync(path.join(dir, 'agent.json'), 'utf8')), dir);
    expect(cfg.managerUrl).toBe('wss://deepsea-manager:8443/agent');
    expect(cfg.token).toBe(TOKEN);
    expect(cfg.ca).toBe(caPem);
  });

  test('agent.json 和 ca.crt 属 root、0644；token 文件 defer 写入', () => {
    const files = Object.fromEntries(userData().write_files.map((f) => [f.path, f]));
    expect(files['/etc/deepsea/agent.json']).toMatchObject({ owner: 'root:root', permissions: '0644' });
    expect(files['/etc/deepsea/ca.crt']).toMatchObject({ owner: 'root:root', permissions: '0644' });
    expect(files['/etc/deepsea/agent.token']).toMatchObject({ owner: 'deepsea:deepsea', permissions: '0600', defer: true });
  });

  test('VM 里留一份和 seed 一样的 meta-data（/var/lib/cloud/seed/nocloud/），属 root、0644，不含 token', () => {
    // 弹出 seed 后再开机，cloud-init 靠它认出缓存的实例（design.md 决策 5「弹出 seed 之后的开机」）
    const f = seedFiles({ name: 'vm-a', vlan: 100, relayPort: 8443, caPem, token: TOKEN });
    const parsed = JSON.parse(f.userData.slice(f.userData.indexOf('\n') + 1)) as { write_files: WriteFile[] };
    const md = parsed.write_files.find((w) => w.path === '/var/lib/cloud/seed/nocloud/meta-data');
    expect(md).toMatchObject({ owner: 'root:root', permissions: '0644', content: f.metaData });
    expect(md).not.toHaveProperty('defer');
    expect(md!.content).not.toContain(TOKEN);
    expect(JSON.parse(md!.content)).toMatchObject({ 'local-hostname': 'vm-a' });
  });

  test('网卡按 hv_netvsc 驱动匹配、命名为 eth0，不开 DHCP 和 IPv6 自动配置', () => {
    const nc = JSON.parse(seedFiles({ name: 'vm-a', vlan: 2, relayPort: 1, caPem, token: TOKEN }).networkConfig) as {
      ethernets: Record<string, Record<string, unknown>>;
    };
    expect(nc.ethernets.eth0).toMatchObject({ match: { driver: 'hv_netvsc' }, 'set-name': 'eth0', dhcp4: false, dhcp6: false, 'accept-ra': false });
  });

  test('VLAN 越界时抛错', () => {
    expect(() => buildSeed({ name: 'vm-a', vlan: 4095, relayPort: 1, caPem, token: TOKEN })).toThrow(/vlan/);
  });
});

describe('hostsCommand', () => {
  test('在 bash 里对临时文件连跑两次，只有一行 deepsea-manager，其余行不动', () => {
    const dir = makeTempDir('seed-hosts');
    const hosts = path.join(dir, 'hosts');
    writeFileSync(hosts, '127.0.0.1 localhost\n10.0.0.1 deepsea-manager\n10.0.0.2 deepsea-manager-other\n');
    const cmd = hostsCommand('10.64.1.145', toPosixPath(hosts));
    const sh = testShell();
    execFileSync(sh.path, [...sh.args, cmd]);
    execFileSync(sh.path, [...sh.args, cmd]);
    const lines = readFileSync(hosts, 'utf8').trim().split('\n');
    expect(lines.filter((l) => /\sdeepsea-manager$/.test(l))).toEqual(['10.64.1.145 deepsea-manager']);
    expect(lines).toContain('127.0.0.1 localhost');
    expect(lines).toContain('10.0.0.2 deepsea-manager-other');
  });

  test('拒绝不是 IPv4 的网关和带引号的路径', () => {
    expect(() => hostsCommand("1.2.3.4'; rm -rf /")).toThrow();
    expect(() => hostsCommand('1.2.3.4', "/tmp/a'b")).toThrow();
  });

  test('user-data 的 bootcmd 用的就是这条命令', () => {
    expect(userData(100).bootcmd).toEqual([hostsCommand('10.64.1.145')]);
  });
});
