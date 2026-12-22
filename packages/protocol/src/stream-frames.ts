// 流帧：WebSocket 二进制消息（p1b-files-and-streams design.md 决策 1，规格 stream-channel）。
//
// 格式（多字节整数都是大端）：
//   偏移 0   1 字节  版本，固定 STREAM_FRAME_VERSION
//   偏移 1   1 字节  操作码（STREAM_OPCODES）
//   偏移 2   4 字节  流 ID，1 到 2³²−1
//   偏移 6   1 字节  只在管理端⇄中转端：cid 长度 n，1 到 MAX_ID_LENGTH
//   偏移 7   n 字节  只在管理端⇄中转端：cid，ASCII，符合 ID_PATTERN
//   之后            载荷
//
// 载荷：
//   DATA、DATA_STDERR  1 到 STREAM_MAX_DATA_BYTES 字节
//   CREDIT             4 字节无符号整数，1 到 STREAM_WINDOW_BYTES
//   END                0 到 STREAM_CONTROL_PAYLOAD_MAX_BYTES 字节（空，或 UTF-8 JSON 对象）
//   ERROR              1 到 STREAM_CONTROL_PAYLOAD_MAX_BYTES 字节（UTF-8 JSON，形状同 RPC 错误）
//   CANCEL             空
//
// decodeStreamFrame 只校验帧头和载荷长度，不解析 END、ERROR 载荷里的 JSON：管理端只转发，
// 由最终接收方用 parseStreamEndPayload、parseStreamErrorPayload 解析。

import { rpcError } from './errors.ts';
import type { RpcError } from './errors.ts';
import { valueDepthExceeds } from './json-depth.ts';
import { MAX_ID_LENGTH, MAX_JSON_DEPTH } from './methods.ts';
import { rpcErrorSchema } from './schemas.ts';

export const STREAM_FRAME_VERSION = 1;

/** 每个流的额度窗口（字节）。打开后双方直接按它发，不需要先交换额度。 */
export const STREAM_WINDOW_BYTES = 524288;
/** 每个 DATA、DATA_STDERR 帧载荷的上限（字节）。 */
export const STREAM_MAX_DATA_BYTES = 65536;
/** 接收方攒满这么多已消费的字节补一次额度。 */
export const STREAM_CREDIT_BATCH_BYTES = 131072;
/** END、ERROR 载荷的上限（字节）。 */
export const STREAM_CONTROL_PAYLOAD_MAX_BYTES = 1024;
/** 每条使用端连接上同时未结束的流的上限。 */
export const MAX_STREAMS_PER_CONNECTION = 8;
/** 流 ID 的最大值（2³²−1）。 */
export const MAX_STREAM_ID = 0xffffffff;

export const STREAM_OPCODES = {
  data: 1,
  data_stderr: 2,
  credit: 3,
  end: 4,
  error: 5,
  cancel: 6,
} as const;

export type StreamOp = keyof typeof STREAM_OPCODES;

/**
 * 一个流帧。end、error 的 payload 是原始字节（不解析）。
 * data 和 payload 可能是解码时输入的 Uint8Array 的视图，不拷贝；调用方要长期保存时自己拷贝。
 */
export type StreamFrame =
  | { op: 'data'; streamId: number; data: Uint8Array }
  | { op: 'data_stderr'; streamId: number; data: Uint8Array }
  | { op: 'credit'; streamId: number; credit: number }
  | { op: 'end'; streamId: number; payload: Uint8Array }
  | { op: 'error'; streamId: number; payload: Uint8Array }
  | { op: 'cancel'; streamId: number };

/** 管理端和中转端之间的流帧：带发起这个流的使用端连接的 cid。 */
export type AgentStreamFrame = StreamFrame & { cid: string };

export type StreamDecodeResult<F> = { ok: true; frame: F } | { ok: false; reason: string };

const OP_NAMES: readonly (StreamOp | undefined)[] = [undefined, 'data', 'data_stderr', 'credit', 'end', 'error', 'cancel'];

const HEADER_BYTES = 6;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();

function isStreamId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_STREAM_ID;
}

/** cid 的字节是否合规：长度 1 到 MAX_ID_LENGTH，首字符字母或数字，其余字母、数字和 . _ -。 */
function isCidByte(b: number, first: boolean): boolean {
  const alnum = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
  return alnum || (!first && (b === 0x2e || b === 0x5f || b === 0x2d));
}

function isCid(cid: string): boolean {
  if (cid.length < 1 || cid.length > MAX_ID_LENGTH) return false;
  for (let i = 0; i < cid.length; i++) if (!isCidByte(cid.charCodeAt(i), i === 0)) return false;
  return true;
}

/** 载荷长度是否符合操作码的要求；CREDIT 另查取值。 */
function payloadProblem(op: StreamOp, payload: Uint8Array): string | undefined {
  const n = payload.byteLength;
  switch (op) {
    case 'data':
    case 'data_stderr':
      return n >= 1 && n <= STREAM_MAX_DATA_BYTES ? undefined : 'bad data length';
    case 'credit': {
      if (n !== 4) return 'bad credit length';
      const v = ((payload[0]! << 24) >>> 0) + (payload[1]! << 16) + (payload[2]! << 8) + payload[3]!;
      return v >= 1 && v <= STREAM_WINDOW_BYTES ? undefined : 'bad credit value';
    }
    case 'end':
      return n <= STREAM_CONTROL_PAYLOAD_MAX_BYTES ? undefined : 'bad end length';
    case 'error':
      return n >= 1 && n <= STREAM_CONTROL_PAYLOAD_MAX_BYTES ? undefined : 'bad error length';
    case 'cancel':
      return n === 0 ? undefined : 'bad cancel length';
  }
}

function framePayload(frame: StreamFrame): Uint8Array {
  switch (frame.op) {
    case 'data':
    case 'data_stderr':
      return frame.data;
    case 'credit': {
      const b = new Uint8Array(4);
      if (!Number.isInteger(frame.credit) || frame.credit < 0 || frame.credit > 0xffffffff) throw new RangeError('invalid credit');
      new DataView(b.buffer).setUint32(0, frame.credit);
      return b;
    }
    case 'end':
    case 'error':
      return frame.payload;
    case 'cancel':
      return new Uint8Array(0);
  }
}

/**
 * 编码流帧。cid 给出时编码成管理端⇄中转端的格式。
 * 帧不合格（流 ID 越界、载荷长度不对、cid 不合规）时抛 RangeError：发出不合格的帧是编程错误。
 */
export function encodeStreamFrame(frame: StreamFrame, cid?: string): Uint8Array {
  if (!isStreamId(frame.streamId)) throw new RangeError('invalid stream id');
  const opcode = STREAM_OPCODES[frame.op];
  if (opcode === undefined) throw new RangeError('invalid opcode');
  const payload = framePayload(frame);
  if (payloadProblem(frame.op, payload) !== undefined) throw new RangeError('invalid payload length');
  if (cid !== undefined && !isCid(cid)) throw new RangeError('invalid cid');
  const cidBytes = cid === undefined ? 0 : 1 + cid.length;
  const out = new Uint8Array(HEADER_BYTES + cidBytes + payload.byteLength);
  out[0] = STREAM_FRAME_VERSION;
  out[1] = opcode;
  new DataView(out.buffer).setUint32(2, frame.streamId);
  let offset = HEADER_BYTES;
  if (cid !== undefined) {
    out[offset++] = cid.length;
    for (let i = 0; i < cid.length; i++) out[offset++] = cid.charCodeAt(i);
  }
  out.set(payload, offset);
  return out;
}

/**
 * 解码流帧。withCid 为 true 时按管理端⇄中转端的格式（必须带 cid），否则按使用端⇄管理端的格式（不能带 cid）。
 * 任意输入都不抛异常，耗时和长度成正比；不合格时返回 ok: false 和给日志看的简短原因（不含帧的内容）。
 * 只校验帧头和载荷长度，END、ERROR 载荷里的 JSON 不解析。data、payload 是输入的视图，不拷贝。
 */
export function decodeStreamFrame(bytes: Uint8Array, options: { withCid: true }): StreamDecodeResult<AgentStreamFrame>;
export function decodeStreamFrame(bytes: Uint8Array, options: { withCid: false }): StreamDecodeResult<StreamFrame>;
export function decodeStreamFrame(bytes: Uint8Array, options: { withCid: boolean }): StreamDecodeResult<StreamFrame | AgentStreamFrame>;
export function decodeStreamFrame(bytes: Uint8Array, options: { withCid: boolean }): StreamDecodeResult<StreamFrame | AgentStreamFrame> {
  if (bytes.byteLength < HEADER_BYTES) return { ok: false, reason: 'stream frame too short' };
  if (bytes[0] !== STREAM_FRAME_VERSION) return { ok: false, reason: 'bad stream frame version' };
  const op = OP_NAMES[bytes[1]!];
  if (op === undefined) return { ok: false, reason: 'unknown stream opcode' };
  const streamId = ((bytes[2]! << 24) >>> 0) + (bytes[3]! << 16) + (bytes[4]! << 8) + bytes[5]!;
  if (streamId === 0) return { ok: false, reason: 'zero stream id' };
  let offset = HEADER_BYTES;
  let cid: string | undefined;
  if (options.withCid) {
    if (bytes.byteLength < offset + 1) return { ok: false, reason: 'missing cid' };
    const n = bytes[offset]!;
    if (n < 1 || n > MAX_ID_LENGTH || offset + 1 + n > bytes.byteLength) return { ok: false, reason: 'bad cid length' };
    let s = '';
    for (let i = 0; i < n; i++) {
      const b = bytes[offset + 1 + i]!;
      if (!isCidByte(b, i === 0)) return { ok: false, reason: 'invalid cid' };
      s += String.fromCharCode(b);
    }
    cid = s;
    offset += 1 + n;
  }
  const payload = bytes.subarray(offset);
  const problem = payloadProblem(op, payload);
  if (problem !== undefined) return { ok: false, reason: problem };
  let frame: StreamFrame;
  switch (op) {
    case 'data':
    case 'data_stderr':
      frame = { op, streamId, data: payload };
      break;
    case 'credit':
      frame = { op, streamId, credit: ((payload[0]! << 24) >>> 0) + (payload[1]! << 16) + (payload[2]! << 8) + payload[3]! };
      break;
    case 'end':
    case 'error':
      frame = { op, streamId, payload };
      break;
    case 'cancel':
      frame = { op, streamId };
      break;
  }
  return { ok: true, frame: cid === undefined ? frame : { ...frame, cid } };
}

function jsonPayload(value: object): Uint8Array {
  const bytes = utf8Encoder.encode(JSON.stringify(value));
  if (bytes.byteLength > STREAM_CONTROL_PAYLOAD_MAX_BYTES) throw new RangeError('stream control payload too large');
  return bytes;
}

/** 构造 END 帧。value 不给时载荷为空；给了就编码成 JSON，超过 STREAM_CONTROL_PAYLOAD_MAX_BYTES 抛 RangeError。 */
export function streamEndFrame(streamId: number, value?: Record<string, unknown>): StreamFrame {
  return { op: 'end', streamId, payload: value === undefined ? new Uint8Array(0) : jsonPayload(value) };
}

/** 构造 ERROR 帧，载荷是 {code, message, data?} 的 JSON。超过 STREAM_CONTROL_PAYLOAD_MAX_BYTES 抛 RangeError。 */
export function streamErrorFrame(streamId: number, error: RpcError): StreamFrame {
  return { op: 'error', streamId, payload: jsonPayload(rpcError(error.code, error.message, error.data)) };
}

/** 载荷按 UTF-8 JSON 解析；超长、不是 UTF-8、不是 JSON、嵌套过深的返回 undefined。 */
function parseJsonPayload(payload: Uint8Array): { value: unknown } | undefined {
  if (payload.byteLength > STREAM_CONTROL_PAYLOAD_MAX_BYTES) return undefined;
  let value: unknown;
  try {
    // 载荷不超过 1 KiB，嵌套最多 512 层，JSON.parse 不会栈溢出
    value = JSON.parse(utf8Decoder.decode(payload));
  } catch {
    return undefined;
  }
  // 和 JSON 帧的规则一致：嵌套超过 MAX_JSON_DEPTH 层的不收（统一审查第 1 轮 F-protocol-1）
  return valueDepthExceeds(value, MAX_JSON_DEPTH) ? undefined : { value };
}

/** 最终接收方解析 END 的载荷：空载荷得到 {}；不是 UTF-8 JSON 对象的返回 ok: false。按方法校验字段由调用方用 parseStreamEnd 做。 */
export function parseStreamEndPayload(payload: Uint8Array): { ok: true; value: Record<string, unknown> } | { ok: false } {
  if (payload.byteLength === 0) return { ok: true, value: {} };
  const parsed = parseJsonPayload(payload);
  if (parsed === undefined) return { ok: false };
  const v = parsed.value;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false };
  return { ok: true, value: v as Record<string, unknown> };
}

/** 最终接收方解析 ERROR 的载荷：必须是形状同 RPC 错误、错误码已知的 JSON。 */
export function parseStreamErrorPayload(payload: Uint8Array): { ok: true; error: RpcError } | { ok: false } {
  const parsed = parseJsonPayload(payload);
  if (parsed === undefined) return { ok: false };
  const r = rpcErrorSchema.safeParse(parsed.value);
  return r.success ? { ok: true, error: rpcError(r.data.code, r.data.message, r.data.data) } : { ok: false };
}
