// 场景测试：stream-channel / 操作码和载荷 / 结束帧的载荷不合格（协议层的部分）
//   以及 流的结束：END 载荷的形状（流式执行为 exitCode、signal、timedOut，下载和上传为 bytes），ERROR 载荷同 RPC 错误。
//
// END、ERROR 载荷里的 JSON 只由最终接收方解析（design.md 决策 1）：
//   parseStreamEndPayload 解析成对象，parseStreamEnd 按打开流的方法校验字段；parseStreamErrorPayload 解析 ERROR。
// "使用端把这个下载按失败交给调用方"在 client-core 的测试中覆盖。
import { describe, it, expect } from 'vitest';
import {
  parseStreamEnd,
  parseStreamEndPayload,
  parseStreamErrorPayload,
  rpcError,
  streamEndFrame,
  streamErrorFrame,
} from '../../../src/index.ts';

const enc = new TextEncoder();

function json(value: unknown): Uint8Array {
  return enc.encode(JSON.stringify(value));
}

function payloadJson(frame: unknown): unknown {
  const p = (frame as { payload: Uint8Array }).payload;
  return JSON.parse(new TextDecoder().decode(p));
}

describe('stream-channel / 结束帧的载荷：parseStreamEndPayload', () => {
  it('空载荷得到 {}', () => {
    expect(parseStreamEndPayload(new Uint8Array(0))).toEqual({ ok: true, value: {} });
  });

  it('JSON 对象原样解析', () => {
    expect(parseStreamEndPayload(json({ bytes: 3 }))).toEqual({ ok: true, value: { bytes: 3 } });
    expect(parseStreamEndPayload(json({ exitCode: 0, signal: null, timedOut: false }))).toEqual({
      ok: true,
      value: { exitCode: 0, signal: null, timedOut: false },
    });
  });

  it.each([
    ['数组', json([1])],
    ['null', json(null)],
    ['数字', json(3)],
    ['字符串', json('bytes')],
    ['布尔', json(true)],
    ['不是 JSON', enc.encode('{bytes:3}')],
    ['截断的 JSON', enc.encode('{"bytes":3')],
    ['不是合法 UTF-8', Uint8Array.from([0x7b, 0xff, 0x7d])],
  ])('载荷是%s，不通过', (_name, payload) => {
    expect(parseStreamEndPayload(payload).ok).toBe(false);
  });
});

describe('stream-channel / 结束帧的载荷不合格：parseStreamEnd 按方法校验', () => {
  describe('fs.download、fs.upload：{bytes}，bytes 是非负整数', () => {
    it.each(['fs.download', 'fs.upload'] as const)('%s：bytes 为 0、3、20971520 通过', (method) => {
      for (const bytes of [0, 3, 20971520]) {
        expect(parseStreamEnd(method, { bytes })).toEqual({ ok: true, end: { bytes } });
      }
    });

    it.each(['fs.download', 'fs.upload'] as const)('%s：bytes 为负数、小数、字符串、null 或缺失，不通过', (method) => {
      for (const value of [{ bytes: -1 }, { bytes: 1.5 }, { bytes: '3' }, { bytes: null }, {}]) {
        expect(parseStreamEnd(method, value).ok, `END ${JSON.stringify(value)}`).toBe(false);
      }
    });

    it.each(['fs.download', 'fs.upload'] as const)('%s：END 不是对象，不通过', (method) => {
      for (const value of [null, undefined, 3, 'x', [{ bytes: 3 }]]) {
        expect(parseStreamEnd(method, value).ok, `END ${JSON.stringify(value)}`).toBe(false);
      }
    });

    it('下载的 END 是流式执行的形状，不通过', () => {
      expect(parseStreamEnd('fs.download', { exitCode: 0, signal: null, timedOut: false }).ok).toBe(false);
    });

    it('从载荷字节一路校验：{"bytes":"3"} 和空载荷都不算下载成功', () => {
      for (const payload of [json({ bytes: '3' }), new Uint8Array(0)]) {
        const parsed = parseStreamEndPayload(payload);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) continue;
        expect(parseStreamEnd('fs.download', parsed.value).ok).toBe(false);
      }
    });
  });

  describe('exec.stream：{exitCode, signal, timedOut}', () => {
    it('正常退出和被信号结束都通过', () => {
      const normal = { exitCode: 0, signal: null, timedOut: false };
      const killed = { exitCode: null, signal: 'SIGTERM', timedOut: true };
      const failed = { exitCode: 2, signal: null, timedOut: false };
      for (const v of [normal, killed, failed]) {
        expect(parseStreamEnd('exec.stream', v)).toEqual({ ok: true, end: v });
      }
    });

    it('缺字段或字段类型不对，不通过', () => {
      for (const value of [
        {},
        { exitCode: 0, signal: null },
        { exitCode: 0, timedOut: false },
        { signal: null, timedOut: false },
        { exitCode: '0', signal: null, timedOut: false },
        { exitCode: 0, signal: 15, timedOut: false },
        { exitCode: 0, signal: null, timedOut: 'false' },
        { bytes: 3 },
      ]) {
        expect(parseStreamEnd('exec.stream', value).ok, `END ${JSON.stringify(value)}`).toBe(false);
      }
    });
  });
});

describe('stream-channel / 流的结束：parseStreamErrorPayload', () => {
  it('形状同 RPC 错误、错误码已知的通过', () => {
    expect(parseStreamErrorPayload(json({ code: 'CANCELLED', message: 'cancelled' }))).toEqual({
      ok: true,
      error: { code: 'CANCELLED', message: 'cancelled' },
    });
    expect(parseStreamErrorPayload(json({ code: 'FS_FAILED', message: 'x', data: { reason: 'other' } }))).toEqual({
      ok: true,
      error: { code: 'FS_FAILED', message: 'x', data: { reason: 'other' } },
    });
    expect(parseStreamErrorPayload(json({ code: 'BAD_REQUEST', message: 'credit exceeded' })).ok).toBe(true);
  });

  it.each([
    ['空载荷', new Uint8Array(0)],
    ['错误码未知', json({ code: 'NOPE', message: 'x' })],
    ['缺错误码', json({ message: 'x' })],
    ['缺 message', json({ code: 'CANCELLED' })],
    ['message 不是字符串', json({ code: 'CANCELLED', message: 3 })],
    ['不是对象', json(['CANCELLED'])],
    ['null', json(null)],
    ['不是 JSON', enc.encode('CANCELLED')],
    ['不是合法 UTF-8', Uint8Array.from([0x7b, 0xff, 0x7d])],
  ])('%s，不通过', (_name, payload) => {
    expect(parseStreamErrorPayload(payload).ok).toBe(false);
  });
});

describe('stream-channel / 流的结束：streamEndFrame、streamErrorFrame', () => {
  it('streamEndFrame 不给值时载荷为空', () => {
    const f = streamEndFrame(5);
    expect(f.op).toBe('end');
    expect(f.streamId).toBe(5);
    expect((f as { payload: Uint8Array }).payload.length).toBe(0);
  });

  it('streamEndFrame 给值时载荷是它的 JSON', () => {
    const f = streamEndFrame(5, { bytes: 3 });
    expect(f.op).toBe('end');
    expect(f.streamId).toBe(5);
    expect(payloadJson(f)).toEqual({ bytes: 3 });
  });

  it('streamEndFrame：JSON 刚好 1024 字节通过，1025 字节抛 RangeError', () => {
    // {"s":"<n 个 x>"} 是 n + 8 字节
    const ok = streamEndFrame(1, { s: 'x'.repeat(1016) });
    expect((ok as { payload: Uint8Array }).payload.length).toBe(1024);
    expect(() => streamEndFrame(1, { s: 'x'.repeat(1017) })).toThrow(RangeError);
  });

  it('streamErrorFrame 的载荷是 {code, message} 的 JSON，需要时带 data', () => {
    const f = streamErrorFrame(6, rpcError('CANCELLED', 'cancelled'));
    expect(f.op).toBe('error');
    expect(f.streamId).toBe(6);
    expect(payloadJson(f)).toEqual({ code: 'CANCELLED', message: 'cancelled' });

    const g = streamErrorFrame(6, rpcError('FS_FAILED', 'read failed', { reason: 'other' }));
    expect(payloadJson(g)).toEqual({ code: 'FS_FAILED', message: 'read failed', data: { reason: 'other' } });
  });

  it('streamErrorFrame 编出的载荷能被 parseStreamErrorPayload 解析回来', () => {
    const error = rpcError('BAD_REQUEST', 'credit exceeded');
    const f = streamErrorFrame(6, error) as { payload: Uint8Array };
    expect(parseStreamErrorPayload(f.payload)).toEqual({ ok: true, error });
  });

  it('streamErrorFrame 载荷超过 1024 字节抛 RangeError', () => {
    expect(() => streamErrorFrame(6, rpcError('INTERNAL', 'x'.repeat(1100)))).toThrow(RangeError);
  });
});
