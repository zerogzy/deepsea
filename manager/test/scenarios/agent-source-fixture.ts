// 中转端入口来源限制（p3b-vm-access design.md 决策 6）的场景测试共用的注入和连接帮手。
// gateway-routing「中转端入口只接受 VM 网络来的连接」和 admin-console「P3b 新增的设置项」的来源限制两个场景用。
//
// 注入：startTestManager({ agentEntrySource: src.inject }) 把网卡列表和来源地址交给管理端。
// - 网卡列表：src.setInterfaces(...)，可以中途换（测"网段变了""网卡出现"）。
// - 来源地址：真实连接都来自 127.0.0.1。src.setSource(addr) 让之后到来的连接"假装"来自 addr；setSource(undefined)
//   回到真实来源（测本机回环）。连接都是一条一条按顺序开的：开连接前设好，等它有结果再开下一条。
import type { NetworkInterfaceInfo } from 'node:os';
import type { Socket } from 'node:net';
import tls from 'node:tls';
import type { ConnectResult, TestManager } from '../../../packages/test-kit/src/index.ts';

/** VM 上行交换机（默认 Default Switch）在宿主机上的网卡名。 */
export const VM_NIC = 'vEthernet (Default Switch)';

/** 一次本机回环的 TLS 握手最多等多久。 */
export const HANDSHAKE_DEADLINE_MS = 5_000;

/** 一张 IPv4 网卡（os.networkInterfaces() 的形状）。cidr 形如 172.28.96.1/20。 */
export function ipv4Nic(cidr: string, mac = '00:15:5d:00:00:01'): NetworkInterfaceInfo {
  const [address, bitsText] = cidr.split('/') as [string, string];
  const bits = Number(bitsText);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const netmask = [24, 16, 8, 0].map((s) => (mask >>> s) & 0xff).join('.');
  return { address, netmask, family: 'IPv4', mac, internal: false, cidr };
}

/** 本机回环网卡（真实的 os.networkInterfaces() 里总有）。 */
export const LOOPBACK_NIC: NetworkInterfaceInfo = {
  address: '127.0.0.1',
  netmask: '255.0.0.0',
  family: 'IPv4',
  mac: '00:00:00:00:00:00',
  internal: true,
  cidr: '127.0.0.1/8',
};

/** 宿主机上有 VM 网络网卡（地址 cidr）、一张普通的局域网网卡和回环。 */
export function hostNics(vmCidr: string | undefined): NodeJS.Dict<NetworkInterfaceInfo[]> {
  const nics: NodeJS.Dict<NetworkInterfaceInfo[]> = {
    Ethernet: [ipv4Nic('192.168.1.10/24', '00:11:22:33:44:55')],
    'Loopback Pseudo-Interface 1': [LOOPBACK_NIC],
  };
  if (vmCidr !== undefined) nics[VM_NIC] = [ipv4Nic(vmCidr)];
  return nics;
}

export interface AgentSourceInjection {
  readonly inject: {
    networkInterfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
    remoteAddress: (socket: Socket) => string | undefined;
  };
  setInterfaces(nics: NodeJS.Dict<NetworkInterfaceInfo[]>): void;
  /** 之后到来的连接假装来自 addr；undefined 时用真实来源（127.0.0.1）。 */
  setSource(addr: string | undefined): void;
}

export function createAgentSourceInjection(initial: NodeJS.Dict<NetworkInterfaceInfo[]>): AgentSourceInjection {
  let nics = initial;
  let source: string | undefined;
  return {
    inject: {
      // 每次给一份新的副本，免得实现改了它影响下一次
      networkInterfaces: () => structuredClone(nics),
      remoteAddress: (socket) => source ?? socket.remoteAddress,
    },
    setInterfaces(n) {
      nics = n;
    },
    setSource(addr) {
      source = addr;
    },
  };
}

export type RawTlsResult = { secure: true } | { secure: false; error: string };

/**
 * 只做 TLS 握手（不发 HTTP），看服务端有没有完成握手。
 * 管理端在 TLS 握手之前 destroy 时，客户端收不到 ServerHello，不会有 secureConnect。
 */
export function rawTlsHandshake(m: TestManager): Promise<RawTlsResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: RawTlsResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
      socket.destroy();
    };
    const socket = tls.connect({ host: '127.0.0.1', port: m.app.agentEntry.port, servername: 'localhost', ca: m.ca });
    const timer = setTimeout(() => finish({ secure: false, error: 'timeout' }), HANDSHAKE_DEADLINE_MS);
    socket.once('secureConnect', () => finish({ secure: true }));
    socket.once('error', (err) => finish({ secure: false, error: (err as NodeJS.ErrnoException).code ?? err.message }));
    socket.once('close', () => finish({ secure: false, error: 'closed' }));
  });
}

/** 连接层面就被断开（不是握手被 HTTP 状态码拒绝）。 */
export function expectDroppedAtConnection(r: ConnectResult): { dropped: boolean; status?: number; error?: string } {
  if (r.ok) {
    r.conn.terminate();
    return { dropped: false };
  }
  return { dropped: r.status === undefined, ...(r.status !== undefined ? { status: r.status } : {}), ...(r.error !== undefined ? { error: r.error } : {}) };
}

/** 这台 VM 的中转端登记上线过几次（agent_online 日志，agentId 是 vmId）。 */
export function onlineCount(m: TestManager, vmId: string): number {
  return m.logs().filter((e) => e.event === 'agent_online' && e.agentId === vmId).length;
}

/** 凭据的几段子串：日志里出现任何一段都算泄露。 */
export function secretPieces(secret: string): string[] {
  const n = 10;
  // 跳过 deepsea_at_ 这类固定前缀，只取随机部分的子串
  const body = secret.slice(secret.lastIndexOf('_') + 1);
  const pieces = [secret, body];
  for (let i = 0; i + n <= body.length; i += n) pieces.push(body.slice(i, i + n));
  return pieces;
}
