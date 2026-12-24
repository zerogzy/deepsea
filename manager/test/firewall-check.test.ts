// infra/firewall-check.ts 的纯函数：哪些规则算放行中转端口，preflight.ps1 输出的解析。
import { describe, expect, test } from 'vitest';
import { firewallAllows, firewallCommand, parseFirewallFacts } from '../src/infra/firewall-check.ts';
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
