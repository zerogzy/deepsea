// 场景测试：vm-provisioning / seed 的内容 / 生成的 seed
// 依据：openspec/changes/p3a-vm-infra/specs/vm-provisioning/spec.md「seed 的内容」「seed 的格式」；
//       openspec/changes/p3a-vm-infra/specs/vm-network-isolation/spec.md「按 VLAN 号分配地址」；
//       design.md 决策 5（seed 的三个文件）、决策 6（VLAN 和地址）。
// 文件格式按 manager/src/hyperv/seed.ts 的头注释：user-data 第一行是 `#cloud-config`，之后是一个 JSON 对象；
// meta-data、network-config 整个是 JSON。三个文件用 ./iso-reader.ts（独立写的读取器）从 ISO 里取出。
// 期望的地址按规格写死（VLAN 100：子网 10.64.1.144/30、网关 10.64.1.145、VM 10.64.1.146），不用被测代码算。
// 「VM 里的文件」要真实 VM，不在这里。
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, test } from 'vitest';
import { buildSeed, type Seed } from '../../../src/hyperv/seed.ts';
import { generateCa } from '../../../src/tls.ts';
import { readIso } from './iso-reader.ts';

const NAME = 'vm-test-1';
const VLAN = 100;
const RELAY_PORT = 8443;
/** 假的接入 token，只用于测试。 */
const TOKEN = 'deepsea_at_FAKE-token_for_test';

const GATEWAY = '10.64.1.145';
const VM_CIDR = '10.64.1.146/30';

interface WriteFile {
  path: string;
  content?: string;
  encoding?: string;
  owner?: string;
  permissions?: unknown;
  [k: string]: unknown;
}

/** 按 cloud-init write_files 的 encoding 规则解码（cc_write_files：b64/base64、gz/gzip、gz+b64 等，缺省为文本）。 */
function decodeContent(f: WriteFile): string {
  const content = f.content ?? '';
  const enc = (f.encoding ?? 'text/plain').toLowerCase();
  switch (enc) {
    case 'text/plain':
      return content;
    case 'b64':
    case 'base64':
      return Buffer.from(content, 'base64').toString('utf8');
    case 'gz':
    case 'gzip':
      return gunzipSync(Buffer.from(content, 'latin1')).toString('utf8');
    case 'gz+b64':
    case 'gz+base64':
    case 'gzip+b64':
    case 'gzip+base64':
      return gunzipSync(Buffer.from(content, 'base64')).toString('utf8');
    default:
      throw new Error(`未知的 write_files encoding：${enc}`);
  }
}

/** 去掉第一行 `#cloud-config` 后解析 user-data。 */
function parseUserData(text: string): Record<string, unknown> {
  const nl = text.indexOf('\n');
  expect(nl).toBeGreaterThan(0);
  expect(text.slice(0, nl)).toBe('#cloud-config');
  return JSON.parse(text.slice(nl + 1)) as Record<string, unknown>;
}

function writeFiles(userData: Record<string, unknown>): WriteFile[] {
  const wf = userData['write_files'];
  expect(Array.isArray(wf)).toBe(true);
  return wf as WriteFile[];
}

function findFile(files: WriteFile[], p: string): WriteFile {
  const hits = files.filter((f) => f.path === p);
  expect(hits, `write_files 里 ${p} 应正好一项`).toHaveLength(1);
  return hits[0]!;
}

describe('vm-provisioning / seed 的内容 / 生成的 seed', () => {
  let caPem: string;
  let seed: Seed;

  beforeAll(async () => {
    caPem = (await generateCa()).certPem;
    seed = buildSeed({ name: NAME, vlan: VLAN, relayPort: RELAY_PORT, caPem, token: TOKEN });
  });

  test('ISO 里正好有三个 cloud-init 文件，内容和返回的文本一致', () => {
    const iso = readIso(seed.iso);
    const names = iso.files.map((f) => f.name).sort();
    expect(names).toEqual(['meta-data', 'network-config', 'user-data']);
    const byName = new Map(iso.files.map((f) => [f.name, f.data]));
    expect(byName.get('user-data')!.equals(Buffer.from(seed.userData, 'utf8'))).toBe(true);
    expect(byName.get('meta-data')!.equals(Buffer.from(seed.metaData, 'utf8'))).toBe(true);
    expect(byName.get('network-config')!.equals(Buffer.from(seed.networkConfig, 'utf8'))).toBe(true);
  });

  test('user-data 第一行是 #cloud-config，其余是 JSON 对象', () => {
    const ud = parseUserData(seed.userData);
    expect(typeof ud).toBe('object');
    expect(ud).not.toBeNull();
    expect(Array.isArray(ud)).toBe(false);
  });

  test('agent.json：managerUrl、claudePath，ca 和 tokenFile 指向 /etc/deepsea 下的文件', () => {
    const files = writeFiles(parseUserData(seed.userData));
    const agentJson = JSON.parse(decodeContent(findFile(files, '/etc/deepsea/agent.json'))) as Record<string, unknown>;
    expect(agentJson['managerUrl']).toBe('wss://deepsea-manager:8443/agent');
    expect(agentJson['claudePath']).toBe('/home/deepsea/.local/bin/claude');
    expect(typeof agentJson['ca']).toBe('string');
    expect(typeof agentJson['tokenFile']).toBe('string');
    // 路径相对 /etc/deepsea（design 决策 5）；写成绝对路径也按同一规则解析。
    expect(path.posix.resolve('/etc/deepsea', agentJson['ca'] as string)).toBe('/etc/deepsea/ca.crt');
    expect(path.posix.resolve('/etc/deepsea', agentJson['tokenFile'] as string)).toBe('/etc/deepsea/agent.token');
  });

  test('ca.crt 的内容等于 CA PEM', () => {
    const files = writeFiles(parseUserData(seed.userData));
    expect(decodeContent(findFile(files, '/etc/deepsea/ca.crt'))).toBe(caPem);
  });

  test('agent.token：内容是 token，属主 deepsea:deepsea，权限 0600', () => {
    const files = writeFiles(parseUserData(seed.userData));
    const tok = findFile(files, '/etc/deepsea/agent.token');
    expect(decodeContent(tok).trim()).toBe(TOKEN);
    expect(tok.owner).toBe('deepsea:deepsea');
    expect(tok.permissions).toBe('0600');
  });

  test('hosts：bootcmd 把 deepsea-manager 指到 VLAN 100 的网关，manage_etc_hosts 为 false', () => {
    const ud = parseUserData(seed.userData);
    expect(ud['manage_etc_hosts']).toBe(false);
    const bootcmd = ud['bootcmd'];
    expect(Array.isArray(bootcmd)).toBe(true);
    const cmds = (bootcmd as unknown[]).map((c) => {
      if (typeof c === 'string') return c;
      if (Array.isArray(c) && c.every((x) => typeof x === 'string')) return (c as string[]).join(' ');
      throw new Error(`bootcmd 的项既不是字符串也不是字符串数组：${JSON.stringify(c)}`);
    });
    expect(cmds.some((c) => c.includes(GATEWAY) && c.includes('deepsea-manager'))).toBe(true);
  });

  test('network-config：v2，唯一网卡的地址、默认网关、DNS 按 VLAN 100 算出', () => {
    const nc = JSON.parse(seed.networkConfig) as Record<string, unknown>;
    expect(nc['version']).toBe(2);
    const ethernets = nc['ethernets'] as Record<string, Record<string, unknown>> | undefined;
    expect(ethernets).toBeTypeOf('object');
    const ifaces = Object.values(ethernets!);
    expect(ifaces).toHaveLength(1);
    const eth = ifaces[0]!;
    expect(eth['addresses']).toEqual([VM_CIDR]);

    // 默认路由：routes 里 to 为 default 或 0.0.0.0/0 的项，或者 gateway4；出现的都必须是网关地址，且至少有一个。
    const gateways: unknown[] = [];
    if ('gateway4' in eth) gateways.push(eth['gateway4']);
    const routes = eth['routes'];
    if (routes !== undefined) {
      expect(Array.isArray(routes)).toBe(true);
      for (const r of routes as Record<string, unknown>[]) {
        if (r['to'] === 'default' || r['to'] === '0.0.0.0/0') gateways.push(r['via']);
      }
    }
    expect(gateways.length).toBeGreaterThan(0);
    for (const g of gateways) expect(g).toBe(GATEWAY);

    const ns = eth['nameservers'] as Record<string, unknown> | undefined;
    expect(ns).toBeTypeOf('object');
    expect(ns!['addresses']).toEqual([GATEWAY]);
  });

  test('meta-data：主机名是 VM 名，instance-id 以 VM 名加连字符开头', () => {
    const md = JSON.parse(seed.metaData) as Record<string, unknown>;
    expect(md['local-hostname']).toBe(NAME);
    expect(typeof md['instance-id']).toBe('string');
    expect((md['instance-id'] as string).startsWith(`${NAME}-`)).toBe(true);
  });

  test('token 只出现在 user-data 的 agent.token 那一项里', () => {
    expect(seed.metaData).not.toContain(TOKEN);
    expect(seed.networkConfig).not.toContain(TOKEN);
    expect(JSON.stringify(seed.addresses)).not.toContain(TOKEN);

    const ud = parseUserData(seed.userData);
    const files = writeFiles(ud);
    const rest = files.filter((f) => f.path !== '/etc/deepsea/agent.token');
    expect(rest).toHaveLength(files.length - 1);
    // 其余各项解码后也不含 token（防止编码过的内容藏着 token）。
    for (const f of rest) expect(decodeContent(f), f.path).not.toContain(TOKEN);
    const stripped = { ...ud, write_files: rest };
    expect(JSON.stringify(stripped)).not.toContain(TOKEN);
  });
});
