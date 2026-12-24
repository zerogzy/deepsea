// 场景测试：wire-protocol / 错误响应使用统一的错误码
// 依据：specs/wire-protocol/spec.md；错误对象的构造见 src/errors.ts，响应帧的构造见 src/codec.ts。
import { describe, it, expect } from 'vitest';
import {
  ERROR_CODES,
  INTERNAL_ERROR_MESSAGE,
  decodeAtClient,
  decodeFromClient,
  encodeFrame,
  errorFrame,
  internalError,
  isErrorCode,
  rpcError,
} from '../../../src/index.ts';

describe('wire-protocol / 错误响应使用统一的错误码', () => {
  describe('错误响应的格式', () => {
    it('错误码正好是规格列出的十五个（P0 的八个、P1a 新增的三个、P1b 新增的两个、P2、P3b 各新增一个）', () => {
      expect([...ERROR_CODES].sort()).toEqual(
        [
          'BAD_REQUEST',
          'UNKNOWN_METHOD',
          'AGENT_OFFLINE',
          'NO_SUCH_SESSION',
          'SESSION_ENDED',
          'STREAM_GAP',
          'EXEC_FAILED',
          'INTERNAL',
          'NO_SUCH_CONVERSATION',
          'NO_SUCH_REQUEST',
          'CONTROL_FAILED',
          'FS_FAILED',
          'CANCELLED',
          'SIGN_IN_FAILED',
          // p3b-vm-access「P3b 新增的错误码」
          'UPGRADE_FAILED',
        ].sort(),
      );
      for (const code of ERROR_CODES) expect(isErrorCode(code)).toBe(true);
      expect(isErrorCode('NOT_A_CODE')).toBe(false);
      expect(isErrorCode(1)).toBe(false);
    });

    it('不带 data 的错误响应：{ch, id, error:{code, message}}，没有 data 字段', () => {
      const f = errorFrame('r1', rpcError('NO_SUCH_SESSION', 'no such session'));
      expect(f).toEqual({ ch: 'rpc', id: 'r1', error: { code: 'NO_SUCH_SESSION', message: 'no such session' } });
      expect(JSON.parse(encodeFrame(f))).toEqual({
        ch: 'rpc',
        id: 'r1',
        error: { code: 'NO_SUCH_SESSION', message: 'no such session' },
      });
      expect(Object.keys(JSON.parse(encodeFrame(f)).error).sort()).toEqual(['code', 'message']);
    });

    it('需要时带 data（STREAM_GAP 带 oldestSeq）', () => {
      const f = errorFrame('r7', rpcError('STREAM_GAP', 'events no longer retained', { oldestSeq: 5 }));
      expect(JSON.parse(encodeFrame(f))).toEqual({
        ch: 'rpc',
        id: 'r7',
        error: { code: 'STREAM_GAP', message: 'events no longer retained', data: { oldestSeq: 5 } },
      });
    });

    it.each(ERROR_CODES)('错误码 %s 的响应能被客户端解码', (code) => {
      const f = errorFrame('r1', rpcError(code, 'x'));
      expect(decodeAtClient({ data: encodeFrame(f), binary: false })).toEqual({ kind: 'ok', frame: f });
    });

    it('解码得到的 reply 带请求 id，错误码在已知列表中，可以直接构造成错误响应', () => {
      const r = decodeFromClient({
        data: JSON.stringify({ ch: 'rpc', id: 'r5', method: 'exec', params: {} }),
        binary: false,
      });
      expect(r.kind).toBe('reply');
      if (r.kind !== 'reply') return;
      expect(isErrorCode(r.error.code)).toBe(true);
      expect(typeof r.error.message).toBe('string');
      const f = errorFrame(r.id, r.error);
      expect(f).toEqual({ ch: 'rpc', id: 'r5', error: r.error });
    });
  });

  describe('内部错误不泄露细节', () => {
    it('internalError() 的错误码为 INTERNAL，message 是固定的概括性说明，不带 data', () => {
      const e = internalError();
      expect(e.code).toBe('INTERNAL');
      expect(e.message).toBe(INTERNAL_ERROR_MESSAGE);
      expect('data' in e).toBe(false);
    });

    it('内部错误响应不含堆栈、文件路径或凭据', () => {
      const encoded = encodeFrame(errorFrame('r1', internalError()));
      expect(JSON.parse(encoded)).toEqual({ ch: 'rpc', id: 'r1', error: { code: 'INTERNAL', message: INTERNAL_ERROR_MESSAGE } });
      const message = internalError().message;
      expect(message).not.toMatch(/\bat\s/); // 堆栈行 "at fn (...)"
      expect(message).not.toMatch(/[\\/]/); // 路径分隔符
      expect(message).not.toMatch(/\.(ts|js|mjs|cjs)\b/); // 源文件名
      expect(message).not.toMatch(/Error:/);
    });

    it('每次调用得到同一个说明，不随异常内容变化', () => {
      const a = internalError();
      const b = internalError();
      expect(a).toEqual(b);
    });
  });
});
