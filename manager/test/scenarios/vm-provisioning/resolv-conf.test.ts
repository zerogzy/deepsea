// 场景测试（单元层）：vm-provisioning / VM 里的 DNS 查询带 EDNS0
// 依据：openspec/changes/p3b-vm-access/specs/vm-provisioning/spec.md「VM 里的 DNS 查询带 EDNS0」；
//       p3b-vm-access design.md 决策 10（`options edns0`：由 seed 的 runcmd 写临时文件再 `mv -T` 换掉符号链接）；
//       tasks.md 4.1。
// 规格的两个场景（「第一次开机之后」「弹出 seed 并重启之后」）要真实 VM，在 provisioning.e2e.test.ts；
// 命令真跑一遍的效果在 resolv-conf.linux.test.ts。这里只查 seed 的 user-data 里有这条命令、命令的参数先校验。
// user-data 的格式按 manager/src/hyperv/seed.ts 的头注释：第一行 `#cloud-config`，之后是一个 JSON 对象。
// 期望的网关按规格写死（VLAN 5：10.64.0.21）；另一个 VLAN 的网关从 buildSeed 返回的 addresses.gateway 取。
import { beforeAll, describe, expect, test } from 'vitest';
import { buildSeed, resolvConfCommand } from '../../../src/hyperv/seed.ts';
import { generateCa } from '../../../src/tls.ts';

const NAME = 'vm-test-1';
const RELAY_PORT = 8443;
/** 假的接入 token，只用于测试。 */
const TOKEN = 'deepsea_at_FAKE-token_for_test';
/** 规格「第一次开机之后」给的 VLAN 5 的网关。 */
const VLAN5_GATEWAY = '10.64.0.21';

/** 去掉第一行 `#cloud-config` 后解析 user-data。 */
function parseUserData(text: string): Record<string, unknown> {
  const nl = text.indexOf('\n');
  expect(nl).toBeGreaterThan(0);
  expect(text.slice(0, nl)).toBe('#cloud-config');
  return JSON.parse(text.slice(nl + 1)) as Record<string, unknown>;
}

function runcmdOf(userData: string): unknown[] {
  const rc = parseUserData(userData)['runcmd'];
  expect(Array.isArray(rc), 'user-data 应有 runcmd 列表').toBe(true);
  return rc as unknown[];
}

let caPem: string;

beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

describe('vm-provisioning / VM 里的 DNS 查询带 EDNS0 / seed 的 runcmd 里有写 resolv.conf 的命令', () => {
  test('VLAN 5：runcmd 里恰好一条等于 resolvConfCommand(10.64.0.21) 的命令，命令写网关和 options edns0，先写临时文件再 mv -T', () => {
    const seed = buildSeed({ name: NAME, vlan: 5, relayPort: RELAY_PORT, caPem, token: TOKEN });
    // 前提：规格写死的 VLAN 5 网关和 buildSeed 算的一致
    expect(seed.addresses.gateway).toBe(VLAN5_GATEWAY);
    const cmd = resolvConfCommand(VLAN5_GATEWAY);
    const runcmd = runcmdOf(seed.userData);
    expect(runcmd.filter((c) => c === cmd), `runcmd 里应正好一条 ${cmd}`).toHaveLength(1);
    expect(cmd).toContain(`nameserver ${VLAN5_GATEWAY}`);
    expect(cmd).toContain('options edns0');
    expect(cmd).toContain('/etc/resolv.conf.deepsea');
    expect(cmd).toContain('mv -T');
  });

  test('file 缺省是 /etc/resolv.conf', () => {
    expect(resolvConfCommand(VLAN5_GATEWAY)).toBe(resolvConfCommand(VLAN5_GATEWAY, '/etc/resolv.conf'));
  });

  test('token 不在 runcmd 里', () => {
    const seed = buildSeed({ name: NAME, vlan: 5, relayPort: RELAY_PORT, caPem, token: TOKEN });
    expect(JSON.stringify(runcmdOf(seed.userData))).not.toContain(TOKEN);
  });

  test('VLAN 100：命令里的网关是这个 VLAN 的网关', () => {
    const seed = buildSeed({ name: NAME, vlan: 100, relayPort: RELAY_PORT, caPem, token: TOKEN });
    const gw = seed.addresses.gateway;
    // 前提：和 VLAN 5 的网关不同，否则测不出"按 VLAN 取网关"
    expect(gw).not.toBe(VLAN5_GATEWAY);
    const cmd = resolvConfCommand(gw);
    const runcmd = runcmdOf(seed.userData);
    expect(runcmd.filter((c) => c === cmd), `runcmd 里应正好一条 ${cmd}`).toHaveLength(1);
    expect(cmd).toContain(`nameserver ${gw}`);
    expect(JSON.stringify(runcmd)).not.toContain(VLAN5_GATEWAY);
  });
});

describe('vm-provisioning / VM 里的 DNS 查询带 EDNS0 / resolvConfCommand 的参数先校验', () => {
  // 前提都先断言 resolvConfCommand 是函数：否则"调用不存在的函数"抛出的 TypeError 也会让 toThrow 通过
  test.each(['1.2.3.4; rm -rf /', 'a.b.c.d', ''])('网关不是 IPv4 时抛错：%j', (gw) => {
    expect(typeof resolvConfCommand).toBe('function');
    expect(() => resolvConfCommand(gw)).toThrow();
  });

  test.each(['/tmp/a b/resolv.conf', "/tmp/a'b/resolv.conf", 'resolv.conf', 'etc/resolv.conf'])('路径不是普通的绝对路径时抛错：%j', (file) => {
    expect(typeof resolvConfCommand).toBe('function');
    expect(() => resolvConfCommand(VLAN5_GATEWAY, file)).toThrow();
  });

  test('合法的网关和绝对路径不抛错（对照）', () => {
    expect(() => resolvConfCommand('10.64.1.145', '/tmp/deepsea-test-x/resolv.conf')).not.toThrow();
  });
});
