// 场景测试：wire-protocol 的 P1b 增量
//   - 帧是带通道字段的 JSON 文本 / 合法的流帧
//   - 错误响应使用统一的错误码 / 客户端认得新增的错误码（FS_FAILED、CANCELLED；P1a 的三个见 p1a-error-codes.test.ts）
//   - 错误响应使用统一的错误码 / FS_FAILED 带原因
//   - 连接层通知的种类 / 中转端认得 client_flow、使用端认得 subscription_lost、方向不对的通知
//
// 本层只断言解码结果；"连接保持""中转端收不到"这类连接层面的行为在管理端网关和使用端的测试中覆盖。
// 流帧的字节在这里手工拼出来，不借助 encodeStreamFrame，这样测的是线上格式本身。
import { describe, it, expect } from 'vitest';
import {
  FS_FAIL_REASONS,
  decodeAtAgent,
  decodeAtClient,
  decodeFromAgent,
  decodeFromClient,
  parseFsFailedData,
} from '../../../src/index.ts';
import type { DecodeResult, RawMessage } from '../../../src/index.ts';

type Decoder = (raw: RawMessage) => DecodeResult<unknown, unknown>;

function text(obj: unknown): RawMessage {
  return { data: JSON.stringify(obj), binary: false };
}

function binary(bytes: Uint8Array): RawMessage {
  return { data: bytes, binary: true };
}

const enc = new TextEncoder();

const OPCODE = { data: 1, data_stderr: 2, credit: 3, end: 4, error: 5, cancel: 6 } as const;

/** 按规格拼一条流帧：版本 1、操作码、4 字节大端流 ID、（可选）cid 长度和 cid、载荷。 */
function rawStreamFrame(opcode: number, streamId: number, payload: Uint8Array, cid?: string): Uint8Array {
  const cidBytes = cid === undefined ? new Uint8Array(0) : enc.encode(cid);
  const head = cid === undefined ? 6 : 7 + cidBytes.length;
  const out = new Uint8Array(head + payload.length);
  out[0] = 1;
  out[1] = opcode;
  new DataView(out.buffer).setUint32(2, streamId, false);
  if (cid !== undefined) {
    out[6] = cidBytes.length;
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

/** 把帧里的 Uint8Array 字段换成普通数组再比较，不依赖解码结果是不是输入的视图。 */
function norm(frame: unknown): unknown {
  const o = { ...(frame as Record<string, unknown>) };
  for (const k of ['data', 'payload']) {
    if (o[k] instanceof Uint8Array) o[k] = Array.from(o[k] as Uint8Array);
  }
  return o;
}

interface Case {
  name: string;
  opcode: number;
  payload: Uint8Array;
  expected: Record<string, unknown>; // 不含 streamId 和 cid
}

const data10 = Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 255]);
const endJson = enc.encode('{"bytes":3}');
const errJson = enc.encode('{"code":"CANCELLED","message":"cancelled"}');

// 使用端发出的（经管理端转给中转端）：上传的数据、下载和流式执行的额度、上传结束、取消
const FROM_CLIENT_CASES: Case[] = [
  { name: 'DATA', opcode: OPCODE.data, payload: data10, expected: { op: 'data', data: Array.from(data10) } },
  { name: 'CREDIT', opcode: OPCODE.credit, payload: u32(131072), expected: { op: 'credit', credit: 131072 } },
  { name: 'END（空载荷）', opcode: OPCODE.end, payload: new Uint8Array(0), expected: { op: 'end', payload: [] } },
  { name: 'CANCEL', opcode: OPCODE.cancel, payload: new Uint8Array(0), expected: { op: 'cancel' } },
];

// 中转端发出的（经管理端转给使用端）：数据、标准错误、上传的额度、结束、出错结束
const FROM_AGENT_CASES: Case[] = [
  { name: 'DATA', opcode: OPCODE.data, payload: data10, expected: { op: 'data', data: Array.from(data10) } },
  { name: 'DATA_STDERR', opcode: OPCODE.data_stderr, payload: data10, expected: { op: 'data_stderr', data: Array.from(data10) } },
  { name: 'CREDIT', opcode: OPCODE.credit, payload: u32(1), expected: { op: 'credit', credit: 1 } },
  { name: 'END（JSON 载荷）', opcode: OPCODE.end, payload: endJson, expected: { op: 'end', payload: Array.from(endJson) } },
  { name: 'ERROR', opcode: OPCODE.error, payload: errJson, expected: { op: 'error', payload: Array.from(errJson) } },
];

describe('wire-protocol / 帧是带通道字段的 JSON 文本 / 合法的流帧', () => {
  describe('使用端⇄管理端：不带 cid', () => {
    it.each(FROM_CLIENT_CASES)('decodeFromClient：$name 帧返回 stream，字段和编码前一致', (c) => {
      const r = decodeFromClient(binary(rawStreamFrame(c.opcode, 7, c.payload)));
      expect(r.kind).toBe('stream');
      if (r.kind !== 'stream') return;
      expect(norm(r.frame)).toEqual({ ...c.expected, streamId: 7 });
    });

    it.each(FROM_AGENT_CASES)('decodeAtClient：$name 帧返回 stream，字段和编码前一致', (c) => {
      const r = decodeAtClient(binary(rawStreamFrame(c.opcode, 0xffffffff, c.payload)));
      expect(r.kind).toBe('stream');
      if (r.kind !== 'stream') return;
      expect(norm(r.frame)).toEqual({ ...c.expected, streamId: 0xffffffff });
    });
  });

  describe('管理端⇄中转端：带 cid', () => {
    it.each(FROM_CLIENT_CASES)('decodeAtAgent：$name 帧返回 stream，字段和 cid 和编码前一致', (c) => {
      const r = decodeAtAgent(binary(rawStreamFrame(c.opcode, 7, c.payload, 'conn-1')));
      expect(r.kind).toBe('stream');
      if (r.kind !== 'stream') return;
      expect(norm(r.frame)).toEqual({ ...c.expected, streamId: 7, cid: 'conn-1' });
    });

    it.each(FROM_AGENT_CASES)('decodeFromAgent：$name 帧返回 stream，字段和 cid 和编码前一致', (c) => {
      const r = decodeFromAgent(binary(rawStreamFrame(c.opcode, 1, c.payload, 'c1')));
      expect(r.kind).toBe('stream');
      if (r.kind !== 'stream') return;
      expect(norm(r.frame)).toEqual({ ...c.expected, streamId: 1, cid: 'c1' });
    });
  });

  describe('带 cid 和不带 cid 的格式不能混用', () => {
    // 只挑格式上必然能分辨的帧：DATA、END、ERROR 的载荷长度可变，带 cid 的字节按不带 cid 读时仍是合法载荷，
    // 规格只能靠链路区分，测不出来。CANCEL（载荷必须为空）和 CREDIT（载荷必须 4 字节）能分辨。
    const NO_CID_DECODERS: Array<[string, Decoder]> = [
      ['decodeFromClient', decodeFromClient],
      ['decodeAtClient', decodeAtClient],
    ];
    const CID_DECODERS: Array<[string, Decoder]> = [
      ['decodeFromAgent', decodeFromAgent],
      ['decodeAtAgent', decodeAtAgent],
    ];

    it.each(NO_CID_DECODERS)('%s 丢弃带 cid 的 CANCEL 和 CREDIT', (_name, decode) => {
      expect(decode(binary(rawStreamFrame(OPCODE.cancel, 7, new Uint8Array(0), 'conn-1'))).kind).toBe('drop');
      expect(decode(binary(rawStreamFrame(OPCODE.credit, 7, u32(1), 'conn-1'))).kind).toBe('drop');
    });

    it.each(CID_DECODERS)('%s 丢弃不带 cid 的 CANCEL 和 CREDIT', (_name, decode) => {
      // CANCEL 不带 cid：帧只有 6 字节，缺 cid 长度
      expect(decode(binary(rawStreamFrame(OPCODE.cancel, 7, new Uint8Array(0)))).kind).toBe('drop');
      // CREDIT 不带 cid：载荷首字节 0 被读成 cid 长度 0
      expect(decode(binary(rawStreamFrame(OPCODE.credit, 7, u32(1)))).kind).toBe('drop');
    });
  });
});

describe('wire-protocol / 错误响应使用统一的错误码 / 客户端认得新增的错误码（P1b）', () => {
  it.each(['FS_FAILED', 'CANCELLED'] as const)('不带 data 的 %s 错误响应通过校验，错误码原样交给调用方', (code) => {
    const frame = { ch: 'rpc', id: 'r1', error: { code, message: 'x' } };
    expect(decodeAtClient(text(frame))).toEqual({ kind: 'ok', frame });
  });

  it.each(['FS_FAILED', 'CANCELLED'] as const)('带 data 的 %s 错误响应通过校验，错误码和 data 原样交给调用方', (code) => {
    const frame = { ch: 'rpc', id: 'r2', error: { code, message: 'y', data: { reason: 'other' } } };
    expect(decodeAtClient(text(frame))).toEqual({ kind: 'ok', frame });
  });

  it('反例：大小写不对、带空白的近似错误码仍被丢弃', () => {
    for (const code of ['fs_failed', 'CANCELED', 'FS_FAILED ']) {
      const r = decodeAtClient(text({ ch: 'rpc', id: 'r3', error: { code, message: 'z' } }));
      expect(r.kind, `错误码 ${JSON.stringify(code)}`).toBe('drop');
    }
  });
});

describe('wire-protocol / 错误响应使用统一的错误码 / FS_FAILED 带原因', () => {
  it('decodeAtClient 交出的错误带错误码 FS_FAILED 和原因 exists', () => {
    const frame = { ch: 'rpc', id: 'r1', error: { code: 'FS_FAILED', message: 'exists', data: { reason: 'exists' } } };
    const r = decodeAtClient(text(frame));
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    const f = r.frame as { error?: { code: string; data?: unknown } };
    expect(f.error?.code).toBe('FS_FAILED');
    expect(f.error?.data).toEqual({ reason: 'exists' });
    expect(parseFsFailedData(f.error?.data)).toEqual({ ok: true, data: { reason: 'exists' } });
  });

  it.each(FS_FAIL_REASONS)('parseFsFailedData 接受原因 %s', (reason) => {
    expect(parseFsFailedData({ reason })).toEqual({ ok: true, data: { reason } });
  });

  it('parseFsFailedData 拒绝未知原因、缺原因和类型不对的 data', () => {
    for (const data of [
      { reason: 'no_such_reason' },
      { reason: 'EXISTS' },
      { reason: 3 },
      { reason: null },
      {},
      null,
      undefined,
      'exists',
      ['exists'],
    ]) {
      expect(parseFsFailedData(data).ok, `data ${JSON.stringify(data)}`).toBe(false);
    }
  });
});

describe('wire-protocol / 连接层通知的种类', () => {
  describe('中转端认得 client_flow', () => {
    it.each([true, false])('decodeAtAgent 接受 paused 为 %s 的 client_flow', (paused) => {
      const frame = { ch: 'ctl', type: 'client_flow', cid: 'c1', paused };
      expect(decodeAtAgent(text(frame))).toEqual({ kind: 'ok', frame });
    });
  });

  describe('使用端认得 subscription_lost', () => {
    it('decodeAtClient 接受不带 cid 的 subscription_lost', () => {
      const frame = { ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 120 };
      expect(decodeAtClient(text(frame))).toEqual({ kind: 'ok', frame });
    });

    it('decodeFromAgent 接受中转端发来的带 cid 的 subscription_lost', () => {
      const frame = { ch: 'ctl', type: 'subscription_lost', cid: 'c1', sid: 's1', oldestSeq: 120 };
      expect(decodeFromAgent(text(frame))).toEqual({ kind: 'ok', frame });
    });
  });

  describe('方向不对的通知', () => {
    const clientFlow = { ch: 'ctl', type: 'client_flow', cid: 'c1', paused: true };
    const lostNoCid = { ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 120 };
    const lostWithCid = { ...lostNoCid, cid: 'c1' };

    it('管理端从使用端连接收到 client_flow，丢弃', () => {
      expect(decodeFromClient(text(clientFlow)).kind).toBe('drop');
    });

    it('管理端从使用端连接收到 subscription_lost（带不带 cid），丢弃', () => {
      expect(decodeFromClient(text(lostNoCid)).kind).toBe('drop');
      expect(decodeFromClient(text(lostWithCid)).kind).toBe('drop');
    });

    it('管理端从中转端收到 client_flow，丢弃', () => {
      expect(decodeFromAgent(text(clientFlow)).kind).toBe('drop');
    });

    it('管理端从中转端收到不带 cid 的 subscription_lost，丢弃', () => {
      expect(decodeFromAgent(text(lostNoCid)).kind).toBe('drop');
    });

    it('中转端收到 subscription_lost（带不带 cid），丢弃', () => {
      expect(decodeAtAgent(text(lostNoCid)).kind).toBe('drop');
      expect(decodeAtAgent(text(lostWithCid)).kind).toBe('drop');
    });

    it('使用端收到 client_flow，丢弃', () => {
      expect(decodeAtClient(text(clientFlow)).kind).toBe('drop');
    });
  });

  describe('字段类型不对的通知被丢弃', () => {
    it('client_flow 的 paused 不是布尔、缺 paused，丢弃', () => {
      for (const paused of ['true', 1, 0, null, undefined]) {
        const frame = paused === undefined
          ? { ch: 'ctl', type: 'client_flow', cid: 'c1' }
          : { ch: 'ctl', type: 'client_flow', cid: 'c1', paused };
        expect(decodeAtAgent(text(frame)).kind, `paused ${JSON.stringify(paused)}`).toBe('drop');
      }
    });

    it('client_flow 的 cid 不合规或缺失，丢弃', () => {
      for (const cid of ['', 'c 1', '-c1', '.c1', 'c/1', 'a'.repeat(129), 1, null, undefined]) {
        const frame = cid === undefined
          ? { ch: 'ctl', type: 'client_flow', paused: true }
          : { ch: 'ctl', type: 'client_flow', cid, paused: true };
        expect(decodeAtAgent(text(frame)).kind, `cid ${JSON.stringify(cid)}`).toBe('drop');
      }
    });

    it('subscription_lost 的 oldestSeq 不是正整数或缺失，丢弃（使用端和管理端两侧）', () => {
      for (const oldestSeq of [0, -1, 1.5, '120', null, undefined]) {
        const base = oldestSeq === undefined
          ? { ch: 'ctl', type: 'subscription_lost', sid: 's1' }
          : { ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq };
        expect(decodeAtClient(text(base)).kind, `使用端 oldestSeq ${JSON.stringify(oldestSeq)}`).toBe('drop');
        expect(decodeFromAgent(text({ ...base, cid: 'c1' })).kind, `管理端 oldestSeq ${JSON.stringify(oldestSeq)}`).toBe('drop');
      }
    });

    it('subscription_lost 缺 sid 或 sid 不是字符串，丢弃', () => {
      for (const sid of [3, null, undefined]) {
        const base = sid === undefined
          ? { ch: 'ctl', type: 'subscription_lost', oldestSeq: 120 }
          : { ch: 'ctl', type: 'subscription_lost', sid, oldestSeq: 120 };
        expect(decodeAtClient(text(base)).kind, `使用端 sid ${JSON.stringify(sid)}`).toBe('drop');
        expect(decodeFromAgent(text({ ...base, cid: 'c1' })).kind, `管理端 sid ${JSON.stringify(sid)}`).toBe('drop');
      }
    });

    it('subscription_lost 的 sid 不符合 ID 规则，丢弃（使用端和管理端两侧）', () => {
      for (const sid of ['', 's 1', '-s1', '.s1', 's/1', 'a'.repeat(129)]) {
        const base = { ch: 'ctl', type: 'subscription_lost', sid, oldestSeq: 120 };
        expect(decodeAtClient(text(base)).kind, `使用端 sid ${JSON.stringify(sid)}`).toBe('drop');
        expect(decodeFromAgent(text({ ...base, cid: 'c1' })).kind, `管理端 sid ${JSON.stringify(sid)}`).toBe('drop');
      }
    });

    it('中转端发来的 subscription_lost 的 cid 不合规，丢弃', () => {
      for (const cid of ['', 'c 1', '-c1', 'a'.repeat(129), 1, null]) {
        const frame = { ch: 'ctl', type: 'subscription_lost', cid, sid: 's1', oldestSeq: 120 };
        expect(decodeFromAgent(text(frame)).kind, `cid ${JSON.stringify(cid)}`).toBe('drop');
      }
    });

    it('不认识的 ctl 种类，各端都丢弃', () => {
      const frame = { ch: 'ctl', type: 'client_flow_v2', cid: 'c1', paused: true };
      expect(decodeAtAgent(text(frame)).kind).toBe('drop');
      expect(decodeAtClient(text(frame)).kind).toBe('drop');
      expect(decodeFromAgent(text(frame)).kind).toBe('drop');
      expect(decodeFromClient(text(frame)).kind).toBe('drop');
    });
  });
});
