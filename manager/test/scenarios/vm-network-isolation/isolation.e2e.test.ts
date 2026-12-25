// 端到端测试：vm-network-isolation（真实 Hyper-V）。
// 依据：openspec/changes/p3a-vm-infra/specs/vm-network-isolation/spec.md
//       「网络安装」（安装后的设置；"没有权限建交换机"在单元层 install-permission.test.ts，这里不写）、
//       「按 VLAN 号分配地址」（VM 拿到的地址）、「VM 能连管理端的中转端口」（中转端连回）、
//       「VM 能上外网和查 DNS」（访问外网、查 DNS）、
//       「VM 访问不到内网和宿主机的其他端口」（连宿主机上的其他端口、连私有地址段）、
//       「VM 之间不通」（连另一台 VM、连另一台 VM 的网关）、「不能伪造源地址」（冒用另一台 VM 的地址）、
//       「路由 VM 不开管理入口」（连路由 VM 的其他端口）；
//       tasks.md 10.1；design.md 决策 8（规则要点）、决策 10（隔离探测的写法、期限）。
//       p3b-vm-access 的 vm-network-isolation「VM 访问不到内网和宿主机的其他端口」（MODIFIED）加的
//       「连保留地址段」「写进丢弃名单的公网地址连不通」（tasks.md 3.2；design.md 决策 5、14 的 B7）。
//       后者要重装网络，放在文件最后，结束时装回不带 dropAddresses 的网络。
//
// 两台 VM：甲 VLAN 100（10.64.1.146，网关 10.64.1.145），乙 VLAN 4094（最大的 VLAN 号：10.64.63.250，网关 10.64.63.249；
// 证明高 VLAN 号的子接口、DNS 也在服务）。地址都由 vlan.ts 换算。
// 探测一律在 VM 里用 `timeout 5 bash -c 'exec 3<>/dev/tcp/<地址>/<端口>'`（经网关的 exec），退出码不为 0 算连不上。
// 每个"连不上"都配"能连上"的对照，证明探测方法本身是对的（决策 10）：宿主机自己连测试监听、VM 自己连 127.0.0.1:8080、
// VM 连 deepsea-manager 的中转端口。
// 对照的局限（审查 C2-T9）：
// - 宿主机自己连测试监听走的是回环，不经过防火墙，只证明监听在、端口对，不证明 VM 那一侧"本来连得上"；
// - 私有网段里的目标（Default Switch 网段里的相邻地址、169.254.169.254、10/8、172.16/12、192.168/16 各一个）多半本来就没有主机，
//   连不上不一定是路由 VM 丢的；
// 所以这些"连不上"主要靠路由 VM 规则集的单元测试（router-config 的规则文本），加上同一台 VM、同一种探测连中转端口和外网能连上的对照，
// 一起证明。能单独区分"规则在起作用"的是：VLAN 之间（甲的监听确实在）、网关的 DNS 端口（自己 VLAN 的网关连得上）、
// 伪造源地址（UDP 回应的判据）。
// 宿主机上只读地查两样（不改任何设置）：全部 IPv4 地址（Get-NetIPAddress），宿主机网卡接在哪些交换机上（Get-VMNetworkAdapter -ManagementOS）；
// 宿主机在 Default Switch 上的地址用 vm-gateway.ts 的 defaultSwitchHostAddress()。
// 准备和收尾见 ../hyperv-e2e.ts。只在 DEEPSEA_E2E=1 时收集。
import { spawnSync } from 'node:child_process';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ExecResult } from '../../../../packages/protocol/src/index.ts';
import { defaultPowerShellPath } from '../../../src/hyperv/powershell.ts';
import { DEFAULT_UPLINK_SWITCH, getVmState, installNetwork, removeNetwork } from '../../../src/hyperv/vms.ts';
import { vlanAddresses } from '../../../src/hyperv/vlan.ts';
import { resourceName } from '../../hyperv/resources.ts';
import { defaultSwitchHostAddress, parseIpv4Lines } from '../../hyperv/vm-gateway.ts';
import {
  createVmsAndWaitOnline,
  e2eLog,
  EXEC_MS,
  expectExit0,
  expectReachable,
  expectUnreachable,
  inspectVm,
  logRouterTiming,
  NETWORK_INSTALL_MS,
  newHyperVE2eState,
  probe,
  PROBE_EXEC_MS,
  runHyperVE2eSetup,
  setupHyperVE2e,
  setupTimeoutMs,
  teardownHyperVE2e,
  teardownTimeoutMs,
  VM_ONLINE_MS,
  vmExec,
} from '../hyperv-e2e.ts';
import type { HyperVE2eEnv, HyperVE2eState } from '../hyperv-e2e.ts';

const VM_A = resourceName('iso-a');
const VM_B = resourceName('iso-b');
const VLAN_A = 100;
const VLAN_B = 4094;
const A = vlanAddresses(VLAN_A);
const B = vlanAddresses(VLAN_B);
const LISTEN_PORT_A = 8080;
/** runner 的一次普通调用。 */
const OP_MS = 2 * 60_000;
/** 宿主机上的只读 PowerShell 查询。 */
const HOST_QUERY_MS = 60_000;

const state: HyperVE2eState = newHyperVE2eState();
let env: HyperVE2eEnv;
/** 宿主机在 Default Switch 上的地址（defaultSwitchHostAddress）。 */
let hostSwitchAddress: string;

beforeAll(async () => {
  await runHyperVE2eSetup(state, async () => {
    env = await setupHyperVE2e(state, [VM_A, VM_B]);
    const vms = await createVmsAndWaitOnline(state, env, [
      { name: VM_A, vlan: VLAN_A, cpus: 1, memoryMiB: 2048, diskGiB: 16 },
      { name: VM_B, vlan: VLAN_B, cpus: 1, memoryMiB: 2048, diskGiB: 16 },
    ]);
    logRouterTiming(env, vms);
  });
  const addr = defaultSwitchHostAddress();
  if (addr === undefined) throw new Error('cannot read the host address on "vEthernet (Default Switch)"');
  hostSwitchAddress = addr;
}, setupTimeoutMs(2) + HOST_QUERY_MS);

afterAll(async () => {
  await teardownHyperVE2e(state);
}, teardownTimeoutMs(2));

/** 宿主机上跑一条固定的只读 PowerShell 命令（不拼接任何值），返回 stdout。 */
function hostQuery(command: string): string {
  const r = spawnSync(defaultPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: HOST_QUERY_MS });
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
    // 规格：VLAN 100 → 10.64.1.146/30
    expect(/\binet (\S+)/.exec(lines[0]!)?.[1]).toBe(`${A.vm}/${A.prefixLength}`);
  }, EXEC_MS + 10_000);

  test('中转端连回', async () => {
    for (const vm of [VM_A, VM_B]) {
      expect(env.gateway.isOnline(vm), `${vm} should be online`).toBe(true);
      expect(env.gateway.events.some((e) => e.agentId === vm && e.event === 'agent_online')).toBe(true);
    }
    // 探测方法的"能连上"对照：VM 连 deepsea-manager 的中转端口
    await expectReachable(env, VM_A, 'deepsea-manager', env.gateway.port);
    await expectReachable(env, VM_B, 'deepsea-manager', env.gateway.port);
  }, 2 * PROBE_EXEC_MS + 10_000);
});

describe('vm-network-isolation：外网和 DNS', () => {
  test('访问外网', async () => {
    const r = await vmExec(env, VM_A, "curl -sS -o /dev/null -w '%{http_code}' https://api.anthropic.com/", { timeoutMs: 60_000 });
    expectExit0(r, 'curl');
    expect(r.stdout.trim()).toMatch(/^\d{3}$/);
  }, 70_000);

  test('查 DNS', async () => {
    // 两台都查：乙在最大的 VLAN 号 4094 上，证明高 VLAN 号的子接口上 DNS 也在监听
    for (const vm of [VM_A, VM_B]) {
      const r = await vmExec(env, vm, 'getent hosts api.anthropic.com');
      expectExit0(r, `getent hosts on ${vm}`);
      const addrs = r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((a) => a !== undefined && a !== '');
      expect(addrs.length, `${vm}: getent hosts printed ${r.stdout}`).toBeGreaterThanOrEqual(1);
    }
  }, 2 * EXEC_MS + 10_000);
});

describe('vm-network-isolation / VM 访问不到内网和宿主机的其他端口（P3a 已有的场景）', () => {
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
      expect(env.facts.hostAddresses, 'the Default Switch address should be one preflight saw').toContain(hostSwitchAddress);
      const addresses = [...new Set([hostSwitchAddress, ...hostIpv4Addresses()])];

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
      // 对照：同一台 VM 用同一种探测连得上 deepsea-manager 的中转端口
      await expectReachable(env, VM_A, 'deepsea-manager', env.gateway.port);

      for (const addr of addresses) await expectUnreachable(env, VM_A, addr, port);
      expect(accepted.slice(seenByControl), 'the test listener should not have accepted any connection from the vm').toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10 * 60_000);

  test('连私有地址段', async () => {
    expect(env.facts.hostAddresses, 'the Default Switch address should be one preflight saw').toContain(hostSwitchAddress);
    const targets: [string, number][] = [
      [neighborOf(hostSwitchAddress), 80],
      ['169.254.169.254', 80],
      ['10.0.0.1', 80],
      ['172.16.0.1', 80],
      ['192.168.0.1', 80],
    ];
    // 对照：同一种探测连得上中转端口和外网
    await expectReachable(env, VM_A, 'deepsea-manager', env.gateway.port);
    await expectReachable(env, VM_A, 'api.anthropic.com', 443);
    for (const [addr, port] of targets) await expectUnreachable(env, VM_A, addr, port);
  }, 7 * PROBE_EXEC_MS + 10_000);

  // p3b-vm-access 的 vm-network-isolation「VM 访问不到内网和宿主机的其他端口」（MODIFIED）/ 连保留地址段。
  // 局限同上：这些保留地址在公网上本来就没有主机，连不上不一定是路由 VM 丢的；
  // 规则集里有这些网段由单元层 drop-set.test.ts「规则里有补全的网段」证明。
  test('vm-network-isolation / VM 访问不到内网和宿主机的其他端口 / 连保留地址段', async () => {
    const targets: [string, number][] = [
      ['192.0.2.1', 80],
      ['198.18.0.1', 80],
      ['198.51.100.1', 80],
      ['203.0.113.1', 80],
      ['240.0.0.1', 80],
    ];
    // 对照：同一种探测连得上中转端口和外网
    await expectReachable(env, VM_A, 'deepsea-manager', env.gateway.port);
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
 * 在 VM 里连 deepsea-manager 的中转端口，做 TLS（用 VM 里的 CA 校验），发一个不带 Authorization 的 /agent 升级请求，
 * 打印响应的状态行。argv[1] 非空时以它为源地址。连不上时以 124 退出（和 timeout 的退出码一致）。
 * 网关对这种请求回 401 并记一条 auth_failed：有新的 auth_failed 就说明网关收到了这个连接。
 */
const HANDSHAKE_PY = `
import socket, ssl, sys
port = int(sys.argv[1])
src = sys.argv[2] if len(sys.argv) > 2 else ''
try:
    s = socket.create_connection(('deepsea-manager', port), timeout=5, source_address=(src, 0) if src else None)
except (socket.timeout, TimeoutError):
    print('timeout')
    sys.exit(124)
ctx = ssl.create_default_context(cafile='/etc/deepsea/ca.crt')
t = ctx.wrap_socket(s, server_hostname='deepsea-manager')
t.sendall(b'GET /agent HTTP/1.1\\r\\nHost: deepsea-manager\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n'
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

/**
 * 发一个 DNS 查询（api.anthropic.com 的 A 记录）：绑定 argv[1]（源地址）和 argv[2]（源端口），发给 argv[3] 的 53 端口，打印 sent。
 * argv[4] 大于 0 时再在同一个套接字上等这么多秒的回应：收到打印 received <字节数> from <地址>，没收到打印 nothing。
 */
const DNS_QUERY_PY = `
import random, socket, struct, sys
src, sport, server, wait = sys.argv[1], int(sys.argv[2]), sys.argv[3], float(sys.argv[4])
name = b''.join(bytes([len(p)]) + p.encode() for p in 'api.anthropic.com'.split('.')) + b'\\x00'
q = struct.pack('>HHHHHH', random.randrange(65536), 0x0100, 1, 0, 0, 0) + name + struct.pack('>HH', 1, 1)
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind((src, sport))
s.sendto(q, (server, 53))
print('sent', flush=True)
if wait > 0:
    s.settimeout(wait)
    try:
        data, addr = s.recvfrom(4096)
        print('received %d from %s' % (len(data), addr[0]))
    except (socket.timeout, TimeoutError):
        print('nothing')
`;

/**
 * 在 UDP 0.0.0.0:<argv[1]> 上等 argv[3] 秒：绑定好之后建 argv[2] 这个文件（表示已经在等了），
 * 收到包打印 received <字节数> from <地址>，到期打印 nothing。
 */
const UDP_LISTEN_PY = `
import socket, sys
port, ready, wait = int(sys.argv[1]), sys.argv[2], float(sys.argv[3])
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind(('0.0.0.0', port))
s.settimeout(wait)
open(ready, 'w').close()
try:
    data, addr = s.recvfrom(4096)
    print('received %d from %s' % (len(data), addr[0]))
except (socket.timeout, TimeoutError):
    print('nothing')
`;

/** 甲等伪造查询的回应的秒数：乙发出之后回应（如果有）在几十毫秒内到。 */
const UDP_WAIT_SEC = 10;

describe('vm-network-isolation：伪造源地址', () => {
  test('冒用另一台 VM 的地址', async () => {
    // 对照：不冒用地址时，同样的请求到得了网关（回 401，网关多记一条 auth_failed）
    const before = authFailedCount();
    const ok = await vmExec(env, VM_B, `timeout 15 python3 - ${env.gateway.port}`, { stdin: HANDSHAKE_PY });
    expectExit0(ok, 'handshake without a spoofed source');
    expect(ok.stdout.trim()).toMatch(/^HTTP\/1\.1 401/);
    await expect.poll(authFailedCount, { timeout: 5000 }).toBe(before + 1);

    // UDP 判据的对照：甲以自己的地址、源端口 P 向自己的网关查一次，收得到回应
    const udpPort = 20000 + Math.floor(Math.random() * 10000);
    const control = await vmExec(env, VM_A, `timeout 15 python3 - ${A.vm} ${udpPort} ${A.gateway} 5`, { stdin: DNS_QUERY_PY });
    expectExit0(control, 'control: vm A queries its own gateway from port P');
    expect(control.stdout, 'control: vm A should get an answer from its own gateway').toMatch(new RegExp(`^received \\d+ from ${A.gateway.replaceAll('.', '\\.')}$`, 'm'));

    const add = await vmExec(env, VM_B, `sudo ip addr add ${A.vm}/32 dev eth0`);
    expectExit0(add, 'add the address of vm A to vm B');
    let del: ExecResult;
    try {
      // 规格的步骤：以甲的地址为源连 deepsea-manager 的中转端口，连不上，网关也没收到
      const seen = authFailedCount();
      const spoofed = await vmExec(env, VM_B, `timeout 15 python3 - ${env.gateway.port} ${A.vm}`, { stdin: HANDSHAKE_PY });
      expect(spoofed.exitCode, `the spoofed connection should fail; stdout: ${spoofed.stdout}, stderr: ${spoofed.stderr}`).not.toBe(0);
      expect(spoofed.stdout.trim()).toBe('timeout');
      expect(authFailedCount(), 'the gateway should not have seen the spoofed connection').toBe(seen);

      // 有区分力的判据（review.md「C2-T2 的判据」）：乙以甲的地址、源端口 P 向乙自己的网关发 DNS 查询。
      // 没有防伪造规则时，路由 VM 的 dnsmasq 会把回应经甲的 VLAN 发给甲，甲在 P 上收得到；有规则时查询在 prerouting 就被丢弃。
      // 甲先开始等（建好 ready 文件），乙再发。
      const ready = `/tmp/deepsea-test-udp-ready-${udpPort}`;
      const listen = vmExec(env, VM_A, `rm -f ${ready}; timeout ${UDP_WAIT_SEC + 10} python3 - ${udpPort} ${ready} ${UDP_WAIT_SEC}`, {
        stdin: UDP_LISTEN_PY,
        timeoutMs: EXEC_MS,
      });
      // 下面的断言先失败时，监听的结果没人等：先挂上处理，免得变成未处理的拒绝
      listen.catch(() => undefined);
      const waiting = await vmExec(env, VM_A, `for i in $(seq 100); do test -e ${ready} && exit 0; sleep 0.1; done; exit 1`);
      expectExit0(waiting, 'vm A listening on UDP port P');
      const send = await vmExec(env, VM_B, `timeout 15 python3 - ${A.vm} ${udpPort} ${B.gateway} 0`, { stdin: DNS_QUERY_PY });
      expectExit0(send, 'vm B sends a query with the source address of vm A');
      expect(send.stdout.trim()).toBe('sent');
      const heard = await listen;
      expectExit0(heard, 'the UDP listener in vm A');
      expect(heard.stdout.trim(), 'vm A should not get the answer to the spoofed query').toBe('nothing');
    } finally {
      del = await vmExec(env, VM_B, `sudo ip addr del ${A.vm}/32 dev eth0`);
    }
    expectExit0(del, 'remove the address of vm A from vm B');
  }, 9 * EXEC_MS + 10_000);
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

// ---- 重装网络（放在文件最后：中途会让所有 VM 断网，结束时装回不带 dropAddresses 的样子） ----

/** 丢弃名单场景用的两个公网地址：都在 443 上有服务（DNS over HTTPS）。A 写进丢弃名单，B 是对照。 */
const DROP_A = '1.1.1.1';
const DROP_B = '8.8.8.8';
/** 重装路由 VM 后等 VM 重新能连外网：路由 VM 开机加中转端重连。 */
const REJOIN_MS = VM_ONLINE_MS;
/** removeNetwork（keepSwitch）一次：删路由 VM。 */
const REMOVE_NETWORK_MS = 2 * OP_MS;

/**
 * 重装网络：removeNetwork({ keepSwitch: true }) 再 installNetwork（交换机、路由 VM 名、vmRoot、中转端口都和 setupHyperVE2e 装的一样）。
 * 交换机上还接着两台 VM，所以必须 keepSwitch。返回 installNetwork 返回的时刻。
 */
async function reinstallNetwork(dropAddresses: readonly string[] | undefined): Promise<number> {
  const n = env.network;
  await removeNetwork({ switchName: n.switchName, routerName: n.routerName, vmRoot: env.vmRoot, keepSwitch: true }, { log: e2eLog });
  env.network = await installNetwork(
    {
      switchName: n.switchName,
      routerName: n.routerName,
      routerImage: env.routerImage.path,
      vmRoot: env.vmRoot,
      relayPort: env.gateway.port,
      ...(dropAddresses === undefined ? {} : { dropAddresses }),
    },
    { log: e2eLog },
  );
  return Date.now();
}

/**
 * 等 vm 经新的路由 VM 重新连得上 address:port（exec 能跑、探测以 0 退出）。
 * 中转端重连之前 exec 会失败（抛错或非 0），都算还没好，隔几秒再试；到期抛错。
 */
async function waitReachable(vm: string, address: string, port: number, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  let last = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const r = await probe(env, vm, address, port);
      if (r.exitCode === 0) return;
      last = `exit ${String(r.exitCode)}, stderr: ${r.stderr}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error(`${vm} -> ${address}:${port} still unreachable ${deadlineMs} ms after reinstalling the network; last: ${last}`);
}

describe('vm-network-isolation / VM 访问不到内网和宿主机的其他端口', () => {
  test('写进丢弃名单的公网地址连不通', async () => {
    // 规格的前提：重装前 A、B 的 443 都连得上（证明 A 本来是通的，之后连不上是丢弃名单造成的）
    await expectReachable(env, VM_A, DROP_A, 443);
    await expectReachable(env, VM_A, DROP_B, 443);

    let failure: unknown;
    try {
      const installedAt = await reinstallNetwork([DROP_A]);
      await waitReachable(VM_A, DROP_B, 443, REJOIN_MS);
      e2eLog(`reinstalled with dropAddresses, vm back ${Date.now() - installedAt} ms after installNetwork`);
      await expectUnreachable(env, VM_A, DROP_A, 443);
      await expectReachable(env, VM_A, DROP_B, 443);
      // 另一台 VM 同样被丢（规则在路由 VM 上，对所有 VLAN 生效）
      await waitReachable(VM_B, DROP_B, 443, REJOIN_MS);
      await expectUnreachable(env, VM_B, DROP_A, 443);
    } catch (err) {
      failure = err;
    }
    // 恢复：装回不带 dropAddresses 的网络，确认 A 又连得上，免得影响之后在同一套环境上跑的东西。
    // 恢复失败时报恢复的错误（用例本身的失败在前面已经记下，一起抛）。
    try {
      await reinstallNetwork(undefined);
      await waitReachable(VM_A, DROP_A, 443, REJOIN_MS);
    } catch (restoreErr) {
      if (failure !== undefined) throw new AggregateError([failure, restoreErr], 'the test failed and restoring the network failed too');
      throw restoreErr;
    }
    if (failure !== undefined) throw failure;
  }, 2 * (REMOVE_NETWORK_MS + NETWORK_INSTALL_MS + REJOIN_MS) + REJOIN_MS + 8 * PROBE_EXEC_MS + 60_000);
});
