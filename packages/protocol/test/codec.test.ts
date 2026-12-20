import { describe, expect, it } from 'vitest';
import {
  decodeAtClient,
  decodeFromClient,
  encodeFrame,
  errorFrame,
  parseParams,
  resultFrame,
  rpcError,
} from '../src/index.ts';
import type { RpcError } from '../src/index.ts';

const ev = (msg: string) => JSON.stringify({ ch: 'session', sid: 's', seq: 1, msg: { t: msg } });

describe('帧大小按 UTF-8 字节计', () => {
  it.each([
    ['ASCII', 'a'],
    ['两字节', 'é'],
    ['三字节', '中'],
    ['代理对（四字节）', '😀'],
    ['落单的高位代理', '\ud800'],
    ['落单的低位代理', '\udc00'],
    ['高位代理后跟普通字符', '\ud800a'],
  ])('%s：刚好等于上限通过，少一字节就关闭', (_name, s) => {
    const text = ev(s);
    const bytes = new TextEncoder().encode(text).byteLength;
    expect(decodeAtClient({ data: text, binary: false }, { maxBytes: bytes }).kind).toBe('ok');
    expect(decodeAtClient({ data: text, binary: false }, { maxBytes: bytes - 1 }).kind).toBe('close');
  });
});

describe('parseParams 的错误说明', () => {
  it('只写字段路径，不回显收到的值', () => {
    const r = parseParams('exec', { command: 'x', cwd: 42, timeoutMs: 'fake-token-abc' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('BAD_REQUEST');
    expect(r.error.message).toContain('cwd');
    expect(r.error.message).toContain('timeoutMs');
    expect(r.error.message).not.toContain('fake-token-abc');
    expect(r.error.message).not.toContain('42');
  });

  it('参数整个不是对象时没有路径', () => {
    const r = parseParams('session.close', 'fake-token-abc');
    expect(r).toEqual({ ok: false, error: { code: 'BAD_REQUEST', message: 'invalid params' } });
  });
});

describe('解码后的请求', () => {
  it('session.open 省略的可选参数不出现在结果里', () => {
    const r = decodeFromClient({ data: JSON.stringify({ ch: 'rpc', id: 'a', method: 'session.open' }), binary: false });
    expect(r).toEqual({ kind: 'ok', frame: { ch: 'rpc', id: 'a', method: 'session.open', params: {} } });
  });

  it('JSON 里的 __proto__ 键不进入结果', () => {
    const r = decodeFromClient({
      data: '{"ch":"rpc","id":"a","method":"session.close","params":{"sid":"s","__proto__":{"polluted":1}}}',
      binary: false,
    });
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(Object.keys(r.frame.params)).toEqual(['sid']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('响应帧的构造', () => {
  it('resultFrame 拒绝 undefined，免得编码出既无 result 也无 error 的帧', () => {
    expect(() => resultFrame('a', undefined)).toThrow(TypeError);
    expect(JSON.parse(encodeFrame(resultFrame('a', null)))).toEqual({ ch: 'rpc', id: 'a', result: null });
  });

  it('errorFrame 只复制 code、message、data', () => {
    const err = Object.assign(rpcError('INTERNAL', 'internal error'), { stack: '/home/x/a.ts:1', token: 'fake' });
    const frame = errorFrame('a', err as RpcError);
    expect(JSON.parse(encodeFrame(frame))).toEqual({ ch: 'rpc', id: 'a', error: { code: 'INTERNAL', message: 'internal error' } });
  });
});
