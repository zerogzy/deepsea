// Hyper-V 端到端测试的宿主机前提检查（p3a-vm-infra design.md 决策 10「宿主机前提检查」），只读。
//
// 查四样：当前用户在 Hyper-V Administrators 组里或是已提权的管理员；Default Switch 存在、宿主机在它上面有 IPv4 地址；
// 防火墙有启用的、允许入站的规则放行跑测试的 node.exe（process.execPath 解开目录联接后的真实路径），并且覆盖 Default Switch 那张网卡的网络类型。
// 事实由 preflight.ps1 读出（-File，node.exe 路径作为参数值传入），判断写成纯函数 preflightProblems。
// 不满足时端到端文件在 beforeAll 里失败，信息写明缺什么、要用户做什么。测试不改防火墙。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultPowerShellPath } from '../../src/hyperv/powershell.ts';

const SCRIPT = fileURLToPath(new URL('../../hyperv/preflight.ps1', import.meta.url));

/**
 * 跑测试的 node.exe 的真实路径。防火墙按进程映像的真实路径匹配规则；经 nvm 这类目录联接启动时，
 * process.execPath 是联接里的路径（例如 C:\nvm4w\nodejs\node.exe），规则里写的是联接指向的目录。
 */
export function realNodePath(execPath: string = process.execPath): string {
  return realpathSync.native(execPath);
}

export interface FirewallRuleFact {
  name: string;
  enabled: boolean;
  /** Inbound、Outbound。 */
  direction: string;
  /** Allow、Block。 */
  action: string;
  /** Get-NetFirewallRule 的 Profile，如 "Any"、"Public"、"Domain, Private"。 */
  profile: string;
  /** 端口筛选器的 Protocol，如 "Any"、"TCP"、"6"；读不到时为空字符串。 */
  protocol: string;
  /** 本地端口，"Any" 或逗号分隔的端口；读不到时为空字符串。 */
  localPort: string;
  /** 远端地址，"Any" 或逗号分隔的地址；读不到时为空字符串。 */
  remoteAddress: string;
}

export interface PreflightFacts {
  inHyperVAdmins: boolean;
  elevated: boolean;
  /** Get-VMSwitch 能不能调（不在 Hyper-V Administrators 组里时会失败）。 */
  hypervQueryOk: boolean;
  defaultSwitch: boolean;
  hostAddresses: string[];
  /** Default Switch 网卡的网络类型（Public、Private、DomainAuthenticated），读不到时为空字符串。 */
  networkCategory: string;
  firewallRules: FirewallRuleFact[];
}

/** 网络类型对应的防火墙配置文件名。 */
const CATEGORY_PROFILE: Record<string, string> = { Public: 'Public', Private: 'Private', DomainAuthenticated: 'Domain' };

function coversProfile(ruleProfile: string, category: string): boolean {
  const parts = ruleProfile.split(',').map((s) => s.trim());
  if (parts.includes('Any')) return true;
  const want = CATEGORY_PROFILE[category];
  // 读不到网络类型时，只认覆盖 Public 的规则（Default Switch 通常是 Public）
  return parts.includes(want ?? 'Public');
}

/** 规则放行任意 TCP 端口、任意远端地址（中转端口是网关随机监听的，来源是路由 VM 在 Default Switch 上的地址）。 */
function allowsAnyTcp(r: FirewallRuleFact): boolean {
  const proto = r.protocol.trim().toUpperCase();
  return (proto === 'ANY' || proto === 'TCP' || proto === '6') && r.localPort.trim() === 'Any' && r.remoteAddress.trim() === 'Any';
}

/** 把检查结果转成要用户处理的问题列表（纯函数）。空列表表示通过。 */
export function preflightProblems(f: PreflightFacts, nodePath: string): string[] {
  const problems: string[] = [];
  const groupHint = 'add it (Computer Management > Local Users and Groups), then sign out and in again';
  if (!f.inHyperVAdmins && !f.elevated) {
    problems.push(`the current user is not in the local "Hyper-V Administrators" group: ${groupHint}`);
  } else if (!f.hypervQueryOk) {
    problems.push(`Get-VMSwitch failed for the current user: check that it is in the local "Hyper-V Administrators" group (${groupHint}) and that Hyper-V is enabled`);
  }
  if (f.hypervQueryOk) {
    if (!f.defaultSwitch) problems.push('the Hyper-V "Default Switch" does not exist: it comes with Hyper-V on Windows 10/11; re-enable Hyper-V or restart the host');
    else if (f.hostAddresses.length === 0) problems.push('the host has no IPv4 address on "vEthernet (Default Switch)": restart the host or the Hyper-V service');
  }
  const cat = f.networkCategory === '' ? 'Public' : f.networkCategory;
  const inbound = f.firewallRules.filter((r) => r.enabled && r.direction === 'Inbound' && coversProfile(r.profile, f.networkCategory));
  // Windows 防火墙里 Block 压过 Allow
  for (const r of inbound.filter((x) => x.action === 'Block')) {
    problems.push(`the enabled inbound Block firewall rule "${r.name}" for ${nodePath} covers the ${cat} profile: an administrator must disable it (the tests do not change the firewall)`);
  }
  const allow = f.firewallRules.filter((r) => r.enabled && r.direction === 'Inbound' && r.action === 'Allow');
  if (allow.length === 0) {
    problems.push(`no enabled inbound Allow firewall rule for ${nodePath}: an administrator must add one (the tests do not change the firewall)`);
  } else if (!allow.some((r) => coversProfile(r.profile, f.networkCategory))) {
    problems.push(`the inbound Allow firewall rules for ${nodePath} do not cover the ${cat} profile of "vEthernet (Default Switch)"`);
  } else if (!allow.some((r) => coversProfile(r.profile, f.networkCategory) && allowsAnyTcp(r))) {
    problems.push(
      `no inbound Allow firewall rule for ${nodePath} on the ${cat} profile allows any TCP port from any remote address ` +
        '(the relay port is chosen at random): an administrator must widen one (the tests do not change the firewall)',
    );
  }
  return problems;
}

/** 解析 preflight.ps1 的输出（最后一行 JSON）。格式不对时抛错。 */
export function parsePreflightOutput(stdout: string): PreflightFacts {
  const last = stdout.trim().split(/\r?\n/).at(-1) ?? '';
  const v = JSON.parse(last) as Record<string, unknown>;
  const arr = (x: unknown): unknown[] => (x === null || x === undefined ? [] : Array.isArray(x) ? x : [x]);
  const bool = (k: string): boolean => {
    if (typeof v[k] !== 'boolean') throw new Error(`preflight output: ${k} is not a boolean`);
    return v[k];
  };
  return {
    inHyperVAdmins: bool('inHyperVAdmins'),
    elevated: bool('elevated'),
    hypervQueryOk: bool('hypervQueryOk'),
    defaultSwitch: bool('defaultSwitch'),
    hostAddresses: arr(v.hostAddresses).map(String),
    networkCategory: typeof v.networkCategory === 'string' ? v.networkCategory : '',
    firewallRules: arr(v.firewallRules).map((r) => {
      const o = r as Record<string, unknown>;
      const str = (x: unknown): string => (typeof x === 'string' ? x : '');
      return {
        name: String(o.name),
        enabled: o.enabled === true,
        direction: String(o.direction),
        action: String(o.action),
        profile: String(o.profile),
        protocol: str(o.protocol),
        localPort: str(o.localPort),
        remoteAddress: str(o.remoteAddress),
      };
    }),
  };
}

/** 在本机读一次事实（只读）。 */
export function readPreflightFacts(nodePath: string = realNodePath()): PreflightFacts {
  const r = spawnSync(defaultPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Program', nodePath], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (r.status !== 0) {
    // stderr 里只有 PowerShell 的报错（没有凭据），带上前几行，用户才看得出缺什么
    const err = (r.stderr ?? '').split(/\r?\n/).filter((l) => l.trim() !== '').slice(0, 5).join('\n');
    throw new Error(`preflight.ps1 failed (exit ${String(r.status)})${err === '' ? '' : `:\n${err}`}`);
  }
  return parsePreflightOutput(r.stdout);
}

/** 检查不通过时抛错，信息里列出全部问题。 */
export function assertPreflight(nodePath: string = realNodePath()): PreflightFacts {
  const facts = readPreflightFacts(nodePath);
  const problems = preflightProblems(facts, nodePath);
  if (problems.length > 0) throw new Error(`Hyper-V e2e preflight failed:\n- ${problems.join('\n- ')}`);
  return facts;
}

// 手动跑一次：node manager/test/hyperv/preflight.ts
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) {
  setImmediate(() => {
    process.exitCode = 1;
    try {
      const nodePath = realNodePath();
      const facts = readPreflightFacts(nodePath);
      const problems = preflightProblems(facts, nodePath);
      process.stdout.write(`${JSON.stringify(facts)}\n`);
      process.stdout.write(problems.length === 0 ? 'preflight ok\n' : `preflight failed:\n- ${problems.join('\n- ')}\n`);
      process.exitCode = problems.length === 0 ? 0 : 1;
    } catch (err) {
      process.stderr.write(`${(err as Error).message}\n`);
    }
  });
}
