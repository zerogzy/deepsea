// 宿主机的公网地址（p3b-vm-access 任务 3.4，design.md 决策 5）。
import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, test } from 'vitest';
import { hostPublicAddresses, inCidr, ipv4ToInt } from '../src/infra/host-address.ts';

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:15:5d:00:00:01', internal, cidr: `${address}/24` };
}
function v6(address: string, internal = false): NetworkInterfaceInfo {
  return { address, netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:15:5d:00:00:01', internal, cidr: `${address}/64`, scopeid: 0 };
}

describe('hostPublicAddresses', () => {
  test('只留公网 IPv4：私有、回环、链路本地、CGNAT、保留网段和 IPv6 都去掉', () => {
    const r = hostPublicAddresses({
      Ethernet: [v4('203.0.114.9'), v4('192.168.1.20'), v6('2001:db8::5'), v6('fe80::1')],
      'vEthernet (Default Switch)': [v4('172.23.112.1')],
      Wlan: [v4('10.0.0.5'), v4('100.64.3.3'), v4('169.254.10.10'), v4('198.18.0.4')],
      'Loopback Pseudo-Interface 1': [v4('127.0.0.1', true), v6('::1', true)],
      Pub: [v4('8.8.4.4')],
    });
    expect(r).toEqual(['8.8.4.4', '203.0.114.9']);
  });

  test('重复地址只留一个，按数值排序（不是按字符串）', () => {
    const r = hostPublicAddresses({ a: [v4('9.9.9.9'), v4('80.1.1.1')], b: [v4('9.9.9.9'), v4('100.1.1.1')], c: undefined });
    expect(r).toEqual(['9.9.9.9', '80.1.1.1', '100.1.1.1']);
  });

  test('标成 internal 的公网地址不算', () => {
    expect(hostPublicAddresses({ a: [v4('8.8.8.8', true)] })).toEqual([]);
  });

  test('没有网卡时为空', () => {
    expect(hostPublicAddresses({})).toEqual([]);
  });
});

describe('ipv4ToInt、inCidr', () => {
  test('合法和不合法的写法', () => {
    expect(ipv4ToInt('255.255.255.255')).toBe(0xffffffff);
    expect(ipv4ToInt('0.0.0.0')).toBe(0);
    for (const bad of ['256.1.1.1', '01.2.3.4', '1.2.3', '1.2.3.4.5', '1.2.3.4/32', ' 1.2.3.4', '', '::1']) expect(ipv4ToInt(bad)).toBeUndefined();
  });

  test('网段边界', () => {
    expect(inCidr('100.64.0.0', '100.64.0.0/10')).toBe(true);
    expect(inCidr('100.127.255.255', '100.64.0.0/10')).toBe(true);
    expect(inCidr('100.128.0.0', '100.64.0.0/10')).toBe(false);
    expect(inCidr('255.255.255.255', '240.0.0.0/4')).toBe(true);
    expect(inCidr('1.2.3.4', '0.0.0.0/0')).toBe(true);
    expect(inCidr('1.2.3.4', '1.2.3.4/32')).toBe(true);
    expect(inCidr('1.2.3.5', '1.2.3.4/32')).toBe(false);
    expect(inCidr('1.2.3.4', '1.2.3.0/33')).toBe(false);
    expect(inCidr('1.2.3.4', 'not-a-cidr')).toBe(false);
  });
});
