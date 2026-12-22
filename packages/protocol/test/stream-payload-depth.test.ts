// END、ERROR 载荷的 JSON 嵌套上限和 JSON 帧一致（统一审查第 1 轮 F-protocol-1）。
import { describe, expect, test } from 'vitest';
import { MAX_JSON_DEPTH, parseStreamEndPayload, parseStreamErrorPayload } from '../src/index.ts';

const enc = (v: string): Uint8Array => new TextEncoder().encode(v);
/** 嵌套 n 层的数组。 */
const nested = (n: number): string => '['.repeat(n) + ']'.repeat(n);

describe('流的 END、ERROR 载荷：嵌套超过 MAX_JSON_DEPTH 层的不收', () => {
  test('ERROR：data 让整体到 MAX_JSON_DEPTH 层可以，多一层不行', () => {
    const at = (n: number) => enc(`{"code":"INTERNAL","message":"x","data":${nested(n)}}`);
    expect(parseStreamErrorPayload(at(MAX_JSON_DEPTH - 1)).ok).toBe(true);
    expect(parseStreamErrorPayload(at(MAX_JSON_DEPTH)).ok).toBe(false);
  });

  test('END：同样', () => {
    const at = (n: number) => enc(`{"x":${nested(n)}}`);
    expect(parseStreamEndPayload(at(MAX_JSON_DEPTH - 1)).ok).toBe(true);
    expect(parseStreamEndPayload(at(MAX_JSON_DEPTH)).ok).toBe(false);
  });
});
