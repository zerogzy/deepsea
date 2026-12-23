// 端到端测试用的管理端网关（p3a-vm-infra design.md 决策 10「测试网关」）。
//
// 直接用 main 上的 startGateway 和 parseConfig，配置文件模式：证书和私钥写进本次运行的临时目录，配置对象经 parseConfig
// 校验后交给 startGateway（等同于写一份配置文件再 loadConfig）。监听 0.0.0.0 的端口 0：VM 里的中转端经路由 VM 的
// DNAT 连宿主机在 Default Switch 上的地址。证书由测试 CA 签，SAN 有 moor-manager 和 localhost。
//
// 每台测试 VM 一个中转端 ID（就用 VM 名）和一个现生成的 `moor_at_` 开头的假 token，另配一个绑定它的使用端 token。
// 测试用 @moor/client-core 连 /client，调 exec 在 VM 里执行命令（正式 VM 没有 sshd，exec 是唯一的入口）。
// token 只在内存里，只对这个测试网关有效。
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createClient } from '../../../packages/client-core/src/index.ts';
import type { MoorClient } from '../../../packages/client-core/src/index.ts';
import type { ExecResult } from '../../../packages/protocol/src/index.ts';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { parseConfig } from '../../src/config.ts';
import { startGateway } from '../../src/gateway.ts';
import type { Gateway } from '../../src/gateway.ts';
import { createLogger } from '../../src/log.ts';
import { generateCa, issueServerCert } from '../../src/tls.ts';
import { generateToken, hashToken } from '../../src/tokens.ts';

/** 测试用接入 token 的格式：`moor_at_` 加 43 个 base64url 字符。 */
export const TEST_AGENT_TOKEN_PATTERN = /^moor_at_[A-Za-z0-9_-]{43}$/;
export const SERVER_CERT_HOSTS = ['moor-manager', 'localhost'] as const;

export function newAgentToken(): string {
  return `moor_at_${generateToken()}`;
}

/** 网关日志里中转端上线、下线的事件。 */
export interface AgentEvent {
  event: 'agent_online' | 'agent_offline' | 'agent_replaced';
  agentId: string;
  /** Date.now()。 */
  at: number;
}

export interface VmGateway {
  readonly port: number;
  /** 测试 CA 的证书 PEM：写进 VM 的 seed，使用端也用它。 */
  readonly caPem: string;
  /** VM 里中转端连的地址：wss://moor-manager:<端口>/agent。 */
  readonly managerUrl: string;
  /** 放证书和私钥的临时目录。 */
  readonly dir: string;
  /** 管理端写出的日志行（JSON）。 */
  readonly logLines: string[];
  readonly events: AgentEvent[];
  agentToken(vm: string): string;
  /** 这台 VM 的中转端现在是否在线。 */
  isOnline(vm: string): boolean;
  /** 等到上线；since 给出时只认这个时刻之后的上线事件。超时抛错，信息里有 VM 名。 */
  waitOnline(vm: string, timeoutMs: number, since?: number): Promise<number>;
  waitOffline(vm: string, timeoutMs: number, since?: number): Promise<number>;
  /** 这台 VM 的使用端（第一次调用时建立）。 */
  client(vm: string): MoorClient;
  /** 经使用端在 VM 里执行命令。 */
  exec(vm: string, command: string, options?: { stdin?: string; timeoutMs?: number }): Promise<ExecResult>;
  close(): Promise<void>;
}

export interface VmGatewayOptions {
  /** 测试 VM 的名字，也是中转端 ID。 */
  vms: readonly string[];
  /** 监听地址，默认 0.0.0.0。 */
  host?: string;
}

export async function startVmGateway(options: VmGatewayOptions): Promise<VmGateway> {
  const dir = makeTempDir('vmgw');
  const ca = await generateCa();
  const server = await issueServerCert(ca, SERVER_CERT_HOSTS);
  const certFile = path.join(dir, 'server.crt');
  const keyFile = path.join(dir, 'server.key');
  writeFileSync(certFile, server.certPem);
  writeFileSync(keyFile, server.keyPem, { mode: 0o600 });

  const agentTokens = new Map<string, string>();
  const clientTokens = new Map<string, string>();
  for (const vm of options.vms) {
    if (agentTokens.has(vm)) throw new Error(`duplicate vm ${vm}`);
    agentTokens.set(vm, newAgentToken());
    clientTokens.set(vm, generateToken());
  }
  const config = parseConfig(
    {
      listen: { host: options.host ?? '0.0.0.0', port: 0 },
      tls: { cert: 'server.crt', key: 'server.key' },
      agents: options.vms.map((vm) => ({ id: vm, tokenSha256: hashToken(agentTokens.get(vm)!) })),
      clients: options.vms.map((vm) => ({ name: `client-${vm}`, tokenSha256: hashToken(clientTokens.get(vm)!), agentId: vm })),
    },
    dir,
  );

  const logLines: string[] = [];
  const events: AgentEvent[] = [];
  const online = new Set<string>();
  const waiters = new Set<() => void>();
  const logger = createLogger((line) => {
    logLines.push(line);
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const ev = entry.event;
    if ((ev === 'agent_online' || ev === 'agent_offline' || ev === 'agent_replaced') && typeof entry.agentId === 'string') {
      events.push({ event: ev, agentId: entry.agentId, at: Date.now() });
      if (ev === 'agent_offline') online.delete(entry.agentId);
      else online.add(entry.agentId);
      for (const w of [...waiters]) w();
    }
  });
  const gateway: Gateway = await startGateway({ config, logger });
  const clients = new Map<string, MoorClient>();

  const waitEvent = (vm: string, want: AgentEvent['event'][], timeoutMs: number, since: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const check = (): boolean => {
        const hit = events.find((e) => e.agentId === vm && want.includes(e.event) && e.at >= since);
        if (hit === undefined) return false;
        cleanup();
        resolve(hit.at);
        return true;
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`${vm}: no ${want.join('/')} within ${timeoutMs} ms`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(check);
      };
      if (!check()) waiters.add(check);
    });

  const client = (vm: string): MoorClient => {
    const token = clientTokens.get(vm);
    if (token === undefined) throw new Error(`unknown vm ${vm}`);
    let c = clients.get(vm);
    if (c === undefined) {
      c = createClient({ url: `wss://localhost:${gateway.port}/client`, ca: ca.certPem, token, backoff: { initialMs: 100, maxMs: 1000 } });
      clients.set(vm, c);
    }
    return c;
  };

  return {
    port: gateway.port,
    caPem: ca.certPem,
    managerUrl: `wss://moor-manager:${gateway.port}/agent`,
    dir,
    logLines,
    events,
    agentToken: (vm) => {
      const t = agentTokens.get(vm);
      if (t === undefined) throw new Error(`unknown vm ${vm}`);
      return t;
    },
    isOnline: (vm) => online.has(vm),
    waitOnline: (vm, timeoutMs, since = 0) => waitEvent(vm, ['agent_online', 'agent_replaced'], timeoutMs, since),
    waitOffline: (vm, timeoutMs, since = 0) => waitEvent(vm, ['agent_offline'], timeoutMs, since),
    client,
    exec: async (vm, command, opts = {}) => {
      const c = client(vm);
      await c.waitConnected(10_000);
      const timeoutMs = opts.timeoutMs ?? 30_000;
      return c.call(
        'exec',
        { command, timeoutMs, ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }) },
        { timeoutMs: timeoutMs + 10_000 },
      );
    },
    close: async () => {
      await Promise.allSettled([...clients.values()].map((c) => c.close()));
      await gateway.close();
    },
  };
}

/**
 * 读宿主机在 Default Switch 上的 IPv4 地址（只读：`Get-NetIPAddress`）。找不到时返回 undefined。
 * 输出只取符合点分十进制的行。
 */
export function defaultSwitchHostAddress(): string | undefined {
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-NetIPAddress -InterfaceAlias 'vEthernet (Default Switch)' -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress }",
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  if (r.status !== 0) return undefined;
  return parseIpv4Lines(r.stdout)[0];
}

/** 从输出里挑出合法的 IPv4 地址（每行一个）。 */
export function parseIpv4Lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(l));
}
