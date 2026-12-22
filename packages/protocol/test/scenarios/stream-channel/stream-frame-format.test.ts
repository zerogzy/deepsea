// 场景测试：stream-channel / 流帧是二进制消息、操作码和载荷
//   - 操作码和载荷 / 格式不对的流帧（编解码部分：decodeStreamFrame 判为不合格，encodeStreamFrame 拒绝编码）
//   - 每种操作码"刚好在上限"的载荷能解码通过、编解码往返一致
//
// "连接保持、同一连接上的其他流照常收发"要在管理端和使用端的连接上测，不在本层。
// 帧的字节在这里手工拼出来，这样往返测试也同时核对了线上格式。
import { describe, it, expect } from 'vitest';
import { decodeStreamFrame, encodeStreamFrame } from '../../../src/index.ts';
import type { StreamFrame } from '../../../src/index.ts';

const enc = new TextEncoder();

const OPCODE = { data: 1, data_stderr: 2, credit: 3, end: 4, error: 5, cancel: 6 } as const;

interface RawOptions {
  version?: number;
  opcode: number;
  streamId?: number;
  /** 给出时拼成带 cid 的格式。 */
  cid?: string | Uint8Array;
  /** 覆盖 cid 长度字节（默认取 cid 的实际长度）。 */
  cidLength?: number;
  payload?: Uint8Array;
}

/** 按规格拼一条流帧：版本、操作码、4 字节大端流 ID、（可选）cid 长度和 cid、载荷。 */
function raw(o: RawOptions): Uint8Array {
  const payload = o.payload ?? new Uint8Array(0);
  const cidBytes = o.cid === undefined ? undefined : typeof o.cid === 'string' ? enc.encode(o.cid) : o.cid;
  const head = cidBytes === undefined ? 6 : 7 + cidBytes.length;
  const out = new Uint8Array(head + payload.length);
  out[0] = o.version ?? 1;
  out[1] = o.opcode;
  new DataView(out.buffer).setUint32(2, o.streamId ?? 7, false);
  if (cidBytes !== undefined) {
    out[6] = o.cidLength ?? cidBytes.length;
    out.set(cidBytes, 7);
  }
  out.set(payload, head);
  return out;
}

function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

function bytes(n: number, fill = 0x61): Uint8Array {
  return new Uint8Array(n).fill(fill);
}

/** 把帧里的 Uint8Array 字段换成普通数组再比较。 */
function norm(frame: unknown): unknown {
  const o = { ...(frame as Record<string, unknown>) };
  for (const k of ['data', 'payload']) {
    if (o[k] instanceof Uint8Array) o[k] = Array.from(o[k] as Uint8Array);
  }
  return o;
}

const BOTH = [
  ['不带 cid', false],
  ['带 cid', true],
] as const;

/** 按 withCid 拼帧：带 cid 时用合法的 cid "conn-1"。 */
function rawFor(withCid: boolean, o: Omit<RawOptions, 'cid' | 'cidLength'>): Uint8Array {
  return raw(withCid ? { ...o, cid: 'conn-1' } : o);
}

function expectRejected(b: Uint8Array, withCid: boolean): void {
  const r = decodeStreamFrame(b, { withCid } as { withCid: false });
  expect(r.ok).toBe(false);
  if (!r.ok) expect(typeof r.reason).toBe('string');
}

describe('stream-channel / 操作码和载荷 / 格式不对的流帧', () => {
  describe.each(BOTH)('%s', (_label, withCid) => {
    it.each([0, 2, 255])('版本是 %i，丢弃', (version) => {
      expectRejected(rawFor(withCid, { version, opcode: OPCODE.data, payload: bytes(10) }), withCid);
    });

    it.each([0, 7, 255])('操作码是 %i，丢弃', (opcode) => {
      expectRejected(rawFor(withCid, { opcode, payload: bytes(10) }), withCid);
      expectRejected(rawFor(withCid, { opcode }), withCid);
    });

    it('流 ID 为 0，丢弃', () => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.data, streamId: 0, payload: bytes(10) }), withCid);
      expectRejected(rawFor(withCid, { opcode: OPCODE.cancel, streamId: 0 }), withCid);
    });

    it.each([0, 1, 5])('帧只有 %i 字节，比固定帧头还短，丢弃', (n) => {
      // 取一条合法 CANCEL 帧的前 n 字节
      expectRejected(rawFor(withCid, { opcode: OPCODE.cancel }).subarray(0, n), withCid);
    });

    it.each([
      ['DATA', OPCODE.data],
      ['DATA_STDERR', OPCODE.data_stderr],
    ])('%s 载荷为 0 字节，丢弃', (_name, opcode) => {
      expectRejected(rawFor(withCid, { opcode, payload: new Uint8Array(0) }), withCid);
    });

    it.each([
      ['DATA', OPCODE.data],
      ['DATA_STDERR', OPCODE.data_stderr],
    ])('%s 载荷为 65537 字节，丢弃', (_name, opcode) => {
      expectRejected(rawFor(withCid, { opcode, payload: bytes(65537) }), withCid);
    });

    it.each([0, 3, 5, 8])('CREDIT 载荷是 %i 字节（不是 4 字节），丢弃', (n) => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.credit, payload: bytes(n, 1) }), withCid);
    });

    it('CREDIT 的值为 0，丢弃', () => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.credit, payload: u32(0) }), withCid);
    });

    it('CREDIT 的值为 524289（超过窗口），丢弃', () => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.credit, payload: u32(524289) }), withCid);
      expectRejected(rawFor(withCid, { opcode: OPCODE.credit, payload: u32(0xffffffff) }), withCid);
    });

    it('END 载荷 1025 字节，丢弃', () => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.end, payload: bytes(1025) }), withCid);
    });

    it('ERROR 载荷 0 字节，丢弃', () => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.error, payload: new Uint8Array(0) }), withCid);
    });

    it('ERROR 载荷 1025 字节，丢弃', () => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.error, payload: bytes(1025) }), withCid);
    });

    it('CANCEL 带载荷，丢弃', () => {
      expectRejected(rawFor(withCid, { opcode: OPCODE.cancel, payload: bytes(1) }), withCid);
    });
  });

  describe('带 cid 的格式：cid 缺失或不合规', () => {
    it('只有 6 字节帧头、没有 cid 长度字节，丢弃', () => {
      expectRejected(raw({ opcode: OPCODE.cancel }), true);
    });

    it('cid 长度字节为 0，丢弃', () => {
      expectRejected(raw({ opcode: OPCODE.cancel, cid: '' }), true);
      expectRejected(raw({ opcode: OPCODE.data, cid: '', payload: enc.encode('conn-1xyz') }), true);
    });

    it('cid 长度超出剩余字节，丢弃', () => {
      expectRejected(raw({ opcode: OPCODE.cancel, cid: 'conn-1', cidLength: 7 }), true);
      expectRejected(raw({ opcode: OPCODE.data, cid: 'c1', cidLength: 100, payload: bytes(10) }), true);
    });

    it.each(['c 1', 'c/1', 'c:1', 'c1\n', 'cé1', 'c+1'])('cid 含不允许的字符（%j），丢弃', (cid) => {
      expectRejected(raw({ opcode: OPCODE.data, cid, payload: bytes(10) }), true);
    });

    it('cid 含非 ASCII 字节，丢弃', () => {
      expectRejected(raw({ opcode: OPCODE.data, cid: Uint8Array.from([0x63, 0xff, 0x31]), payload: bytes(10) }), true);
      expectRejected(raw({ opcode: OPCODE.data, cid: Uint8Array.from([0x63, 0x00, 0x31]), payload: bytes(10) }), true);
    });

    it('cid 长度 129，丢弃', () => {
      expectRejected(raw({ opcode: OPCODE.data, cid: 'a'.repeat(129), payload: bytes(10) }), true);
      expectRejected(raw({ opcode: OPCODE.cancel, cid: 'a'.repeat(129) }), true);
    });

    it.each(['-c1', '.c1', '_c1'])('cid 首字符不是字母数字（%j），丢弃', (cid) => {
      expectRejected(raw({ opcode: OPCODE.data, cid, payload: bytes(10) }), true);
    });
  });

  describe('不带 cid 的格式不会把载荷误当成 cid', () => {
    it('DATA 载荷恰好像"长度 + cid"，整段都按数据交出，帧上没有 cid', () => {
      const payload = Uint8Array.from([6, ...enc.encode('conn-1'), 0x41]);
      const r = decodeStreamFrame(raw({ opcode: OPCODE.data, payload }), { withCid: false });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(norm(r.frame)).toEqual({ op: 'data', streamId: 7, data: Array.from(payload) });
      expect('cid' in r.frame).toBe(false);
    });

    it('END 载荷恰好像"长度 + cid"，整段都按载荷交出', () => {
      const payload = Uint8Array.from([2, ...enc.encode('c1')]);
      const r = decodeStreamFrame(raw({ opcode: OPCODE.end, payload }), { withCid: false });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(norm(r.frame)).toEqual({ op: 'end', streamId: 7, payload: Array.from(payload) });
      expect('cid' in r.frame).toBe(false);
    });
  });

  describe('encodeStreamFrame 对不合格的帧抛 RangeError', () => {
    const BAD_FRAMES: Array<[string, StreamFrame]> = [
      ['流 ID 为 0', { op: 'cancel', streamId: 0 }],
      ['流 ID 为负数', { op: 'cancel', streamId: -1 }],
      ['流 ID 超过 2³²−1', { op: 'cancel', streamId: 0x100000000 }],
      ['流 ID 不是整数', { op: 'cancel', streamId: 1.5 }],
      ['DATA 载荷 0 字节', { op: 'data', streamId: 1, data: new Uint8Array(0) }],
      ['DATA 载荷 65537 字节', { op: 'data', streamId: 1, data: bytes(65537) }],
      ['DATA_STDERR 载荷 0 字节', { op: 'data_stderr', streamId: 1, data: new Uint8Array(0) }],
      ['DATA_STDERR 载荷 65537 字节', { op: 'data_stderr', streamId: 1, data: bytes(65537) }],
      ['CREDIT 为 0', { op: 'credit', streamId: 1, credit: 0 }],
      ['CREDIT 为 524289', { op: 'credit', streamId: 1, credit: 524289 }],
      ['CREDIT 不是整数', { op: 'credit', streamId: 1, credit: 1.5 }],
      ['END 载荷 1025 字节', { op: 'end', streamId: 1, payload: bytes(1025) }],
      ['ERROR 载荷 0 字节', { op: 'error', streamId: 1, payload: new Uint8Array(0) }],
      ['ERROR 载荷 1025 字节', { op: 'error', streamId: 1, payload: bytes(1025) }],
    ];

    it.each(BAD_FRAMES)('%s（不带 cid）', (_name, frame) => {
      expect(() => encodeStreamFrame(frame)).toThrow(RangeError);
    });

    it.each(BAD_FRAMES)('%s（带 cid）', (_name, frame) => {
      expect(() => encodeStreamFrame(frame, 'conn-1')).toThrow(RangeError);
    });

    it.each(['', 'c 1', '-c1', 'cé1', 'a'.repeat(129)])('cid 不合规（%j）', (cid) => {
      expect(() => encodeStreamFrame({ op: 'cancel', streamId: 1 }, cid)).toThrow(RangeError);
    });
  });
});

describe('stream-channel / 操作码和载荷 / 合法的流帧：刚好在上限的载荷', () => {
  const LEGAL: Array<[string, StreamFrame, RawOptions]> = [
    ['DATA 载荷 1 字节', { op: 'data', streamId: 1, data: bytes(1) }, { opcode: OPCODE.data, streamId: 1, payload: bytes(1) }],
    ['DATA 载荷 65536 字节', { op: 'data', streamId: 2, data: bytes(65536, 0xfe) }, { opcode: OPCODE.data, streamId: 2, payload: bytes(65536, 0xfe) }],
    ['DATA_STDERR 载荷 1 字节', { op: 'data_stderr', streamId: 3, data: bytes(1) }, { opcode: OPCODE.data_stderr, streamId: 3, payload: bytes(1) }],
    ['DATA_STDERR 载荷 65536 字节', { op: 'data_stderr', streamId: 3, data: bytes(65536) }, { opcode: OPCODE.data_stderr, streamId: 3, payload: bytes(65536) }],
    ['CREDIT 为 1', { op: 'credit', streamId: 4, credit: 1 }, { opcode: OPCODE.credit, streamId: 4, payload: u32(1) }],
    ['CREDIT 为 524288', { op: 'credit', streamId: 4, credit: 524288 }, { opcode: OPCODE.credit, streamId: 4, payload: u32(524288) }],
    ['END 载荷为空', { op: 'end', streamId: 5, payload: new Uint8Array(0) }, { opcode: OPCODE.end, streamId: 5 }],
    ['END 载荷 1024 字节', { op: 'end', streamId: 5, payload: bytes(1024) }, { opcode: OPCODE.end, streamId: 5, payload: bytes(1024) }],
    ['ERROR 载荷 1 字节', { op: 'error', streamId: 6, payload: bytes(1) }, { opcode: OPCODE.error, streamId: 6, payload: bytes(1) }],
    ['ERROR 载荷 1024 字节', { op: 'error', streamId: 6, payload: bytes(1024) }, { opcode: OPCODE.error, streamId: 6, payload: bytes(1024) }],
    ['CANCEL', { op: 'cancel', streamId: 7 }, { opcode: OPCODE.cancel, streamId: 7 }],
    ['流 ID 为 2³²−1', { op: 'cancel', streamId: 0xffffffff }, { opcode: OPCODE.cancel, streamId: 0xffffffff }],
  ];

  describe('不带 cid', () => {
    it.each(LEGAL)('%s：手拼的字节能解码，字段一致', (_name, frame, rawOpts) => {
      const r = decodeStreamFrame(raw(rawOpts), { withCid: false });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(norm(r.frame)).toEqual(norm(frame));
    });

    it.each(LEGAL)('%s：编码结果和手拼的字节一致，解码回来和编码前一致', (_name, frame, rawOpts) => {
      const encoded = encodeStreamFrame(frame);
      expect(Array.from(encoded)).toEqual(Array.from(raw(rawOpts)));
      const r = decodeStreamFrame(encoded, { withCid: false });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(norm(r.frame)).toEqual(norm(frame));
    });
  });

  describe.each([
    ['cid 1 个字符', 'c'],
    ['cid 128 个字符', 'a' + '._-9'.repeat(32).slice(0, 127)],
  ])('带 cid（%s）', (_label, cid) => {
    it('cid 长度符合预期', () => {
      expect(cid.length === 1 || cid.length === 128).toBe(true);
    });

    it.each(LEGAL)('%s：手拼的字节能解码，字段和 cid 一致', (_name, frame, rawOpts) => {
      const r = decodeStreamFrame(raw({ ...rawOpts, cid }), { withCid: true });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(norm(r.frame)).toEqual({ ...(norm(frame) as object), cid });
    });

    it.each(LEGAL)('%s：编码结果和手拼的字节一致，解码回来和编码前一致', (_name, frame, rawOpts) => {
      const encoded = encodeStreamFrame(frame, cid);
      expect(Array.from(encoded)).toEqual(Array.from(raw({ ...rawOpts, cid })));
      const r = decodeStreamFrame(encoded, { withCid: true });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(norm(r.frame)).toEqual({ ...(norm(frame) as object), cid });
    });
  });

  describe('decodeStreamFrame 只校验长度，不解析 END、ERROR 载荷里的 JSON', () => {
    it.each(BOTH)('%s：END、ERROR 载荷不是 JSON 也能解码通过（由最终接收方解析）', (_label, withCid) => {
      const junk = Uint8Array.from([0xff, 0x7b, 0x00]);
      for (const opcode of [OPCODE.end, OPCODE.error]) {
        const r = decodeStreamFrame(rawFor(withCid, { opcode, payload: junk }), { withCid } as { withCid: false });
        expect(r.ok, `操作码 ${opcode}`).toBe(true);
        if (!r.ok) continue;
        expect(Array.from((r.frame as { payload: Uint8Array }).payload)).toEqual(Array.from(junk));
      }
    });
  });

  it('解码的输入是更大缓冲区的一段视图时，只读这一段', () => {
    const frame = raw({ opcode: OPCODE.data, streamId: 9, payload: bytes(10, 0x42) });
    const big = new Uint8Array(frame.length + 20).fill(0x99);
    big.set(frame, 10);
    const r = decodeStreamFrame(big.subarray(10, 10 + frame.length), { withCid: false });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(norm(r.frame)).toEqual({ op: 'data', streamId: 9, data: Array.from(bytes(10, 0x42)) });
  });
});
