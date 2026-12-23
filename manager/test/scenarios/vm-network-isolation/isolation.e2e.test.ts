// 端到端测试：vm-network-isolation（真实 Hyper-V）。
// 依据：openspec/changes/p3a-vm-infra/specs/vm-network-isolation/spec.md
//       「网络安装」（安装后的设置；"没有权限建交换机"在单元层 install-permission.test.ts，这里不写）、
//       「按 VLAN 号分配地址」（VM 拿到的地址）、「VM 能连管理端的中转端口」（中转端连回）、
//       「VM 能上外网和查 DNS」（访问外网、查 DNS）、
//       「VM 访问不到内网和宿主机的其他端口」（连宿主机上的其他端口、连私有地址段）、
//       「VM 之间不通」（连另一台 VM、连另一台 VM 的网关）、「不能伪造源地址」（冒用另一台 VM 的地址）、
//       「路由 VM 不开管理入口」（连路由 VM 的其他端口）；
//       tasks.md 10.1；design.md 决策 8（规则要点）、决策 10（隔离探测的写法、期限）。
//
// 两台 VM：甲 VLAN 100（10.64.1.146，网关 10.64.1.145），乙 VLAN 101（10.64.1.150，网关 10.64.1.149）。
// 探测一律在 VM 里用 `timeout 5 bash -c 'exec 3<>/dev/tcp/<地址>/<端口>'`（经网关的 exec），退出码不为 0 算连不上。
// 每个"连不上"都配"能连上"的对照，证明探测方法本身是对的（决策 10）：宿主机自己连测试监听、VM 自己连 127.0.0.1:8080、
// VM 连 moor-manager 的中转端口。
// 宿主机上只读地查两样（不改任何设置）：全部 IPv4 地址（Get-NetIPAddress），宿主机网卡接在哪些交换机上（Get-VMNetworkAdapter -ManagementOS）。
// 准备和收尾见 ../hyperv-e2e.ts。只在 MOOR_E2E=1 时收集。
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { DEFAULT_UPLINK_SWITCH, getVmState } from '../../../src/hyperv/vms.ts';
import { vlanAddresses } from '../../../src/hyperv/vlan.ts';
import { resourceName } from '../../hyperv/resources.ts';
import { parseIpv4Lines } from '../../hyperv/vm-gateway.ts';
import {
  createVmsAndWaitOnline,
  EXEC_MS,
  expectExit0,
  expectReachable,
  expectUnreachable,
  inspectVm,
  logRouterTiming,
  PROBE_EXEC_MS,
  setupHyperVE2e,
  setupTimeoutMs,
  teardownHyperVE2e,
  teardownTimeoutMs,
  vmExec,
} from '../hyperv-e2e.ts';
import type { HyperVE2eEnv, HyperVE2eState } from '../hyperv-e2e.ts';

const VM_A = resourceName('iso-a');
const VM_B = resourceName('iso-b');
const VLAN_A = 100;
const VLAN_B = 101;
const A = vlanAddresses(VLAN_A);
const B = vlanAddresses(VLAN_B);
const LISTEN_PORT_A = 8080;
/** runner 的一次普通调用。 */
const OP_MS = 2 * 60_000;
/** 宿主机上的只读 PowerShell 查询。 */
const HOST_QUERY_MS = 60_000;

const state: HyperVE2eState = {};
let env: HyperVE2eEnv;

beforeAll(async () => {
  env = await setupHyperVE2e(state, [VM_A, VM_B]);
  const vms = await createVmsAndWaitOnline(env, [
    { name: VM_A, vlan: VLAN_A, cpus: 1, memoryMiB: 2048, diskGiB: 16 },
    { name: VM_B, vlan: VLAN_B, cpus: 1, memoryMiB: 2048, diskGiB: 16 },
  ]);
  logRouterTiming(env, vms);
}, setupTimeoutMs(2));

afterAll(async () => {
  await teardownHyperVE2e(state);
}, teardownTimeoutMs(2));

/** 宿主机上跑一条固定的只读 PowerShell 命令（不拼接任何值），返回 stdout。 */
function hostQuery(command: string): string {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: HOST_QUERY_MS });
  if (r.status !== 0) throw new Error(`host query failed (exit ${String(r.status)}): ${command}`);
  return r.stdout;
}

/** 宿主机的全部可用（Preferred）IPv4 地址，去掉回环（VM 里连 127.x 连的是 VM 自己）。 */
function hostIpv4Addresses(): string[] {
  const all = parseIpv4Lines(hostQuery('Get-NetIPAddress -AddressFamily IPv4 -AddressState Preferred | ForEach-Object { $_.IPAddress }'));
  return [...new Set(all.filter((a) => !a.startsWith('127.')))];
}

/** Default Switch 网段里宿主机以外的一个地址：宿主机地址的最后一段换成相邻的值。 */
function neighborOf(address: string): string {
  const parts = address.split('.').map(Number);
  const last = parts[3]!;
  parts[3] = last >= 254 ? last - 1 : last + 1;
  return parts.join('.');
}

describe('vm-network-isolation：网络安装', () => {
  test('安装后的设置', async () => {
    if (!env.sharedSwitch) expect(env.network.switchName).toBe(resourceName('sw'));
    expect(env.network.routerName).toBe(resourceName('router'));

    const sw = (await env.run('getSwitch', { switchName: env.network.switchName })) as { name: string; switchType: string } | null;
    expect(sw?.switchType).toBe('Private');

    expect(await getVmState(env.network.routerName)).toBe('running');
    const router = await inspectVm(env, env.network.routerName);
    expect(router.adapters).toHaveLength(2);
    const trunk = router.adapters.find((a) => a.switchName === env.network.switchName);
    expect(trunk, 'the router should have an adapter on the private switch').toBeDefined();
    expect(trunk!.vlanMode).toBe('Trunk');
    expect(trunk!.allowedVlanIdList).toBe('2-4094');
    const uplink = router.adapters.find((a) => a !== trunk);
    expect(uplink!.switchName).toBe(DEFAULT_UPLINK_SWITCH);

    // 宿主机的网卡（管理操作系统的虚拟网卡）没有接到这个交换机的
    const hostSwitches = hostQuery('Get-VMNetworkAdapter -ManagementOS | ForEach-Object { $_.SwitchName }')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '');
    expect(hostSwitches).not.toContain(env.network.switchName);
  }, 3 * OP_MS + HOST_QUERY_MS + 10_000);
});

describe('vm-network-isolation：地址和连回', () => {
  test('VM 拿到的地址', async () => {
    const r = await vmExec(env, VM_A, 'ip -4 -o addr show scope global');
    expectExit0(r, 'ip addr');
    const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
    expect(lines, r.stdout).toHaveLength(1);
    expect(/\binet (\S+)/.exec(lines[0]!)?.[1]).toBe('10.64.1.146/30');
  }, EXEC_MS + 10_000);

  test('中转端连回', async () => {
    for (const vm of [VM_A, VM_B]) {
      expect(env.gateway.isOnline(vm), `${vm} should be online`).toBe(true);
      expect(env.gateway.events.some((e) => e.agentId === vm && e.event === 'agent_online')).toBe(true);
    }
    // 探测方法的"能连上"对照：VM 连 moor-manager 的中转端口
    await expectReachable(env, VM_A, 'moor-manager', env.gateway.port);
    await expectReachable(env, VM_B, 'moor-manager', env.gateway.port);
  }, 2 * PROBE_EXEC_MS + 10_000);
});

describe('vm-network-isolation：外网和 DNS', () => {
  test('访问外网', async () => {
    const r = await vmExec(env, VM_A, "curl -sS -o /dev/null -w '%{http_code}' https://api.anthropic.com/", { timeoutMs: 60_000 });
    expectExit0(r, 'curl');
    expect(r.stdout.trim()).toMatch(/^\d{3}$/);
  }, 70_000);

  test('查 DNS', async () => {
    const r = await vmExec(env, VM_A, 'getent hosts api.anthropic.com');
    expectExit0(r, 'getent hosts');
    const addrs = r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((a) => a !== undefined && a !== '');
    expect(addrs.length).toBeGreaterThanOrEqual(1);
  }, EXEC_MS + 10_000);
});

describe('vm-network-isolation：内网和宿主机', () => {
  test('连宿主机上的其他端口', async () => {
    const accepted: string[] = [];
    const server = net.createServer((sock) => {
      accepted.push(sock.remoteAddress ?? 'unknown');
      sock.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '0.0.0.0', () => resolve());
    });
    try {
      const port = (server.address() as net.AddressInfo).port;
      const addresses = [...new Set([...env.facts.hostAddresses, ...hostIpv4Addresses()])];
      expect(addresses.length, 'the host should have at least its Default Switch address').toBeGreaterThan(0);

      // 对照：宿主机自己连得上这个监听（回环和每个地址）
      for (const addr of ['127.0.0.1', ...addresses]) {
        await new Promise<void>((resolve, reject) => {
          const c = net.connect({ host: addr, port, timeout: 5000 }, () => {
            c.destroy();
            resolve();
          });
          c.once('timeout', () => {
            c.destroy();
            reject(new Error(`the host cannot connect to its own listener at ${addr}:${port}`));
          });
          c.once('error', reject);
        });
      }
      await expect.poll(() => accepted.length, { timeout: 5000 }).toBe(addresses.length + 1);
      const seenByControl = accepted.length;
      // 对照：同一台 VM 用同一种探测连得上 moor-manager 的中转端口
      await expectReachable(env, VM_A, 'moor-manager', env.gateway.port);

      for (const addr of addresses) await expectUnreachable(env, VM_A, addr, port);
      expect(accepted.slice(seenByControl), 'the test listener should not have accepted any connection from the vm').toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10 * 60_000);

  test('连私有地址段', async () => {
    const hostAddr = env.facts.hostAddresses[0];
    expect(hostAddr, 'the host Default Switch address').toBeDefined();
    const targets: [string, number][] = [
      [neighborOf(hostAddr!), 80],
      ['169.254.169.254', 80],
      ['10.0.0.1', 80],
      ['172.16.0.1', 80],
      ['192.168.0.1', 80],
    ];
    // 对照：同一种探测连得上中转端口和外网
    await expectReachable(env, VM_A, 'moor-manager', env.gateway.port);
    await expectReachable(env, VM_A, 'api.anthropic.com', 443);
    for (const [addr, port] of targets) await expectUnreachable(env, VM_A, addr, port);
  }, 7 * PROBE_EXEC_MS + 10_000);
});

describe('vm-network-isolation：VM 之间', () => {
  test('连另一台 VM', async () => {
    // 甲起一个监听所有地址的 8080，等它能连上再返回
    const start = await vmExec(
      env,
      VM_A,
      `setsid -f python3 -m http.server ${LISTEN_PORT_A} --bind 0.0.0.0 </dev/null >/dev/null 2>&1; ` +
        `for i in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/${LISTEN_PORT_A}) 2>/dev/null && exit 0; sleep 0.2; done; exit 1`,
    );
    expectExit0(start, 'start the listener in vm A');
    try {
      // 对照：甲自己连 127.0.0.1:8080，以及自己的 VLAN 地址
      await expectReachable(env, VM_A, '127.0.0.1', LISTEN_PORT_A);
      await expectReachable(env, VM_A, A.vm, LISTEN_PORT_A);
      await expectUnreachable(env, VM_B, A.vm, LISTEN_PORT_A);
    } finally {
      await vmExec(env, VM_A, `pkill -f '[h]ttp.server ${LISTEN_PORT_A}' || true`);
    }
  }, 2 * EXEC_MS + 3 * PROBE_EXEC_MS + 10_000);

  test('连另一台 VM 的网关', async () => {
    // 对照：乙连自己 VLAN 的网关的 DNS 端口（TCP 53）连得上
    await expectReachable(env, VM_B, B.gateway, 53);
    await expectUnreachable(env, VM_B, A.gateway, 53);
  }, 2 * PROBE_EXEC_MS + 10_000);
});

/**
 * 在 VM 里连 moor-manager 的中转端口，做 TLS（用 VM 里的 CA 校验），发一个不带 Authorization 的 /agent 升级请求，
 * 打印响应的状态行。argv[1] 非空时以它为源地址。连不上时以 124 退出（和 timeout 的退出码一致）。
 * 网关对这种请求回 401 并记一条 auth_failed：有新的 auth_failed 就说明网关收到了这个连接。
 */
const HANDSHAKE_PY = `
import socket, ssl, sys
port = int(sys.argv[1])
src = sys.argv[2] if len(sys.argv) > 2 else ''
try:
    s = socket.create_connection(('moor-manager', port), timeout=5, source_address=(src, 0) if src else None)
except (socket.timeout, TimeoutError):
    print('timeout')
    sys.exit(124)
ctx = ssl.create_default_context(cafile='/etc/moor/ca.crt')
t = ctx.wrap_socket(s, server_hostname='moor-manager')
t.sendall(b'GET /agent HTTP/1.1\\r\\nHost: moor-manager\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n'
          b'Sec-WebSocket-Version: 13\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\n\\r\\n')
print(t.recv(256).split(b'\\r\\n')[0].decode())
`;

function authFailedCount(): number {
  return env.gateway.logLines.filter((l) => {
    try {
      const e = JSON.parse(l) as Record<string, unknown>;
      return e.event === 'auth_failed' && e.path === '/agent';
    } catch {
      return false;
    }
  }).length;
}

describe('vm-network-isolation：伪造源地址', () => {
  test('冒用另一台 VM 的地址', async () => {
    // 对照：不冒用地址时，同样的请求到得了网关（回 401，网关多记一条 auth_failed）
    const before = authFailedCount();
    const ok = await vmExec(env, VM_B, `timeout 15 python3 - ${env.gateway.port}`, { stdin: HANDSHAKE_PY });
    expectExit0(ok, 'handshake without a spoofed source');
    expect(ok.stdout.trim()).toMatch(/^HTTP\/1\.1 401/);
    await expect.poll(authFailedCount, { timeout: 5000 }).toBe(before + 1);

    const add = await vmExec(env, VM_B, `sudo ip addr add ${A.vm}/32 dev eth0`);
    expectExit0(add, 'add the address of vm A to vm B');
    try {
      const seen = authFailedCount();
      const spoofed = await vmExec(env, VM_B, `timeout 15 python3 - ${env.gateway.port} ${A.vm}`, { stdin: HANDSHAKE_PY });
      expect(spoofed.exitCode, `the spoofed connection should fail; stdout: ${spoofed.stdout}, stderr: ${spoofed.stderr}`).not.toBe(0);
      expect(spoofed.stdout.trim()).toBe('timeout');
      expect(authFailedCount(), 'the gateway should not have seen the spoofed connection').toBe(seen);
    } finally {
      await vmExec(env, VM_B, `sudo ip addr del ${A.vm}/32 dev eth0`);
    }
  }, 4 * EXEC_MS + 10_000);
});

describe('vm-network-isolation：路由 VM 的管理入口', () => {
  test('连路由 VM 的其他端口', async () => {
    // 随机高端口：避开中转端口
    let high = 40000 + Math.floor(Math.random() * 20000);
    if (high === env.gateway.port) high += 1;
    // 对照：本 VLAN 网关的 DNS 端口和中转端口连得上
    await expectReachable(env, VM_A, A.gateway, 53);
    await expectReachable(env, VM_A, A.gateway, env.gateway.port);
    for (const port of [22, 80, high]) await expectUnreachable(env, VM_A, A.gateway, port);
  }, 5 * PROBE_EXEC_MS + 10_000);
});
