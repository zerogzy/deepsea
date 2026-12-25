// infra/firewall-check.ts 的纯函数：哪些规则算放行中转端口，preflight.ps1 输出的解析。
import { describe, expect, test } from 'vitest';
import { createFirewallCheck, firewallAllows, firewallCommand, parseFirewallFacts } from '../src/infra/firewall-check.ts';
import type { FirewallRuleFact } from '../src/infra/firewall-check.ts';

const ALLOW: FirewallRuleFact = {
  enabled: true,
  direction: 'Inbound',
  action: 'Allow',
  profile: 'Public',
  protocol: 'TCP',
  localPort: '8443',
  remoteAddress: 'Any',
};

describe('firewallAllows', () => {
  test('启用的入站 Allow、TCP、端口对上、远端 Any、覆盖网络类型：放行', () => {
    expect(firewallAllows([ALLOW], 'Public', 8443)).toBe(true);
  });

  test('端口写成 Any、范围或列表也算', () => {
    expect(firewallAllows([{ ...ALLOW, localPort: 'Any' }], 'Public', 9443)).toBe(true);
    expect(firewallAllows([{ ...ALLOW, localPort: '8000-9000' }], 'Public', 8443)).toBe(true);
    expect(firewallAllows([{ ...ALLOW, localPort: '80, 8443' }], 'Public', 8443)).toBe(true);
    expect(firewallAllows([{ ...ALLOW, protocol: 'Any' }], 'Public', 8443)).toBe(true);
  });

  test('每一项不满足都不算放行', () => {
    const cases: Partial<FirewallRuleFact>[] = [
      { enabled: false },
      { direction: 'Outbound' },
      { action: 'Block' },
      { profile: 'Private' },
      { protocol: 'UDP' },
      { localPort: '8444' },
      { localPort: '8000-8442' },
      { localPort: 'RPC' },
      { remoteAddress: '192.168.1.0/24' },
    ];
    for (const c of cases) expect(firewallAllows([{ ...ALLOW, ...c }], 'Public', 8443), JSON.stringify(c)).toBe(false);
    expect(firewallAllows([], 'Public', 8443)).toBe(false);
  });

  test('网络类型：Any 覆盖所有；Private 网络要 Private 规则；读不到网络类型时只认 Public', () => {
    expect(firewallAllows([{ ...ALLOW, profile: 'Any' }], 'Private', 8443)).toBe(true);
    expect(firewallAllows([{ ...ALLOW, profile: 'Domain, Private' }], 'Private', 8443)).toBe(true);
    expect(firewallAllows([ALLOW], 'Private', 8443)).toBe(false);
    expect(firewallAllows([ALLOW], '', 8443)).toBe(true);
    expect(firewallAllows([{ ...ALLOW, profile: 'Private' }], '', 8443)).toBe(false);
  });
});

describe('parseFirewallFacts', () => {
  test('取最后一行 JSON；单条规则（不是数组）和缺的字段按空处理', () => {
    const out = `WARNING: something\n${JSON.stringify({ networkCategory: 'Public', firewallRules: { enabled: true, direction: 'Inbound', action: 'Allow', profile: 'Any' } })}\n`;
    expect(parseFirewallFacts(out)).toEqual({
      category: 'Public',
      rules: [{ enabled: true, direction: 'Inbound', action: 'Allow', profile: 'Any', protocol: '', localPort: '', remoteAddress: '' }],
    });
    expect(parseFirewallFacts(JSON.stringify({ firewallRules: null }))).toEqual({ category: '', rules: [] });
  });

  test('不是 JSON 时抛错', () => {
    expect(() => parseFirewallFacts('not json')).toThrow();
    expect(() => parseFirewallFacts('')).toThrow();
  });
});

test('firewallCommand：只是给管理员看的文字，里面有端口和程序路径', () => {
  const cmd = firewallCommand(9443, 'C:\\Program Files\\nodejs\\node.exe');
  expect(cmd).toContain('-LocalPort 9443');
  expect(cmd).toContain('-Program "C:\\Program Files\\nodejs\\node.exe"');
  expect(cmd).toContain('-Direction Inbound');
});

// 审查意见 F15：关闭管理端时要能结束正在查的 PowerShell。查询把 AbortSignal 交给 execFile（execFile 收到 abort 时
// 结束它自己起的子进程）。这里换掉 execFile，只看交给它的选项，不启动 PowerShell。
describe('createFirewallCheck 的结束（审查意见 F15）', () => {
  test('把调用方的 AbortSignal 交给 execFile；被结束时回 error', async () => {
    const seen: Array<{ signal: AbortSignal | undefined }> = [];
    const check = createFirewallCheck('C:\\deepsea-test\\node.exe', (_file, _args, options, cb) => {
      seen.push({ signal: options.signal });
      options.signal?.addEventListener('abort', () => cb(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }), ''), { once: true });
    });
    const ac = new AbortController();
    const p = check(8443, ac.signal);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.signal, '交给 execFile 的就是调用方的 signal').toBe(ac.signal);
    ac.abort();
    expect((await p).state).toBe('error');
  });
});
