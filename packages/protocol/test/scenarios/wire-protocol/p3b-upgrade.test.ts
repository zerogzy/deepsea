// 场景测试：wire-protocol 的 P3b 增量（升级方法的参数和结果、UPGRADE_FAILED 错误码；解码层和 schema）
//
// 依据：
//   - openspec/changes/p3b-vm-access/specs/wire-protocol/spec.md
//       「P3b 新增的错误码」：管理端认得 UPGRADE_FAILED、原因不在列表里（解码那一半）
//       「升级方法的参数」：chunk 太大、data 不是 base64、合规的 chunk（协议层那一半：参数校验）
//       「管理端专用的方法和保留的 cid」（MODIFIED）：方法列表多了 agent.upgrade.* 四个
//   - design.md 决策 9「协议」：方法表（参数、结果、等多久）、UPGRADE_FAILED 的七个原因
// 接口：packages/protocol/src/manager-methods.ts（parseManagerParams、parseManagerResult、parseUpgradeFailedData、
// MAX_UPGRADE_PACKAGE_BYTES、MAX_UPGRADE_CHUNK_BYTES、UPGRADE_FAIL_REASONS）、codec.ts（decodeAtAgent、decodeFromAgent）。
//
// 不在本文件的场景（或场景的另一半）：
//   - 「chunk 太大」的"已收到的字节数不变"、「合规的 chunk」的 {received:262144}：要真的 begin 过的中转端，
//     在 agent/test/scenarios/agent-upgrade/transfer.int.test.ts；
//   - 「原因不在列表里」的"这次升级记为失败"：管理端的升级流程（tasks.md 管理端升级那一组）；
//   - 「使用端调不到升级的方法」：agent/test/scenarios/agent-upgrade/transfer.int.test.ts；
//   - 「管理端不转发使用端发来的升级方法」：manager/test/scenarios/gateway-routing/p3b-upgrade.int.test.ts。
//
// 规格写明不合规的参数回 BAD_REQUEST；多余字段按"不通过"断言，和其余管理端方法（P2 的 strictObject）一致。
import { describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  MANAGER_METHODS,
  MANAGER_METHOD_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  MAX_UPGRADE_CHUNK_BYTES,
  MAX_UPGRADE_PACKAGE_BYTES,
  RESERVED_CID,
  UPGRADE_FAIL_REASONS,
  decodeAtAgent,
  decodeFromAgent,
  parseManagerParams,
  parseManagerResult,
  parseUpgradeFailedData,
} from '../../../src/index.ts';
import type { ManagerMethod, RawMessage } from '../../../src/index.ts';

function text(obj: unknown): RawMessage {
  return { data: JSON.stringify(obj), binary: false };
}

const VERSION = '0123456789abcdef';
const SHA = 'a'.repeat(64);
const VALID_BEGIN = { version: VERSION, size: 1000, sha256: SHA };

/** n 字节的内容编成 base64（内容是固定的伪随机字节，不全是 0，免得只测到一种字符）。 */
function b64OfSize(n: number): string {
  const buf = Buffer.alloc(n);
  for (let i = 0; i < n; i++) buf[i] = (i * 131 + 7) & 0xff;
  return buf.toString('base64');
}

const okParams = (method: ManagerMethod, params: unknown): boolean => parseManagerParams(method, params).ok;
const okResult = (method: ManagerMethod, result: unknown): boolean => parseManagerResult(method, result).ok;

/** 以 cid mgr 把一个请求交给中转端的解码（decodeAtAgent）。 */
function atAgent(method: string, params: unknown, id = 'm1') {
  return decodeAtAgent(text({ ch: 'rpc', id, method, params, cid: RESERVED_CID }));
}

/** 中转端解码：断言回 BAD_REQUEST（id 原样），错误里不带收到的 data。 */
function expectAgentBadRequest(method: string, params: unknown, mustNotContain?: string): void {
  const r = atAgent(method, params);
  expect(r.kind).toBe('reply');
  if (r.kind !== 'reply') return;
  expect(r.id).toBe('m1');
  expect(r.error.code).toBe('BAD_REQUEST');
  if (mustNotContain !== undefined) expect(JSON.stringify(r.error)).not.toContain(mustNotContain);
}

function upgradeFailedFrame(data?: unknown): RawMessage {
  const error: Record<string, unknown> = { code: 'UPGRADE_FAILED', message: 'upgrade failed' };
  if (data !== undefined) error.data = data;
  return text({ ch: 'rpc', id: 'm1', error });
}

/** 管理端解码一条 UPGRADE_FAILED 响应，断言通过校验、错误码是 UPGRADE_FAILED，返回 error.data。 */
function decodeUpgradeFailed(raw: RawMessage): unknown {
  const r = decodeFromAgent(raw);
  expect(r.kind).toBe('ok');
  if (r.kind !== 'ok') return undefined;
  const frame = r.frame as { ch: string; id: string; error?: { code: string; data?: unknown } };
  expect(frame.ch).toBe('rpc');
  expect(frame.id).toBe('m1');
  expect(frame.error?.code).toBe('UPGRADE_FAILED');
  return frame.error?.data;
}

const UPGRADE_METHODS = ['agent.upgrade.begin', 'agent.upgrade.chunk', 'agent.upgrade.commit', 'agent.upgrade.abort'] as const satisfies readonly ManagerMethod[];

describe('wire-protocol / 管理端专用的方法和保留的 cid：P3b 的四个升级方法', () => {
  it('MANAGER_METHODS 含 agent.upgrade.begin、chunk、commit、abort', () => {
    for (const m of UPGRADE_METHODS) expect(MANAGER_METHODS).toContain(m);
  });

  it('管理端等多久照决策 9 的表：begin 10 秒、chunk 30 秒、commit 60 秒、abort 10 秒', () => {
    expect(MANAGER_METHOD_TIMEOUT_MS['agent.upgrade.begin']).toBe(10_000);
    expect(MANAGER_METHOD_TIMEOUT_MS['agent.upgrade.chunk']).toBe(30_000);
    expect(MANAGER_METHOD_TIMEOUT_MS['agent.upgrade.commit']).toBe(60_000);
    expect(MANAGER_METHOD_TIMEOUT_MS['agent.upgrade.abort']).toBe(10_000);
  });

  it('上限常量：包 64 MiB，一块 1 MiB', () => {
    expect(MAX_UPGRADE_PACKAGE_BYTES).toBe(67108864);
    expect(MAX_UPGRADE_CHUNK_BYTES).toBe(1048576);
  });
});

describe('wire-protocol / P3b 新增的错误码', () => {
  it('ERROR_CODES 含 UPGRADE_FAILED', () => {
    expect(ERROR_CODES).toContain('UPGRADE_FAILED');
  });

  it('原因正好是规格列出的七个', () => {
    expect([...UPGRADE_FAIL_REASONS].sort()).toEqual(
      ['unsupported', 'busy', 'bad_offset', 'too_large', 'bad_package', 'not_started', 'script_failed'].sort(),
    );
  });

  it('管理端认得 UPGRADE_FAILED：data 为 {"reason":"bad_package"} 的响应通过校验，拿到错误码 UPGRADE_FAILED 和原因 bad_package', () => {
    const data = decodeUpgradeFailed(upgradeFailedFrame({ reason: 'bad_package' }));
    expect(data).toEqual({ reason: 'bad_package' });
    expect(parseUpgradeFailedData(data)).toEqual({ reason: 'bad_package' });
  });

  it.each(['unsupported', 'busy', 'bad_offset', 'too_large', 'bad_package', 'not_started', 'script_failed'])(
    '管理端认得 UPGRADE_FAILED：原因 %s 原样拿到',
    (reason) => {
      const data = decodeUpgradeFailed(upgradeFailedFrame({ reason }));
      expect(parseUpgradeFailedData(data)).toEqual({ reason });
    },
  );

  it('管理端认得 UPGRADE_FAILED：data 多带字段时，原因照常认出', () => {
    expect(parseUpgradeFailedData({ reason: 'busy', extra: 1 })).toEqual({ reason: 'busy' });
  });

  describe('原因不在列表里（解码那一半）：错误码仍是 UPGRADE_FAILED，原因按未知处理', () => {
    it.each<[string, unknown]>([
      ['reason 为 whatever', { reason: 'whatever' }],
      ['reason 大小写不同（BAD_PACKAGE）', { reason: 'BAD_PACKAGE' }],
      ['reason 是别的错误码的原因（code_rejected）', { reason: 'code_rejected' }],
      ['reason 为空串', { reason: '' }],
      ['data 缺失', undefined],
      ['data 为 null', null],
      ['data 是字符串', 'bad_package'],
      ['data 是数组', ['bad_package']],
      ['reason 是数字', { reason: 1 }],
      ['reason 是对象', { reason: { x: 'bad_package' } }],
      ['reason 缺失', {}],
      ['reason 是对象原型上的属性名（toString）', { reason: 'toString' }],
    ])('%s', (_name, data) => {
      const got = decodeUpgradeFailed(upgradeFailedFrame(data));
      expect(parseUpgradeFailedData(got)).toEqual({ reason: 'unknown' });
    });
  });
});

describe('wire-protocol / 升级方法的参数：agent.upgrade.begin', () => {
  const M = 'agent.upgrade.begin';

  it('合规的参数通过，拿到原样的参数', () => {
    expect(parseManagerParams(M, VALID_BEGIN)).toEqual({ ok: true, params: VALID_BEGIN });
  });

  it('中转端解码：cid mgr、合规的参数解出请求', () => {
    expect(atAgent(M, VALID_BEGIN)).toEqual({ kind: 'ok', frame: { ch: 'rpc', id: 'm1', method: M, params: VALID_BEGIN, cid: RESERVED_CID } });
  });

  describe('version：16 个小写十六进制字符', () => {
    it.each<[string, unknown]>([
      ['大写', '0123456789ABCDEF'],
      ['部分大写', '0123456789abcdeF'],
      ['15 位', '0123456789abcde'],
      ['17 位', '0123456789abcdef0'],
      ['../x', '../x'],
      ['16 个字符但含路径分隔符', '../../0123456789'],
      ['16 个字符但含反斜杠', '..\\..\\0123456789'],
      ['16 个字符但含非十六进制字母', '0123456789abcdeg'],
      ['前后带空白', ' 0123456789abcde'],
      ['末尾带换行', '0123456789abcdef\n'],
      ['空串', ''],
      ['数字', 1234567890123456],
      ['null', null],
    ])('%s 不通过，中转端回 BAD_REQUEST', (_name, version) => {
      expect(okParams(M, { ...VALID_BEGIN, version })).toBe(false);
      expectAgentBadRequest(M, { ...VALID_BEGIN, version });
    });

    it('全是数字、全是字母的 16 位小写十六进制都通过', () => {
      expect(okParams(M, { ...VALID_BEGIN, version: '0000000000000000' })).toBe(true);
      expect(okParams(M, { ...VALID_BEGIN, version: 'ffffffffffffffff' })).toBe(true);
    });
  });

  describe('size：1 到 67108864 的整数', () => {
    it('边界 1 和 67108864 通过', () => {
      expect(okParams(M, { ...VALID_BEGIN, size: 1 })).toBe(true);
      expect(okParams(M, { ...VALID_BEGIN, size: 67108864 })).toBe(true);
    });

    it.each<[string, unknown]>([
      ['0', 0],
      ['67108865', 67108865],
      ['1.5', 1.5],
      ['-1', -1],
      ['负的上限', -67108864],
      ['字符串 "1000"', '1000'],
      ['超过安全整数', 2 ** 60],
      ['null', null],
    ])('%s 不通过，中转端回 BAD_REQUEST', (_name, size) => {
      expect(okParams(M, { ...VALID_BEGIN, size })).toBe(false);
      expectAgentBadRequest(M, { ...VALID_BEGIN, size });
    });

    it('size 在帧里写成 1e400（JSON.parse 解出 Infinity）不通过', () => {
      // JSON.parse('1e400') 是 Infinity；手写帧原文，绕开 JSON.stringify 把它写成 null
      const raw = `{"ch":"rpc","id":"m1","method":"${M}","params":{"version":"${VERSION}","size":1e400,"sha256":"${SHA}"},"cid":"mgr"}`;
      const r = decodeAtAgent({ data: raw, binary: false });
      expect(r.kind).toBe('reply');
      if (r.kind === 'reply') expect(r.error.code).toBe('BAD_REQUEST');
    });
  });

  describe('sha256：64 个小写十六进制字符', () => {
    it.each<[string, unknown]>([
      ['63 位', 'a'.repeat(63)],
      ['65 位', 'a'.repeat(65)],
      ['大写', 'A'.repeat(64)],
      ['部分大写', `${'a'.repeat(63)}F`],
      ['非十六进制', `${'a'.repeat(63)}z`],
      ['空串', ''],
      ['数字', 1],
    ])('%s 不通过，中转端回 BAD_REQUEST', (_name, sha256) => {
      expect(okParams(M, { ...VALID_BEGIN, sha256 })).toBe(false);
      expectAgentBadRequest(M, { ...VALID_BEGIN, sha256 });
    });

    it('全是数字的 64 位通过', () => {
      expect(okParams(M, { ...VALID_BEGIN, sha256: '0'.repeat(64) })).toBe(true);
    });
  });

  it('缺字段、带多余字段、空参数、null、数组的不通过', () => {
    expect(okParams(M, { size: 1000, sha256: SHA })).toBe(false);
    expect(okParams(M, { version: VERSION, sha256: SHA })).toBe(false);
    expect(okParams(M, { version: VERSION, size: 1000 })).toBe(false);
    expect(okParams(M, { ...VALID_BEGIN, extra: 1 })).toBe(false);
    expect(okParams(M, { ...VALID_BEGIN, path: '../../etc/passwd' })).toBe(false);
    expect(okParams(M, {})).toBe(false);
    expect(okParams(M, undefined)).toBe(false);
    expect(okParams(M, null)).toBe(false);
    expect(okParams(M, [VALID_BEGIN])).toBe(false);
    expectAgentBadRequest(M, { ...VALID_BEGIN, extra: 1 });
  });
});

describe('wire-protocol / 升级方法的参数：agent.upgrade.chunk', () => {
  const M = 'agent.upgrade.chunk';

  it('合规的 chunk：offset 为 0、data 解出来 262144 字节的参数通过，拿到原样的参数', () => {
    const data = b64OfSize(262144);
    expect(Buffer.from(data, 'base64').length, '前提：data 解出来 262144 字节').toBe(262144);
    const params = { offset: 0, data };
    expect(parseManagerParams(M, params)).toEqual({ ok: true, params });
    const r = atAgent(M, params);
    expect(r).toEqual({ kind: 'ok', frame: { ch: 'rpc', id: 'm1', method: M, params, cid: RESERVED_CID } });
  });

  it('chunk 太大：data 解出来 1048577 字节，回 BAD_REQUEST，错误里不带 data', () => {
    const data = b64OfSize(1048577);
    expect(Buffer.from(data, 'base64').length, '前提：data 解出来 1048577 字节').toBe(1048577);
    expect(okParams(M, { offset: 0, data })).toBe(false);
    expectAgentBadRequest(M, { offset: 0, data }, data.slice(0, 64));
  });

  it('chunk 太大：解出来 1048578 字节（3 的倍数，没有填充）也不通过', () => {
    const data = b64OfSize(1048578);
    expect(data.endsWith('='), '前提：没有填充').toBe(false);
    expect(okParams(M, { offset: 0, data })).toBe(false);
  });

  it('解出来正好 1048576 字节（上限）通过；1048575 字节通过', () => {
    const max = b64OfSize(1048576);
    expect(Buffer.from(max, 'base64').length, '前提').toBe(1048576);
    expect(okParams(M, { offset: 0, data: max })).toBe(true);
    expect(atAgent(M, { offset: 0, data: max }).kind).toBe('ok');
    expect(okParams(M, { offset: 0, data: b64OfSize(1048575) })).toBe(true);
  });

  it('解出来 1 字节（带两个填充）、2 字节（带一个填充）、3 字节通过', () => {
    expect(okParams(M, { offset: 0, data: 'AA==' })).toBe(true);
    expect(okParams(M, { offset: 0, data: 'AAA=' })).toBe(true);
    expect(okParams(M, { offset: 0, data: 'AAAA' })).toBe(true);
    expect(okParams(M, { offset: 0, data: b64OfSize(3) })).toBe(true);
  });

  it('data 不是 base64：data 为 *** 回 BAD_REQUEST', () => {
    expect(okParams(M, { offset: 0, data: '***' })).toBe(false);
    expectAgentBadRequest(M, { offset: 0, data: '***' }, '***');
  });

  it.each<[string, unknown]>([
    ['空串（解出来 0 字节）', ''],
    ['长度不是 4 的倍数（AAAAA）', 'AAAAA'],
    ['长度不是 4 的倍数（AAA，缺填充）', 'AAA'],
    ['长度不是 4 的倍数（AA）', 'AA'],
    ['4 个字符里有非法字符（AA*A）', 'AA*A'],
    ['中间有填充（AA==AAAA）', 'AA==AAAA'],
    ['三个填充（A===）', 'A==='],
    ['只有填充（====）', '===='],
    ['合法内容后面带非法字符（AAAA*）', 'AAAA*'],
    ['数字', 1234],
    ['null', null],
    ['数组', ['AAAA']],
  ])('data 不是 base64：%s 不通过，中转端回 BAD_REQUEST', (_name, data) => {
    expect(okParams(M, { offset: 0, data })).toBe(false);
    expectAgentBadRequest(M, { offset: 0, data });
  });

  describe('offset：非负整数', () => {
    it('0 和一个大的整数通过（offset 对不对由中转端按已收到的字节数判，不在 schema）', () => {
      expect(okParams(M, { offset: 0, data: 'AAAA' })).toBe(true);
      expect(okParams(M, { offset: 1048576, data: 'AAAA' })).toBe(true);
    });

    it.each<[string, unknown]>([
      ['负数', -1],
      ['小数', 0.5],
      ['小数（1.5）', 1.5],
      ['字符串', '0'],
      ['超过安全整数', 2 ** 60],
      ['null', null],
    ])('%s 不通过，中转端回 BAD_REQUEST', (_name, offset) => {
      expect(okParams(M, { offset, data: 'AAAA' })).toBe(false);
      expectAgentBadRequest(M, { offset, data: 'AAAA' });
    });
  });

  it('缺字段、带多余字段、空参数的不通过', () => {
    expect(okParams(M, { data: 'AAAA' })).toBe(false);
    expect(okParams(M, { offset: 0 })).toBe(false);
    expect(okParams(M, { offset: 0, data: 'AAAA', extra: 1 })).toBe(false);
    expect(okParams(M, {})).toBe(false);
    expect(okParams(M, undefined)).toBe(false);
    expect(okParams(M, null)).toBe(false);
  });
});

describe('wire-protocol / 升级方法的参数：agent.upgrade.commit、agent.upgrade.abort', () => {
  it.each(['agent.upgrade.commit', 'agent.upgrade.abort'] as const)('%s：{} 和不带 params 通过，带字段的不通过', (M) => {
    expect(parseManagerParams(M, {})).toEqual({ ok: true, params: {} });
    expect(okParams(M, undefined)).toBe(true);
    expect(okParams(M, { extra: 1 })).toBe(false);
    expect(okParams(M, { version: VERSION })).toBe(false);
    expect(okParams(M, null)).toBe(false);
    expect(okParams(M, [])).toBe(false);
    expect(atAgent(M, {}).kind).toBe('ok');
    expectAgentBadRequest(M, { extra: 1 });
  });
});

describe('wire-protocol / 升级方法的结果', () => {
  it.each(['agent.upgrade.begin', 'agent.upgrade.commit', 'agent.upgrade.abort'] as const)('%s：结果是 {}，带字段的、null 的不通过', (M) => {
    expect(parseManagerResult(M, {})).toEqual({ ok: true, result: {} });
    expect(okResult(M, { extra: 1 })).toBe(false);
    expect(okResult(M, null)).toBe(false);
    expect(okResult(M, [])).toBe(false);
  });

  describe('agent.upgrade.chunk：{received}', () => {
    const M = 'agent.upgrade.chunk';
    it('合规的 chunk 的结果 {"received":262144} 通过，拿到原样的结果', () => {
      expect(parseManagerResult(M, { received: 262144 })).toEqual({ ok: true, result: { received: 262144 } });
    });

    it('received 为包的上限 67108864 通过', () => {
      expect(okResult(M, { received: MAX_UPGRADE_PACKAGE_BYTES })).toBe(true);
    });

    it.each<[string, unknown]>([
      ['负数', { received: -1 }],
      ['小数', { received: 1.5 }],
      ['字符串', { received: '262144' }],
      ['缺 received', {}],
      ['多余字段', { received: 1, extra: 1 }],
      ['null', null],
    ])('%s 不通过', (_name, result) => {
      expect(okResult(M, result)).toBe(false);
    });
  });
});

describe('wire-protocol / 升级方法的参数：帧上限内塞满非法元素也很快拒绝', () => {
  // 照项目规则（lessons「校验和脱敏」）：新 schema 要用"帧上限内塞满非法元素"测解码耗时。
  // chunk 的 data 是接近 16 MiB 帧上限的一个字符串；先断言构造出的帧接近帧上限、没有超过。
  // 期限：整帧解码（含 JSON.parse 16 MiB 文本）。本机正常在几十到几百毫秒；宿主机忙时留余量。
  const LIMIT_MS = 2000;

  function nearLimitData(fill: (n: number) => string): { raw: RawMessage; data: string } {
    const overhead = Buffer.byteLength(JSON.stringify({ ch: 'rpc', id: 'm1', method: 'agent.upgrade.chunk', params: { offset: 0, data: '' }, cid: RESERVED_CID }), 'utf8');
    const n = MAX_FRAME_BYTES - overhead - 16;
    const data = fill(n);
    const raw = text({ ch: 'rpc', id: 'm1', method: 'agent.upgrade.chunk', params: { offset: 0, data }, cid: RESERVED_CID });
    const bytes = Buffer.byteLength(raw.data as string, 'utf8');
    expect(bytes, '前提：帧没有超过上限').toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(bytes, '前提：帧接近上限').toBeGreaterThan(MAX_FRAME_BYTES * 0.9);
    return { raw, data };
  }

  function expectFastBadRequest(raw: RawMessage, data: string): void {
    const t0 = performance.now();
    const r = decodeAtAgent(raw);
    const elapsed = performance.now() - t0;
    expect(r.kind).toBe('reply');
    if (r.kind === 'reply') {
      expect(r.error.code).toBe('BAD_REQUEST');
      expect(JSON.stringify(r.error)).not.toContain(data.slice(0, 64));
    }
    expect(elapsed).toBeLessThan(LIMIT_MS);

    const t1 = performance.now();
    const p = parseManagerParams('agent.upgrade.chunk', { offset: 0, data });
    const elapsed2 = performance.now() - t1;
    expect(p.ok).toBe(false);
    expect(elapsed2).toBeLessThan(LIMIT_MS);
  }

  it('data 全是非法字符（*），2 秒内回 BAD_REQUEST', () => {
    const { raw, data } = nearLimitData((n) => '*'.repeat(n));
    expectFastBadRequest(raw, data);
  });

  it('data 是合法 base64 字符、只在最后一个位置放非法字符（逼正则回溯），2 秒内回 BAD_REQUEST', () => {
    const { raw, data } = nearLimitData((n) => `${'A'.repeat(n - 1)}*`);
    expectFastBadRequest(raw, data);
  });

  it('data 是合法 base64、只是解出来远超 1 MiB（约 12 MiB），2 秒内回 BAD_REQUEST', () => {
    const { raw, data } = nearLimitData((n) => 'A'.repeat(n - (n % 4)));
    expect(data.length % 4, '前提：长度是 4 的倍数，是合法的 base64').toBe(0);
    expectFastBadRequest(raw, data);
  });

  it('data 是满帧的填充符（=），2 秒内回 BAD_REQUEST', () => {
    const { raw, data } = nearLimitData((n) => '='.repeat(n - (n % 4)));
    expectFastBadRequest(raw, data);
  });
});
