// 场景测试（单元层）：public-entry / 启用后使用端入口只接受经 frp 进来的连接——PROXY v2 头的解析 parseProxyV2。
// 依据：openspec/changes/p3b-vm-access/specs/public-entry/spec.md「启用后使用端入口只接受经 frp 进来的连接」「来源地址取自 PROXY 头」；
//       design.md 决策 7「使用端入口」（签名 12 字节；第 13 字节必须 0x21；第 14 字节 0x11 或 0x21；第 15、16 字节地址段长度；
//       超过 536 字节、签名或版本命令不对、地址族不认识：拒绝）；tasks.md 14.3；
//       manager/src/frp/proxy-protocol.ts 的接口（need_more / ok / reject 和四种原因）。
// 集成层的场景（不带头直连、只监听本机、头不合规、头发了一半、头和握手数据在同一个包里）在 front-server.int.test.ts。
import net from 'node:net';
import { describe, expect, test } from 'vitest';
import { parseProxyV2, PROXY_HEADER_TIMEOUT_MS, PROXY_V2_MAX_ADDRESS_LENGTH, PROXY_V2_SIGNATURE } from '../../../src/frp/proxy-protocol.ts';
import { assertSignatureConstant, goodIpv4Header, normalizeIpv6, proxyV2Header, SIGNATURE } from './proxy-helpers.ts';

/** 固定部分：签名 12 + 版本命令 1 + 地址族 1 + 长度 2。 */
const FIXED = 16;

describe('public-entry / PROXY v2 头的解析 / 常量', () => {
  test('签名是 haproxy 规范的 12 字节，地址段上限 536，读头期限 3 秒', () => {
    assertSignatureConstant();
    expect(PROXY_V2_SIGNATURE.length).toBe(12);
    expect(PROXY_V2_MAX_ADDRESS_LENGTH).toBe(536);
    expect(PROXY_HEADER_TIMEOUT_MS).toBe(3000);
  });
});

describe('public-entry / PROXY v2 头的解析 / IPv4', () => {
  test('TCP over IPv4 的合规头：来源地址、端口（大端，大于 32767 也对）和头长度 28 都对', () => {
    const h = proxyV2Header({ family: 'ipv4', src: '203.0.113.9', srcPort: 51234, dst: '127.0.0.1', dstPort: 7000 });
    expect(h.length).toBe(FIXED + 12);
    expect(parseProxyV2(h)).toEqual({ kind: 'ok', headerLength: 28, source: { address: '203.0.113.9', port: 51234 } });
  });

  test('头后面跟着的 TLS 字节不算进头：headerLength 仍是 28，传入的 buf 不被改', () => {
    const h = goodIpv4Header('198.51.100.200', 1);
    const tail = Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc]);
    const buf = Buffer.concat([h, tail]);
    const copy = Buffer.from(buf);
    expect(parseProxyV2(buf)).toEqual({ kind: 'ok', headerLength: 28, source: { address: '198.51.100.200', port: 1 } });
    expect(buf.equals(copy)).toBe(true);
  });

  test('地址段带 TLV（长度 12 + 7）：TLV 算在头里，headerLength 是 16 + 19', () => {
    const tlv = Buffer.from([0x04, 0x00, 0x04, 0x6d, 0x6f, 0x6f, 0x72]); // PP2_TYPE_NOOP，4 字节值
    const h = proxyV2Header({ family: 'ipv4', src: '192.0.2.1', srcPort: 443, dst: '127.0.0.1', dstPort: 7000, tlv });
    const buf = Buffer.concat([h, Buffer.from([0x16, 0x03, 0x01])]);
    expect(parseProxyV2(buf)).toEqual({ kind: 'ok', headerLength: FIXED + 19, source: { address: '192.0.2.1', port: 443 } });
  });

  test('地址段长度正好是上限 536：合规，headerLength 552', () => {
    const tlv = Buffer.alloc(PROXY_V2_MAX_ADDRESS_LENGTH - 12, 0);
    tlv[0] = 0x04; // NOOP
    tlv.writeUInt16BE(tlv.length - 3, 1);
    const h = proxyV2Header({ family: 'ipv4', src: '192.0.2.7', srcPort: 2, dst: '127.0.0.1', dstPort: 7000, tlv });
    expect(h.length).toBe(FIXED + 536);
    expect(parseProxyV2(h)).toEqual({ kind: 'ok', headerLength: 552, source: { address: '192.0.2.7', port: 2 } });
  });
});

describe('public-entry / PROXY v2 头的解析 / IPv6', () => {
  const cases: Array<[string, number]> = [
    ['2001:db8::5', 40000],
    ['::1', 65535],
    ['2001:db8:85a3:0:0:8a2e:370:7334', 8080],
  ];
  for (const [addr, port] of cases) {
    test(`TCP over IPv6 的合规头（来源 ${addr}）：地址是 IPv6、规范化后相等，端口和头长度 52 都对`, () => {
      const h = proxyV2Header({ family: 'ipv6', src: addr, srcPort: port, dst: '::1', dstPort: 7000 });
      const r = parseProxyV2(Buffer.concat([h, Buffer.from([0x16, 0x03])]));
      expect(r.kind).toBe('ok');
      if (r.kind !== 'ok') return;
      expect(r.headerLength).toBe(FIXED + 36);
      expect(r.source.port).toBe(port);
      expect(net.isIPv6(r.source.address)).toBe(true);
      expect(normalizeIpv6(r.source.address)).toBe(normalizeIpv6(addr));
    });
  }
});

describe('public-entry / PROXY v2 头的解析 / 头不完整要更多字节', () => {
  const h4 = goodIpv4Header();
  const h6 = proxyV2Header({ family: 'ipv6', src: '2001:db8::5', srcPort: 1, dst: '::1', dstPort: 2 });
  const cases: Array<[string, Buffer]> = [
    ['空的', Buffer.alloc(0)],
    ['只有 1 字节签名', h4.subarray(0, 1)],
    ['只有前 8 字节', h4.subarray(0, 8)],
    ['只有 12 字节签名', h4.subarray(0, 12)],
    ['只到第 15 字节（长度只有一半）', h4.subarray(0, 15)],
    ['只有 16 字节固定部分', h4.subarray(0, 16)],
    ['IPv4 地址段只到一半（16 + 6）', h4.subarray(0, 22)],
    ['IPv4 地址段差最后 1 字节', h4.subarray(0, 27)],
    ['IPv6 地址段只到 16 + 20', h6.subarray(0, 36)],
  ];
  for (const [what, buf] of cases) {
    test(`${what} → need_more`, () => {
      expect(parseProxyV2(Buffer.from(buf))).toEqual({ kind: 'need_more' });
    });
  }

  test('TLV 还没收全（地址段写 12 + 7、只来了 12 + 3）→ need_more', () => {
    const tlv = Buffer.from([0x04, 0x00, 0x04, 0x6d, 0x6f, 0x6f, 0x72]);
    const h = proxyV2Header({ family: 'ipv4', src: '192.0.2.1', srcPort: 443, dst: '127.0.0.1', dstPort: 7000, tlv });
    expect(parseProxyV2(h.subarray(0, FIXED + 15))).toEqual({ kind: 'need_more' });
  });
});

describe('public-entry / PROXY v2 头的解析 / 签名不对', () => {
  test('第 12 字节不对（其余都对）→ bad_signature', () => {
    const h = goodIpv4Header();
    h[11] = 0x0b;
    expect(parseProxyV2(h)).toEqual({ kind: 'reject', reason: 'bad_signature' });
  });

  test('只来了 5 字节、第 5 字节就对不上 → 立即 bad_signature，不等更多', () => {
    const b = Buffer.from(SIGNATURE.subarray(0, 5));
    b[4] = 0x01;
    expect(parseProxyV2(b)).toEqual({ kind: 'reject', reason: 'bad_signature' });
  });

  test('TLS ClientHello 开头的字节（0x16 0x03 0x01）→ 立即 bad_signature', () => {
    expect(parseProxyV2(Buffer.from([0x16, 0x03, 0x01]))).toEqual({ kind: 'reject', reason: 'bad_signature' });
  });
});

describe('public-entry / PROXY v2 头的解析 / v1 的文本头', () => {
  test('完整的 v1 头 "PROXY TCP4 ..." → bad_signature', () => {
    const v1 = Buffer.from('PROXY TCP4 203.0.113.9 127.0.0.1 51234 443\r\n', 'latin1');
    expect(parseProxyV2(v1)).toEqual({ kind: 'reject', reason: 'bad_signature' });
  });

  test('只来了前 6 字节 "PROXY " → 立即 bad_signature', () => {
    expect(parseProxyV2(Buffer.from('PROXY ', 'latin1'))).toEqual({ kind: 'reject', reason: 'bad_signature' });
  });
});

describe('public-entry / PROXY v2 头的解析 / 版本命令不对', () => {
  const cases: Array<[string, number]> = [
    ['命令是 LOCAL（0x20）', 0x20],
    ['版本 1（0x11）', 0x11],
    ['版本 3（0x31）', 0x31],
    ['命令不认识（0x22）', 0x22],
    ['0x00', 0x00],
  ];
  for (const [what, vc] of cases) {
    test(`${what} → bad_version_command`, () => {
      const h = proxyV2Header({ family: 'ipv4', src: '203.0.113.9', srcPort: 1, dst: '127.0.0.1', dstPort: 2, versionCommand: vc });
      expect(parseProxyV2(h)).toEqual({ kind: 'reject', reason: 'bad_version_command' });
    });
  }
});

describe('public-entry / PROXY v2 头的解析 / 地址族不认识', () => {
  const cases: Array<[string, number]> = [
    ['UNIX stream（0x31）', 0x31],
    ['UNIX dgram（0x32）', 0x32],
    ['UDP over IPv4（0x12）', 0x12],
    ['UDP over IPv6（0x22）', 0x22],
    ['UNSPEC（0x00）', 0x00],
    ['0x41', 0x41],
  ];
  for (const [what, fam] of cases) {
    test(`${what} → bad_family`, () => {
      // 地址段给足 IPv6 的 36 字节，免得因为长度不够被另判
      const h = proxyV2Header({ family: 'ipv6', src: '2001:db8::5', srcPort: 1, dst: '::1', dstPort: 2, familyByte: fam });
      expect(parseProxyV2(h)).toEqual({ kind: 'reject', reason: 'bad_family' });
    });
  }
});

describe('public-entry / PROXY v2 头的解析 / 长度超限', () => {
  test('地址段长度 60000、只来了 16 字节固定部分 → 立即 too_long，不等那 60000 字节', () => {
    const h = goodIpv4Header().subarray(0, FIXED);
    const b = Buffer.from(h);
    b.writeUInt16BE(60000, 14);
    expect(parseProxyV2(b)).toEqual({ kind: 'reject', reason: 'too_long' });
  });

  test('地址段长度 537（上限加 1）→ too_long', () => {
    const b = Buffer.concat([proxyV2Header({ family: 'ipv4', src: '192.0.2.1', srcPort: 1, dst: '127.0.0.1', dstPort: 2, lengthOverride: 537 }), Buffer.alloc(525)]);
    expect(b.length).toBe(FIXED + 537);
    expect(parseProxyV2(b)).toEqual({ kind: 'reject', reason: 'too_long' });
  });

  test('地址段长度 0xffff → too_long', () => {
    const b = Buffer.from(goodIpv4Header().subarray(0, FIXED));
    b.writeUInt16BE(0xffff, 14);
    expect(parseProxyV2(b)).toEqual({ kind: 'reject', reason: 'too_long' });
  });
});

describe('public-entry / PROXY v2 头的解析 / 地址段比地址族要的短', () => {
  // 规格只说"拒绝"，ProxyRejectReason 里没有专门的原因，这里只断言是 reject
  const cases: Array<[string, Buffer]> = [
    ['IPv4 地址段长度 11（要 12）', proxyV2Header({ family: 'ipv4', src: '203.0.113.9', srcPort: 1, dst: '127.0.0.1', dstPort: 2, lengthOverride: 11 })],
    ['IPv4 地址段长度 0', proxyV2Header({ family: 'ipv4', src: '203.0.113.9', srcPort: 1, dst: '127.0.0.1', dstPort: 2, lengthOverride: 0 })],
    ['IPv6 地址段长度 12（要 36）', proxyV2Header({ family: 'ipv6', src: '2001:db8::5', srcPort: 1, dst: '::1', dstPort: 2, lengthOverride: 12 })],
    ['IPv6 地址段长度 35', proxyV2Header({ family: 'ipv6', src: '2001:db8::5', srcPort: 1, dst: '::1', dstPort: 2, lengthOverride: 35 })],
  ];
  for (const [what, buf] of cases) {
    test(`${what} → reject`, () => {
      expect(parseProxyV2(buf).kind).toBe('reject');
    });
  }
});
