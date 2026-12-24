// 帧的类型。除流帧以外，每一帧是一个 UTF-8 JSON 对象，以 WebSocket 文本消息发送，ch 字段标明通道。
// 流帧是二进制消息，格式见 stream-frames.ts。
//
// 四条链路上的帧（p0-relay-poc 设计决策 6，p1b-files-and-streams design.md 决策 13）：
//   客户端 → 管理端：RpcRequest、StreamFrame
//   管理端 → 客户端：RpcResponse、ClientSessionEvent、AgentStatusCtl、SubscriptionLostCtl、StreamFrame
//   管理端 → 中转端：AgentRpcRequest（带 cid）、ClientGoneCtl、ClientFlowCtl、AgentStreamFrame（带 cid）
//   中转端 → 管理端：RpcResponse、AgentSessionEvent（带 cid）、AgentSubscriptionLostCtl（带 cid）、AgentStreamFrame（带 cid）

import type { RpcError } from './errors.ts';
import type { ManagerMethod, ManagerParamsOf, RESERVED_CID } from './manager-methods.ts';
import type { Method, ParamsOf } from './methods.ts';
import type { AgentStreamFrame, StreamFrame } from './stream-frames.ts';

export type RpcRequest<M extends Method = Method> = {
  [K in M]: { ch: 'rpc'; id: string; method: K; params: ParamsOf<K> };
}[M];

/** 管理端转给中转端的请求：id 已换成管理端生成的 ID，cid 是发起请求的客户端连接。 */
export type AgentRpcRequest<M extends Method = Method> = RpcRequest<M> & { cid: string };

/** 管理端自己发给中转端的专用方法（p2-manager design.md 决策 9）：cid 固定为保留的 'mgr'。 */
export type AgentMgrRequest<M extends ManagerMethod = ManagerMethod> = {
  [K in M]: { ch: 'rpc'; id: string; method: K; params: ManagerParamsOf<K>; cid: typeof RESERVED_CID };
}[M];

/** 响应只带 result 或 error 两者之一。 */
export type RpcResponse =
  | { ch: 'rpc'; id: string; result: unknown }
  | { ch: 'rpc'; id: string; error: RpcError };

/** seq 是从 1 开始的整数；msg 是 JSON 对象，原样转发。 */
export interface ClientSessionEvent {
  ch: 'session';
  sid: string;
  seq: number;
  msg: Record<string, unknown>;
}

export interface AgentSessionEvent extends ClientSessionEvent {
  cid: string;
}

export interface AgentStatusCtl {
  ch: 'ctl';
  type: 'agent_status';
  online: boolean;
}

export interface ClientGoneCtl {
  ch: 'ctl';
  type: 'client_gone';
  cid: string;
}

/** 管理端通知中转端：这条使用端连接的发送积压过高（paused 为 true），或已降下来（false）。 */
export interface ClientFlowCtl {
  ch: 'ctl';
  type: 'client_flow';
  cid: string;
  paused: boolean;
}

/** 管理端通知使用端：会话 sid 按游标推送时事件被挤出缓冲，订阅已被取消；oldestSeq 是当前保留的最早序号。 */
export interface SubscriptionLostCtl {
  ch: 'ctl';
  type: 'subscription_lost';
  sid: string;
  oldestSeq: number;
}

/** 中转端发给管理端的 subscription_lost，带订阅者的 cid。 */
export interface AgentSubscriptionLostCtl extends SubscriptionLostCtl {
  cid: string;
}

export type ClientInbound = RpcResponse | ClientSessionEvent | AgentStatusCtl | SubscriptionLostCtl; // 客户端收到的 JSON 帧
export type ManagerFromClient = RpcRequest; // 管理端从客户端收到的 JSON 帧
export type ManagerFromAgent = RpcResponse | AgentSessionEvent | AgentSubscriptionLostCtl; // 管理端从中转端收到的 JSON 帧
export type AgentInbound = AgentRpcRequest | AgentMgrRequest | ClientGoneCtl | ClientFlowCtl; // 中转端收到的 JSON 帧

/** 一条收到的 WebSocket 消息。binary 为 true 表示二进制消息。 */
export interface RawMessage {
  data: string | Uint8Array;
  binary: boolean;
}

/**
 * 解码结果：
 * - ok：合法帧，额外字段已去掉。原样保留不校验内容的有：会话事件的 msg、UserMessage 内部、响应的 result 和 error.data；
 *   result 要由客户端用 parseResult 按方法校验，这些内容都按不可信数据对待；
 * - drop：丢弃，不做任何动作，连接保持（不是 JSON、不是对象、二进制、缺少可用的 id 等）；
 * - reply：带合法 id 的非法 RPC 请求，应以 error 回复该 id（BAD_REQUEST 或 UNKNOWN_METHOD），请求不执行；
 * - close：超过帧大小上限，应关闭发送方的连接；
 * - stream：合法的流帧（二进制消息）。是否属于已登记的流由调用方判断。
 * reason 是给日志看的简短说明，不包含帧的内容。
 *
 * 判定顺序和细节：
 * 1. 先查大小：超过上限一律 close，不论是二进制还是文本、能不能解析；
 * 2. binary 为 true 的按流帧解码（管理端⇄中转端带 cid，使用端⇄管理端不带），不合格的 drop；
 *    binary 为 false 而 data 是 Uint8Array 的，按 UTF-8 文本解码，不是合法 UTF-8 的 drop；
 * 3. JSON 嵌套超过 MAX_JSON_DEPTH 层、不是 JSON、不是对象（含 null 和数组）、ch 缺失或不是这条链路接受的通道，drop；
 * 4. 接受请求的一端（管理端收客户端、中转端收管理端）：ch 为 rpc 时，id 不合法 drop；id 合法时，
 *    method 缺失或不是字符串回 BAD_REQUEST，是字符串但不在 METHODS 里（含空串）回 UNKNOWN_METHOD，
 *    中转端收到的请求 cid 缺失或不合法回 BAD_REQUEST，params 不合法（null 也算不合法）回 BAD_REQUEST；
 * 5. 接受响应的一端（管理端收中转端、客户端收管理端）：带 method 的请求形状的帧 drop。
 */
export type DecodeResult<F, S = unknown> =
  | { kind: 'ok'; frame: F }
  | { kind: 'stream'; frame: S }
  | { kind: 'drop'; reason: string }
  | { kind: 'reply'; id: string; error: RpcError }
  | { kind: 'close'; reason: string };

export type { AgentStreamFrame, StreamFrame };

export interface DecodeOptions {
  /** 帧大小上限（字节），默认 MAX_FRAME_BYTES。必须是正整数，否则解码函数抛 RangeError。 */
  maxBytes?: number;
}
