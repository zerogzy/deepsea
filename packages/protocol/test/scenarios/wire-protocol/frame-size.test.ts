// 场景测试：wire-protocol / 帧大小有上限
// 依据：specs/wire-protocol/spec.md；上限按 UTF-8 字节计（src/methods.ts 的 MAX_FRAME_BYTES），可用 DecodeOptions.maxBytes 调整。
//
// 本层只断言解码结果为 close（应关闭发送方连接）。"发送方的连接被关闭、接收方继续正常服务其他连接"
// 是连接层面的行为，要有真实的 WebSocket 服务才能测，在第 4 组管理端网关的测试中覆盖。
import { describe, it, expect } from 'vitest';
import {
  MAX_FRAME_BYTES,
  decodeAtAgent,
  decodeAtClient,
  decodeFromAgent,
  decodeFromClient,
} from '../../../src/index.ts';
import type { DecodeOptions, DecodeResult, RawMessage } from '../../../src/index.ts';

type Decoder = (raw: RawMessage, options?: DecodeOptions) => DecodeResult<unknown>;

const DECODERS: Array<[string, Decoder]> = [
  ['decodeFromClient', decodeFromClient],
  ['decodeFromAgent', decodeFromAgent],
  ['decodeAtAgent', decodeAtAgent],
  ['decodeAtClient', decodeAtClient],
];

const encoder = new TextEncoder();

function byteLength(s: string): number {
  return encoder.encode(s).length;
}

/** 构造一条合法的 exec 请求，命令用 filler 重复 n 次填充。 */
function execRequest(filler: string, n: number): string {
  return `{"ch":"rpc","id":"r1","method":"exec","params":{"command":"${filler.repeat(n)}"}}`;
}

/** 构造一条合法的会话事件，msg 里用 n 个字符填充；给了 cid 就是中转端发出的形式。 */
function sessionEvent(n: number, cid?: string): string {
  const cidPart = cid === undefined ? '' : `"cid":"${cid}",`;
  return `{"ch":"session","sid":"sess-1","seq":1,${cidPart}"msg":{"pad":"${'a'.repeat(n)}"}}`;
}

describe('wire-protocol / 帧大小有上限', () => {
  describe('超过上限的帧', () => {
    it('默认上限是 16 MiB', () => {
      expect(MAX_FRAME_BYTES).toBe(16 * 1024 * 1024);
    });

    it.each(DECODERS)('%s：超过 maxBytes 的帧返回 close', (_name, decode) => {
      const data = execRequest('a', 200);
      const max = byteLength(data) - 1;
      expect(decode({ data, binary: false }, { maxBytes: max }).kind).toBe('close');
    });

    it.each(DECODERS)('%s：超过上限的帧即使不是 JSON 也返回 close', (_name, decode) => {
      expect(decode({ data: 'x'.repeat(101), binary: false }, { maxBytes: 100 }).kind).toBe('close');
    });

    it.each(DECODERS)('%s：超过上限的二进制消息也返回 close（先查大小）', (_name, decode) => {
      const data = encoder.encode(execRequest('a', 200));
      expect(decode({ data, binary: true }, { maxBytes: data.length - 1 }).kind).toBe('close');
    });

    // wire-protocol / 收到的帧必须先校验再处理 / 二进制消息：未超过上限、但不符合流帧格式（JSON 请求原样作为二进制发送）的，丢弃
    it('未超过上限、不符合流帧格式的二进制消息仍然丢弃', () => {
      const data = encoder.encode(execRequest('a', 200));
      expect(decodeFromClient({ data, binary: true }, { maxBytes: data.length }).kind).toBe('drop');
    });

    it('binary 为 false 的 Uint8Array 按字节数比较上限', () => {
      const data = encoder.encode(execRequest('中', 100));
      expect(decodeFromClient({ data, binary: false }, { maxBytes: data.length - 1 }).kind).toBe('close');
      expect(decodeFromClient({ data, binary: false }, { maxBytes: data.length }).kind).toBe('ok');
    });

    it('超过上限的非法 UTF-8 字节也返回 close（先查大小）', () => {
      const data = new Uint8Array(101).fill(0xff);
      expect(decodeFromClient({ data, binary: false }, { maxBytes: 100 }).kind).toBe('close');
    });

    it('刚好等于 maxBytes 的帧不算超过', () => {
      const data = execRequest('a', 200);
      const r = decodeFromClient({ data, binary: false }, { maxBytes: byteLength(data) });
      expect(r.kind).toBe('ok');
    });

    it('刚好等于 maxBytes 的会话事件在客户端和管理端都不算超过', () => {
      const atClient = sessionEvent(100);
      expect(decodeAtClient({ data: atClient, binary: false }, { maxBytes: byteLength(atClient) }).kind).toBe('ok');
      const fromAgent = sessionEvent(100, 'conn-1');
      expect(decodeFromAgent({ data: fromAgent, binary: false }, { maxBytes: byteLength(fromAgent) }).kind).toBe('ok');
    });

    it('上限按 UTF-8 字节计，不按字符数计', () => {
      // "中" 在 UTF-8 里占 3 个字节。
      const data = execRequest('中', 100);
      expect(data.length).toBeLessThan(byteLength(data));
      expect(decodeFromClient({ data, binary: false }, { maxBytes: data.length }).kind).toBe('close');
      expect(decodeFromClient({ data, binary: false }, { maxBytes: byteLength(data) }).kind).toBe('ok');
    });

    it('默认上限：刚好 MAX_FRAME_BYTES 的帧通过，多 1 字节返回 close', () => {
      const overhead = byteLength(execRequest('a', 0));
      const exact = execRequest('a', MAX_FRAME_BYTES - overhead);
      expect(exact.length).toBe(MAX_FRAME_BYTES);
      expect(decodeFromClient({ data: exact, binary: false }).kind).toBe('ok');

      const over = execRequest('a', MAX_FRAME_BYTES - overhead + 1);
      expect(decodeFromClient({ data: over, binary: false }).kind).toBe('close');
    });

    it('默认上限对四个解码函数都生效', () => {
      const over = 'x'.repeat(MAX_FRAME_BYTES + 1);
      for (const [name, decode] of DECODERS) {
        expect(decode({ data: over, binary: false }).kind, name).toBe('close');
      }
    });
  });
});
