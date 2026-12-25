// 防火墙只读检查（p3b-vm-access design.md 决策 3；规格 host-infra「防火墙只检查不修改」）。
//
// 用 P3a preflight 的同一个只读查询（manager/hyperv/preflight.ps1：列出 node.exe 的防火墙规则），看有没有一条
// 启用的、入站、Allow、TCP、本地端口含中转端口（或 Any）、远端地址 Any 的规则。管理端不改防火墙：
// 没有放行时只给出管理员要运行的命令（New-NetFirewallRule），自己不执行。
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultPowerShellPath } from '../hyperv/powershell.ts';

export type FirewallState =
  | { state: 'unknown' }
  | { state: 'allowed' }
  | { state: 'blocked'; command: string }
  | { state: 'error'; error: string };

/**
 * 查一次：relayPort 是中转端入口的端口。signal 触发时结束查询（真的查询结束它起的 PowerShell），回 error
 * （审查意见 F15：关闭管理端时不留下子进程）。
 */
export type FirewallCheck = (relayPort: number, signal?: AbortSignal) => Promise<FirewallState>;

/** createFirewallCheck 启动查询用的函数（execFile 的这一种调用；测试换掉它，不启动 PowerShell）。 */
export type FirewallExec = (
  file: string,
  args: string[],
  options: { encoding: 'utf8'; timeout: number; windowsHide: boolean; maxBuffer: number; signal?: AbortSignal },
  callback: (err: Error | null, stdout: string) => void,
) => void;

const defaultExec: FirewallExec = (file, args, options, callback) => {
  execFile(file, args, options, (err, stdout) => callback(err, stdout));
};

/** 没有放行时给管理员运行的命令（以管理员身份的 PowerShell）。 */
export function firewallCommand(relayPort: number, nodePath: string): string {
  return `New-NetFirewallRule -DisplayName "DeepSea agent entry ${relayPort}" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${relayPort} -Program "${nodePath}"`;
}

/** preflight.ps1 输出里的一条防火墙规则。 */
export interface FirewallRuleFact {
  enabled: boolean;
  direction: string;
  action: string;
  profile: string;
  protocol: string;
  localPort: string;
  remoteAddress: string;
}

/** 网络类型对应的防火墙配置文件名（和 preflight.ts 一致）。 */
const CATEGORY_PROFILE: Record<string, string> = { Public: 'Public', Private: 'Private', DomainAuthenticated: 'Domain' };

function coversProfile(ruleProfile: string, category: string): boolean {
  const parts = ruleProfile.split(',').map((p) => p.trim());
  if (parts.includes('Any')) return true;
  // 读不到网络类型时，只认覆盖 Public 的规则（Default Switch 通常是 Public）
  return parts.includes(CATEGORY_PROFILE[category] ?? 'Public');
}

/** 本地端口一项是否含 port：Any、单个端口、a-b 的范围，逗号分隔。 */
function coversPort(localPort: string, port: number): boolean {
  return localPort.split(',').some((raw) => {
    const p = raw.trim();
    if (p === 'Any') return true;
    const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(p);
    if (m === null) return false;
    const lo = Number(m[1]);
    const hi = m[2] === undefined ? lo : Number(m[2]);
    return port >= lo && port <= hi;
  });
}

/** 有没有一条规则放行 Default Switch 那一侧来的、到中转端口的 TCP 入站（纯函数）。 */
export function firewallAllows(rules: readonly FirewallRuleFact[], category: string, relayPort: number): boolean {
  return rules.some((r) => {
    const proto = r.protocol.trim().toUpperCase();
    return (
      r.enabled &&
      r.direction === 'Inbound' &&
      r.action === 'Allow' &&
      coversProfile(r.profile, category) &&
      (proto === 'ANY' || proto === 'TCP' || proto === '6') &&
      coversPort(r.localPort, relayPort) &&
      r.remoteAddress.trim() === 'Any'
    );
  });
}

/** 只读查询的脚本（P3a preflight 的同一个）。 */
const PREFLIGHT_SCRIPT = fileURLToPath(new URL('../../hyperv/preflight.ps1', import.meta.url));
/** 查询的期限。 */
export const FIREWALL_CHECK_TIMEOUT_MS = 120_000;

/** 解析 preflight.ps1 的输出（最后一行 JSON）里和防火墙有关的部分。格式不对时抛错。 */
export function parseFirewallFacts(stdout: string): { category: string; rules: FirewallRuleFact[] } {
  const last = stdout.trim().split(/\r?\n/).at(-1) ?? '';
  const v = JSON.parse(last) as Record<string, unknown>;
  const arr = (x: unknown): unknown[] => (x === null || x === undefined ? [] : Array.isArray(x) ? x : [x]);
  const str = (x: unknown): string => (typeof x === 'string' ? x : '');
  return {
    category: str(v.networkCategory),
    rules: arr(v.firewallRules).map((r) => {
      const o = r as Record<string, unknown>;
      return {
        enabled: o.enabled === true,
        direction: str(o.direction),
        action: str(o.action),
        profile: str(o.profile),
        protocol: str(o.protocol),
        localPort: str(o.localPort),
        remoteAddress: str(o.remoteAddress),
      };
    }),
  };
}

// PowerShell 跑 preflight.ps1（-File，node.exe 的路径作为参数值），不改任何东西。
/**
 * 真的查询。nodePath 默认是 node.exe 的真实路径：防火墙按进程映像的真实路径匹配规则，经 nvm 这类目录联接启动时
 * process.execPath 是联接里的路径（同 preflight.ts 的 realNodePath）。
 */
export function createFirewallCheck(nodePath: string = realpathSync.native(process.execPath), exec: FirewallExec = defaultExec): FirewallCheck {
  return (relayPort, signal) =>
    new Promise<FirewallState>((resolve) => {
      exec(
        defaultPowerShellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PREFLIGHT_SCRIPT, '-Program', nodePath],
        // signal：execFile 在 abort 时结束它自己起的这个子进程（按句柄，不按名字找）
        {
          encoding: 'utf8',
          timeout: FIREWALL_CHECK_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          ...(signal === undefined ? {} : { signal }),
        },
        (err, stdout) => {
          if (err !== null) {
            resolve({ state: 'error', error: 'the read-only firewall query failed' });
            return;
          }
          try {
            const facts = parseFirewallFacts(stdout);
            resolve(firewallAllows(facts.rules, facts.category, relayPort) ? { state: 'allowed' } : { state: 'blocked', command: firewallCommand(relayPort, nodePath) });
          } catch {
            resolve({ state: 'error', error: 'cannot parse the firewall query output' });
          }
        },
      );
    });
}
