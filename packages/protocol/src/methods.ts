// P0 的 RPC 方法：参数和结果的类型。

/** 单帧大小上限（字节，按 UTF-8 计），默认 16 MiB。管理端接收用它；中转端和使用端接收转发帧用 FORWARDED_FRAME_MAX_BYTES。传输层（ws 的 maxPayload）必须和本端解码用的上限相同，否则超大消息在解码前已整条缓存进内存。 */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * 管理端转发时换 ID、加 cid 让帧增大的余量，1 KiB 足够放 cid 和两个最长 ID 的差。
 * 只覆盖这两处变化：重新编码还会改变非规范写法（如 1e20 展开成 21 位），所以管理端必须按实际编码结果检查大小，不能按余量估算。
 */
export const FORWARD_MARGIN_BYTES = 1024;

/**
 * 中转端和使用端接收管理端转发来的帧时用的上限（解码和 ws 的 maxPayload）。
 * 管理端接收用 MAX_FRAME_BYTES；使用端和中转端发出的帧不超过 MAX_FRAME_BYTES。
 */
export const FORWARDED_FRAME_MAX_BYTES = MAX_FRAME_BYTES + FORWARD_MARGIN_BYTES;

/** JSON 嵌套深度（对象和数组）上限，超过的帧丢弃。原样转发的内容重新编码时，耗时随深度平方增长。 */
export const MAX_JSON_DEPTH = 64;

/** 请求 ID、会话 ID、连接 ID 的最大长度（字符）。三者都是非空字符串，只能由 ID_PATTERN 里的字符组成。 */
export const MAX_ID_LENGTH = 128;

/** ID 允许的字符：字母、数字和 . _ -，首字符必须是字母或数字。不含换行、控制字符和路径分隔符；即便如此 ID 也不得直接拼进文件路径，按 ID 查表用 Map。 */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const EXEC_DEFAULT_TIMEOUT_MS = 60_000;
export const EXEC_MAX_TIMEOUT_MS = 600_000;
/** exec 的 stdout、stderr 各自的上限（字节）。 */
export const EXEC_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const METHODS = [
  'session.open',
  'session.send',
  'session.interrupt',
  'session.close',
  'session.list',
  'session.subscribe',
  'exec',
] as const;

export type Method = (typeof METHODS)[number];

export function isMethod(value: unknown): value is Method {
  return typeof value === 'string' && (METHODS as readonly string[]).includes(value);
}

/**
 * 用户消息，格式与 claude stream-json 输入中的 user 消息相同。
 * 必须有 type 'user'、message.role 'user'，content 是字符串或内容块数组（每块是带字符串 type 的对象）。
 * 其余字段原样保留，不删除。
 */
export interface UserMessage {
  type: 'user';
  message: {
    role: 'user';
    content: string | Array<{ type: string; [key: string]: unknown }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type SessionState = 'idle' | 'running' | 'ended';

export interface ExecResult {
  /** 被信号结束时为 null。 */
  exitCode: number | null;
  /** 信号名，如 'SIGKILL'；正常退出时为 null。 */
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

/**
 * 各方法的参数和结果。
 * - 参数里的 sid 是非空字符串，最长 MAX_ID_LENGTH；
 * - afterSeq 是不小于 0 的整数；lastSeq 是不小于 0 的整数（会话还没有事件时为 0）；
 * - exec 的 command、cwd 和 session.open 的 cwd、model 是非空字符串，且不含 NUL 字符（stdin 不限）；
 * - timeoutMs 是 1 到 EXEC_MAX_TIMEOUT_MS 的整数；
 * - session.open 和 session.list 的 params 可以省略，省略等同于 {}。
 * 参数对象里多余的字段在校验时被去掉（UserMessage 内部的字段除外，原样保留）。
 */
export interface MethodSpec {
  'session.open': { params: { cwd?: string; model?: string }; result: { sid: string } };
  'session.send': { params: { sid: string; message: UserMessage }; result: Record<string, never> };
  'session.interrupt': { params: { sid: string }; result: Record<string, never> };
  'session.close': { params: { sid: string }; result: Record<string, never> };
  'session.list': {
    params: Record<string, never>;
    result: { sessions: Array<{ sid: string; state: SessionState; lastSeq: number }> };
  };
  'session.subscribe': { params: { sid: string; afterSeq: number }; result: Record<string, never> };
  exec: {
    params: { command: string; stdin?: string; cwd?: string; timeoutMs?: number };
    result: ExecResult;
  };
}

export type ParamsOf<M extends Method> = MethodSpec[M]['params'];
export type ResultOf<M extends Method> = MethodSpec[M]['result'];

/** STREAM_GAP 错误的 data。 */
export interface StreamGapData {
  oldestSeq: number;
}

/** claude 的消息超过帧上限或嵌套过深时，中转端发出的占位事件（放在会话事件的 msg 里），序号照常占用。 */
export type EventOmittedEvent =
  | {
      type: 'moor_event_omitted';
      reason: 'too_large';
      /** 原消息编码成 JSON 后按 UTF-8 的字节数。 */
      bytes: number;
    }
  | {
      /** 嵌套过深的消息中转端不编码，算不出字节数，所以不带 bytes。 */
      type: 'moor_event_omitted';
      reason: 'too_deep';
    };

/** 中转端追加的会话状态事件（放在会话事件的 msg 里）。中转端自己的事件 type 都以 moor_ 开头。 */
export interface SessionStateEvent {
  type: 'moor_session_state';
  state: 'ended';
  reason: string;
}
