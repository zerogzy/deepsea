// 场景测试：wire-protocol / 错误响应使用统一的错误码 / 客户端认得新增的错误码
// 依据：openspec/changes/p1a-session-interaction/specs/wire-protocol/spec.md（P1a 新增 NO_SUCH_CONVERSATION、
// NO_SUCH_REQUEST、CONTROL_FAILED），design.md 决策 8。
import { describe, it, expect } from 'vitest';
import { decodeAtClient } from '../../../src/index.ts';

const NEW_CODES = ['NO_SUCH_CONVERSATION', 'NO_SUCH_REQUEST', 'CONTROL_FAILED'] as const;

function text(obj: unknown) {
  return { data: JSON.stringify(obj), binary: false };
}

describe('wire-protocol / 错误响应使用统一的错误码 / 客户端认得新增的错误码', () => {
  it.each(NEW_CODES)('不带 data 的 %s 错误响应通过校验，错误码原样交给调用方', (code) => {
    const frame = { ch: 'rpc', id: 'r1', error: { code, message: 'x' } };
    const r = decodeAtClient(text(frame));
    expect(r).toEqual({ kind: 'ok', frame });
    if (r.kind !== 'ok') return;
    const f = r.frame as { error?: { code: string; data?: unknown } };
    expect(f.error?.code).toBe(code);
    expect(f.error !== undefined && 'data' in f.error).toBe(false);
  });

  it.each(NEW_CODES)('带 data 的 %s 错误响应通过校验，错误码和 data 原样交给调用方', (code) => {
    const data = { detail: 'something', n: 3 };
    const frame = { ch: 'rpc', id: 'r2', error: { code, message: 'y', data } };
    const r = decodeAtClient(text(frame));
    expect(r).toEqual({ kind: 'ok', frame });
    if (r.kind !== 'ok') return;
    const f = r.frame as { error?: { code: string; data?: unknown } };
    expect(f.error?.code).toBe(code);
    expect(f.error?.data).toEqual(data);
  });

  it('反例：不认识的错误码仍被当成格式不对的响应丢弃', () => {
    for (const code of ['NO_SUCH_THING', 'no_such_request', 'CONTROL_FAILED ']) {
      const r = decodeAtClient(text({ ch: 'rpc', id: 'r3', error: { code, message: 'z' } }));
      expect(r.kind, `错误码 ${JSON.stringify(code)}`).toBe('drop');
    }
  });
});
