// 单元测试：宿主机前提检查把事实转成问题列表（preflight.ts，design.md 决策 10）。只测纯函数，不读本机的防火墙。
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { parsePreflightOutput, preflightProblems, realNodePath } from './preflight.ts';
import type { PreflightFacts } from './preflight.ts';

const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const allowRule = { name: 'node', enabled: true, direction: 'Inbound', action: 'Allow', profile: 'Public' };
const good: PreflightFacts = {
  inHyperVAdmins: true,
  elevated: false,
  defaultSwitch: true,
  hostAddresses: ['172.27.80.1'],
  networkCategory: 'Public',
  firewallRules: [allowRule],
};

describe('preflightProblems', () => {
  test('全部满足：没有问题', () => {
    expect(preflightProblems(good, NODE)).toEqual([]);
    expect(preflightProblems({ ...good, inHyperVAdmins: false, elevated: true }, NODE)).toEqual([]);
  });
  test('不在 Hyper-V Administrators 组里也不是管理员', () => {
    const p = preflightProblems({ ...good, inHyperVAdmins: false }, NODE);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('Hyper-V Administrators');
  });
  test('没有 Default Switch；有交换机但宿主机没地址', () => {
    expect(preflightProblems({ ...good, defaultSwitch: false, hostAddresses: [] }, NODE)[0]).toContain('Default Switch');
    expect(preflightProblems({ ...good, hostAddresses: [] }, NODE)[0]).toContain('IPv4 address');
  });
  test('防火墙：没有规则、规则停用、方向不对、是 Block，都算没有放行；信息里有 node 的路径，写明测试不改防火墙', () => {
    for (const rules of [[], [{ ...allowRule, enabled: false }], [{ ...allowRule, direction: 'Outbound' }], [{ ...allowRule, action: 'Block' }]]) {
      const p = preflightProblems({ ...good, firewallRules: rules }, NODE);
      expect(p).toHaveLength(1);
      expect(p[0]).toContain(NODE);
      expect(p[0]).toContain('do not change the firewall');
    }
  });
  test('防火墙：规则不覆盖 Default Switch 的网络类型', () => {
    expect(preflightProblems({ ...good, firewallRules: [{ ...allowRule, profile: 'Domain, Private' }] }, NODE)[0]).toContain('Public profile');
    expect(preflightProblems({ ...good, firewallRules: [{ ...allowRule, profile: 'Any' }] }, NODE)).toEqual([]);
    expect(preflightProblems({ ...good, networkCategory: 'Private', firewallRules: [{ ...allowRule, profile: 'Domain, Private' }] }, NODE)).toEqual([]);
    // 读不到网络类型时按 Public 要求
    expect(preflightProblems({ ...good, networkCategory: '', firewallRules: [{ ...allowRule, profile: 'Private' }] }, NODE)).toHaveLength(1);
  });
  test('几样都不满足：问题都列出来', () => {
    expect(preflightProblems({ ...good, inHyperVAdmins: false, defaultSwitch: false, firewallRules: [] }, NODE)).toHaveLength(3);
  });
});

describe('parsePreflightOutput', () => {
  test('取最后一行；单元素的数组和空值都整理成数组', () => {
    const out = 'warning text\r\n{"inHyperVAdmins":true,"elevated":false,"defaultSwitch":true,"hostAddresses":"172.27.80.1","networkCategory":"Public","firewallRules":{"name":"n","enabled":true,"direction":"Inbound","action":"Allow","profile":"Any"}}\r\n';
    expect(parsePreflightOutput(out)).toEqual({
      ...good,
      firewallRules: [{ name: 'n', enabled: true, direction: 'Inbound', action: 'Allow', profile: 'Any' }],
    });
    const empty = parsePreflightOutput('{"inHyperVAdmins":false,"elevated":false,"defaultSwitch":false,"hostAddresses":null,"networkCategory":"","firewallRules":null}');
    expect(empty.hostAddresses).toEqual([]);
    expect(empty.firewallRules).toEqual([]);
  });
  test('格式不对时抛错', () => {
    expect(() => parsePreflightOutput('not json')).toThrow();
    expect(() => parsePreflightOutput('{"inHyperVAdmins":"yes"}')).toThrow(/inHyperVAdmins/);
  });
});

describe('realNodePath', () => {
  test('经目录联接的路径解开成联接指向的真实路径（防火墙规则按真实路径写）', () => {
    const dir = makeTempDir('preflight-junction');
    const real = join(dir, 'v1');
    mkdirSync(real);
    writeFileSync(join(real, 'node.exe'), '');
    const link = join(dir, 'nodejs');
    symlinkSync(real, link, 'junction');
    const got = realNodePath(join(link, 'node.exe'));
    expect(got.toLowerCase()).toBe(join(real, 'node.exe').toLowerCase());
    expect(got.toLowerCase()).not.toContain('nodejs');
  });
});
