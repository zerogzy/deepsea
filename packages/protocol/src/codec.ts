// 帧的解码（运行时校验）和编码。判定规则见 frames.ts 里 DecodeResult 的注释。

import { rpcError } from './errors.ts';
import type { RpcError } from './errors.ts';
import type {
  AgentInbound,
  AgentMgrRequest,
  AgentRpcRequest,
  ClientInbound,
  DecodeOptions,
  DecodeResult,
  ManagerFromAgent,
  ManagerFromClient,
  RawMessage,
  RpcRequest,
  RpcResponse,
} from './frames.ts';
import { MANAGER_METHOD_PREFIX, RESERVED_CID, isManagerMethod, parseManagerParams } from './manager-methods.ts';
import { MAX_FRAME_BYTES, MAX_JSON_DEPTH, isMethod } from './methods.ts';
import type { FsFailedData, Method, ParamsOf, ResultOf, StreamEndSpec, StreamGapData, StreamMethod } from './methods.ts';
import { decodeStreamFrame } from './stream-frames.ts';
import type { AgentStreamFrame, StreamFrame } from './stream-frames.ts';
import {
  agentSessionEventSchema,
  agentStatusSchema,
  agentSubscriptionLostSchema,
  clientFlowSchema,
  clientGoneSchema,
  fsFailedDataSchema,
  idSchema,
  paramSchemas,
  resultSchemas,
  rpcErrorSchema,
  sessionEventSchema,
  streamEndSchemas,
  streamGapDataSchema,
  subscriptionLostSchema,
} from './schemas.ts';
import * as z from 'zod';

type Obj = Record<string, unknown>;
type Fail = Exclude<DecodeResult<never, never>, { kind: 'ok' | 'stream' }>;

const utf8 = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();
type StreamOk = { kind: 'stream'; frame: StreamFrame | AgentStreamFrame };

/** 按 UTF-8 计的字节数；落单的代理项按替换字符的 3 个字节算，和 TextEncoder 一致。 */
function byteLength(data: string | Uint8Array): number {
  if (typeof data !== 'string') return data.byteLength;
  let bytes = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < data.length) {
      const d = data.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** 在原文上线性扫描字符串之外的 { 和 [，嵌套超过 limit 层时返回 true。不是合法 JSON 的结果无意义，交给 JSON.parse 判断。 */
function nestingExceeds(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // 反斜杠：跳过被转义的字符
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > limit) return true;
    } else if (c === 0x7d || c === 0x5d) depth--;
  }
  return false;
}

export { valueDepthExceeds } from './json-depth.ts';

/**
 * 大小、二进制、UTF-8、JSON、对象、通道的检查。通过时返回对象；二进制消息按流帧解码
 * （withCid 为 true 时按管理端⇄中转端的格式），合格的返回 kind 为 stream 的结果。
 */
function decodeObject(raw: RawMessage, channels: readonly string[], withCid: boolean, options?: DecodeOptions): Obj | Fail | StreamOk {
  const max = options?.maxBytes ?? MAX_FRAME_BYTES;
  // 配置写错（NaN、Infinity、负数）时 "大于上限" 恒为假，大小检查会悄悄失效，所以当作编程错误直接抛
  if (!Number.isSafeInteger(max) || max <= 0) throw new RangeError('maxBytes must be a positive integer');
  if (byteLength(raw.data) > max) return { kind: 'close', reason: 'frame too large' };
  if (raw.binary) {
    const bytes = typeof raw.data === 'string' ? utf8Encoder.encode(raw.data) : raw.data;
    const r = decodeStreamFrame(bytes, { withCid });
    return r.ok ? { kind: 'stream', frame: r.frame } : { kind: 'drop', reason: r.reason };
  }
  let text: string;
  if (typeof raw.data === 'string') text = raw.data;
  else {
    try {
      text = utf8.decode(raw.data);
    } catch {
      return { kind: 'drop', reason: 'invalid utf-8' };
    }
  }
  if (nestingExceeds(text, MAX_JSON_DEPTH)) return { kind: 'drop', reason: 'nesting too deep' };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'drop', reason: 'not json' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { kind: 'drop', reason: 'not an object' };
  }
  const obj = value as Obj;
  if (typeof obj.ch !== 'string' || !channels.includes(obj.ch)) {
    return { kind: 'drop', reason: 'unexpected channel' };
  }
  return obj;
}

/** 不是 JSON 对象（失败或流帧）：调用方原样返回。JSON 对象一定有 ch 字段。 */
function isFail(v: Obj | Fail | StreamOk): v is Fail | StreamOk {
  return !('ch' in v);
}

function badRequest(id: string, message: string): Fail {
  return { kind: 'reply', id, error: rpcError('BAD_REQUEST', message) };
}

/** 解码 rpc 请求；withCid 为 true 时要求 cid（中转端收到的请求）。 */
function decodeRequest(obj: Obj, withCid: boolean): { kind: 'ok'; frame: AgentRpcRequest | AgentMgrRequest | RpcRequest } | Fail {
  const id = idSchema.safeParse(obj.id);
  if (!id.success) return { kind: 'drop', reason: 'request without valid id' };
  const { method } = obj;
  if (typeof method !== 'string') return badRequest(id.data, 'missing method');
  // 使用端发来的管理端专用方法：在 METHODS 校验之前就回 UNKNOWN_METHOD（p2-manager design.md 决策 5），
  // 以后有人把 agent.* 加进 METHODS 也不会转给中转端
  if (!withCid && method.startsWith(MANAGER_METHOD_PREFIX)) return { kind: 'reply', id: id.data, error: rpcError('UNKNOWN_METHOD', 'unknown method') };
  // 中转端收到的管理端专用方法（决策 9）：cid 必须是保留的 mgr，否则当作未知方法、不执行；参数多余的字段不通过
  if (withCid && isManagerMethod(method)) {
    const c = idSchema.safeParse(obj.cid);
    if (!c.success) return badRequest(id.data, 'missing or invalid cid');
    if (c.data !== RESERVED_CID) return { kind: 'reply', id: id.data, error: rpcError('UNKNOWN_METHOD', 'unknown method') };
    const p = parseManagerParams(method, obj.params);
    if (!p.ok) return badRequest(id.data, 'invalid params');
    return { kind: 'ok', frame: { ch: 'rpc', id: id.data, method, params: p.params, cid: RESERVED_CID } as AgentMgrRequest };
  }
  if (!isMethod(method)) return { kind: 'reply', id: id.data, error: rpcError('UNKNOWN_METHOD', 'unknown method') };
  let cid: string | undefined;
  if (withCid) {
    const c = idSchema.safeParse(obj.cid);
    if (!c.success) return badRequest(id.data, 'missing or invalid cid');
    cid = c.data;
  }
  const params = parseParams(method, obj.params);
  if (!params.ok) return { kind: 'reply', id: id.data, error: params.error };
  const frame = { ch: 'rpc', id: id.data, method, params: params.params } as RpcRequest;
  return { kind: 'ok', frame: cid === undefined ? frame : { ...frame, cid } };
}

/** 解码 rpc 响应：只带 result 或 error 两者之一。 */
function decodeResponse(obj: Obj): { kind: 'ok'; frame: RpcResponse } | Fail {
  if ('method' in obj) return { kind: 'drop', reason: 'unexpected request' };
  const id = idSchema.safeParse(obj.id);
  if (!id.success) return { kind: 'drop', reason: 'response without valid id' };
  const hasResult = Object.hasOwn(obj, 'result');
  const hasError = Object.hasOwn(obj, 'error');
  if (hasResult === hasError) return { kind: 'drop', reason: 'response needs exactly one of result and error' };
  if (hasResult) return { kind: 'ok', frame: { ch: 'rpc', id: id.data, result: obj.result } };
  const error = rpcErrorSchema.safeParse(obj.error);
  if (!error.success) return { kind: 'drop', reason: 'invalid error object' };
  return { kind: 'ok', frame: { ch: 'rpc', id: id.data, error: rpcError(error.data.code, error.data.message, error.data.data) } };
}

function fromSchema<F>(schema: { safeParse(v: unknown): { success: true; data: F } | { success: false } }, obj: Obj, what: string): DecodeResult<F, never> {
  const r = schema.safeParse(obj);
  return r.success ? { kind: 'ok', frame: r.data } : { kind: 'drop', reason: `invalid ${what}` };
}

/** 管理端解码客户端发来的帧。只接受 rpc 请求。 */
export function decodeFromClient(raw: RawMessage, options?: DecodeOptions): DecodeResult<ManagerFromClient, StreamFrame> {
  const obj = decodeObject(raw, ['rpc'], false, options);
  if (isFail(obj)) return obj as DecodeResult<never, StreamFrame>;
  return decodeRequest(obj, false) as DecodeResult<ManagerFromClient, never>;
}

/** 管理端解码中转端发来的帧。接受 rpc 响应、带 cid 的会话事件、带 cid 的 subscription_lost 和带 cid 的流帧。 */
export function decodeFromAgent(raw: RawMessage, options?: DecodeOptions): DecodeResult<ManagerFromAgent, AgentStreamFrame> {
  const obj = decodeObject(raw, ['rpc', 'session', 'ctl'], true, options);
  if (isFail(obj)) return obj as DecodeResult<never, AgentStreamFrame>;
  if (obj.ch === 'rpc') return decodeResponse(obj);
  if (obj.ch === 'session') return fromSchema(agentSessionEventSchema, obj, 'session event');
  return fromSchema(agentSubscriptionLostSchema, obj, 'ctl frame');
}

const agentCtlSchema = z.union([clientGoneSchema, clientFlowSchema]);
const clientCtlSchema = z.union([agentStatusSchema, subscriptionLostSchema]);

/**
 * 中转端解码管理端发来的帧。接受带 cid 的 rpc 请求、client_gone、client_flow 和带 cid 的流帧。
 * 调用方要传 maxBytes: FORWARDED_FRAME_MAX_BYTES（转发帧比原帧大）。
 */
export function decodeAtAgent(raw: RawMessage, options?: DecodeOptions): DecodeResult<AgentInbound, AgentStreamFrame> {
  const obj = decodeObject(raw, ['rpc', 'ctl'], true, options);
  if (isFail(obj)) return obj as DecodeResult<never, AgentStreamFrame>;
  if (obj.ch === 'rpc') return decodeRequest(obj, true) as DecodeResult<AgentInbound, never>;
  return fromSchema(agentCtlSchema, obj, 'ctl frame');
}

/**
 * 客户端解码管理端发来的帧。接受 rpc 响应、不带 cid 的会话事件、agent_status、subscription_lost 和不带 cid 的流帧。
 * 调用方要传 maxBytes: FORWARDED_FRAME_MAX_BYTES（转发帧比原帧大）。
 */
export function decodeAtClient(raw: RawMessage, options?: DecodeOptions): DecodeResult<ClientInbound, StreamFrame> {
  const obj = decodeObject(raw, ['rpc', 'session', 'ctl'], false, options);
  if (isFail(obj)) return obj as DecodeResult<never, StreamFrame>;
  if (obj.ch === 'rpc') return decodeResponse(obj);
  if (obj.ch === 'session') return fromSchema(sessionEventSchema, obj, 'session event');
  return fromSchema(clientCtlSchema, obj, 'ctl frame');
}

/** 按方法校验参数；params 为 undefined 时按 {} 处理。返回去掉多余字段后的参数。 */
export function parseParams<M extends Method>(
  method: M,
  params: unknown,
): { ok: true; params: ParamsOf<M> } | { ok: false; error: RpcError } {
  const schema = paramSchemas[method] as { safeParse(v: unknown): { success: true; data: ParamsOf<M> } | { success: false; error: { issues: Array<{ path: PropertyKey[] }> } } };
  const r = schema.safeParse(params === undefined ? {} : params);
  if (r.success) return { ok: true, params: r.data };
  // 只报出错字段的路径（键名和下标），不回显收到的值
  const paths = r.error.issues
    .map((i) => i.path.filter((p) => typeof p === 'string' || typeof p === 'number').join('.'))
    .filter((p) => p.length > 0 && p.length <= 64 && /^[\w.]+$/.test(p));
  const where = paths.length > 0 ? `: ${[...new Set(paths)].slice(0, 5).join(', ')}` : '';
  return { ok: false, error: rpcError('BAD_REQUEST', `invalid params${where}`) };
}

/** 按方法校验结果（客户端收到响应后用）。 */
export function parseResult<M extends Method>(
  method: M,
  result: unknown,
): { ok: true; result: ResultOf<M> } | { ok: false } {
  const schema = resultSchemas[method] as { safeParse(v: unknown): { success: true; data: ResultOf<M> } | { success: false } };
  const r = schema.safeParse(result);
  return r.success ? { ok: true, result: r.data } : { ok: false };
}

/** 校验 STREAM_GAP 错误的 data（客户端据此从 oldestSeq - 1 接着订阅）。 */
export function parseStreamGapData(data: unknown): { ok: true; data: StreamGapData } | { ok: false } {
  const r = streamGapDataSchema.safeParse(data);
  return r.success ? { ok: true, data: r.data } : { ok: false };
}

/** 校验 FS_FAILED 错误的 data：{reason}，reason 取 FS_FAIL_REASONS。 */
export function parseFsFailedData(data: unknown): { ok: true; data: FsFailedData } | { ok: false } {
  const r = fsFailedDataSchema.safeParse(data);
  return r.success ? { ok: true, data: r.data } : { ok: false };
}

/** 使用端校验一个打开成功的流的 END 载荷（已由 parseStreamEndPayload 解析成对象）。 */
export function parseStreamEnd<M extends StreamMethod>(method: M, value: unknown): { ok: true; end: StreamEndSpec[M] } | { ok: false } {
  const schema = streamEndSchemas[method] as { safeParse(v: unknown): { success: true; data: StreamEndSpec[M] } | { success: false } };
  const r = schema.safeParse(value);
  return r.success ? { ok: true, end: r.data } : { ok: false };
}

/** 构造成功响应帧。result 不能是 undefined（编码后会丢掉，变成既无 result 也无 error 的帧）。 */
export function resultFrame(id: string, result: unknown): RpcResponse {
  if (result === undefined) throw new TypeError('result must not be undefined');
  return { ch: 'rpc', id, result };
}

/** 构造错误响应帧。只复制 code、message、data 三个字段。 */
export function errorFrame(id: string, error: RpcError): RpcResponse {
  return { ch: 'rpc', id, error: rpcError(error.code, error.message, error.data) };
}

/** 把帧编码成 WebSocket 文本消息。 */
export function encodeFrame(frame: object): string {
  return JSON.stringify(frame);
}
