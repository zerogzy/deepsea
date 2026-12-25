// RPC 方法：参数和结果的类型。P0 的方法见 p0-relay-poc，P1a 增加的见 p1a-session-interaction design.md 决策 8，
// P1b 增加的见 p1b-files-and-streams design.md 决策 2、7、13。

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
  // P1a
  'session.answer',
  'session.setModel',
  'session.setEffort',
  'session.setPermissionMode',
  'session.stopTask',
  // P1b
  'exec.stream',
  'fs.download',
  'fs.upload',
  'fs.list',
  'fs.stat',
  'fs.mkdir',
  'fs.rename',
  'fs.remove',
  'fs.realpath',
  // P1c
  'session.pendingRequests',
] as const;

/** 打开流的方法（规格 stream-channel「用 RPC 打开流」）。参数里的 streamId 是 1 到 MAX_STREAM_ID 的整数。 */
export const STREAM_METHODS = ['exec.stream', 'fs.download', 'fs.upload'] as const;
export type StreamMethod = (typeof STREAM_METHODS)[number];

export function isStreamMethod(value: unknown): value is StreamMethod {
  return typeof value === 'string' && (STREAM_METHODS as readonly string[]).includes(value);
}

/** 文件操作路径按 UTF-8 的字节上限。路径还必须非空、不含 NUL。 */
export const FS_PATH_MAX_BYTES = 4096;
/** fs.list 最多返回的条目数，超过时 truncated 为 true。 */
export const FS_LIST_MAX_ENTRIES = 10000;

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

/** 会话状态。dormant：claude 进程已被空闲回收，下一条消息时以 resume 接上（规格 session-idle-reclaim）。 */
export type SessionState = 'idle' | 'running' | 'dormant' | 'ended';

/** 权限模式的取值（规格 agent-session「按会话选择权限模式」）。session.open 不带时中转端显式用 'auto'。 */
export const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'auto';

/** effort 的取值（规格 session-control「切换 effort」）。 */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** session.open 的 appendSystemPrompt 按 UTF-8 最多多少字节（p1c design.md 决策 6、7）。 */
export const MAX_APPEND_SYSTEM_PROMPT_BYTES = 32768;
/** session.open 的 disabledSkills、disabledMcpServers 各自最多多少项。 */
export const MAX_DISABLED_ENTRIES = 256;
/** 要禁用的 Skill 名和 MCP 服务器名最长多少个字符。 */
export const MAX_DISABLED_NAME_LENGTH = 128;
/** 要禁用的 Skill 名：字母、数字和 . _ : -，首字符是字母或数字（另有 MAX_DISABLED_NAME_LENGTH）。 */
export const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** session.stopTask 的 taskId 最长多少个字符。 */
export const MAX_TASK_ID_LENGTH = 256;

/**
 * 审批和提问的回答（规格 session-approval「回答请求」），格式和 claude stream-json 线上的审批回答相同。
 * - allow：updatedInput 是对象，不给时中转端按原来的工具参数交给 claude；updatedPermissions 每项是带字符串 type 的对象，原样交给 claude；
 * - deny：message 必填，interrupt 可选。
 * 多余的字段在校验时去掉（updatedInput 和 updatedPermissions 每项内部的字段原样保留）。
 */
export type PermissionAnswer =
  | {
      behavior: 'allow';
      updatedInput?: Record<string, unknown>;
      updatedPermissions?: Array<{ type: string; [key: string]: unknown }>;
    }
  | { behavior: 'deny'; message: string; interrupt?: boolean };

/** session.list 的一项。 */
export interface SessionInfo {
  sid: string;
  state: SessionState;
  lastSeq: number;
  /** Claude 自己的对话 ID（UUID）。 */
  claudeSessionId: string;
  /** 待回答的审批和提问请求数。 */
  pending: number;
  // P1c（p1c design.md 决策 7）
  /** 工作目录（绝对路径）。 */
  cwd: string;
  /** 会话当前的模型和 effort；没有设置或已恢复默认时为 null。 */
  model: string | null;
  effort: EffortLevel | null;
  permissionMode: PermissionMode;
  /** 在跑的后台任务数（ambient 的不算）。 */
  backgroundTasks: number;
}

/** 文件条目的类型：按条目本身判断（fs.list 不跟随符号链接，fs.stat 跟随）。 */
export type FsEntryType = 'file' | 'dir' | 'symlink' | 'other';

export interface FsStat {
  type: FsEntryType;
  size: number;
  /** 取整的毫秒时间戳。 */
  mtimeMs: number;
  atimeMs: number;
}

export interface FsEntry extends FsStat {
  name: string;
}

/** FS_FAILED 错误 data.reason 的取值（规格 agent-files「文件操作失败时的错误」）。 */
export const FS_FAIL_REASONS = ['not_found', 'exists', 'not_dir', 'is_dir', 'not_empty', 'permission', 'no_space', 'other'] as const;
export type FsFailReason = (typeof FS_FAIL_REASONS)[number];

/** FS_FAILED 错误的 data。 */
export interface FsFailedData {
  reason: FsFailReason;
}

/** 各打开流的方法在成功时 END 的载荷（design.md 决策 2）。 */
export interface StreamEndSpec {
  'exec.stream': { exitCode: number | null; signal: string | null; timedOut: boolean };
  'fs.download': { bytes: number };
  'fs.upload': { bytes: number };
}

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
 * - session.open 和 session.list 的 params 可以省略，省略等同于 {}；
 * - session.open 的 resume 是 UUID，permissionMode 取 PERMISSION_MODES，effort 取 EFFORT_LEVELS；
 *   P1c：appendSystemPrompt 不含 NUL、按 UTF-8 不超过 MAX_APPEND_SYSTEM_PROMPT_BYTES；disabledSkills 每项匹配
 *   SKILL_NAME_PATTERN，disabledMcpServers 每项非空、不含控制字符且 normalizeMcpServerName 不为 null，两者每项最长
 *   MAX_DISABLED_NAME_LENGTH、最多 MAX_DISABLED_ENTRIES 项；forkAt 是 UUID，只能和 resume 一起出现；
 * - requestId 和 sid 一样是 ID（MAX_ID_LENGTH、ID_PATTERN）；setModel 的 model 和 open 的一样，不带表示恢复默认；
 *   setEffort 的 effort 取 EFFORT_LEVELS 或 null（恢复默认）；taskId 是非空、不含 NUL、最长 MAX_TASK_ID_LENGTH 的字符串。
 * - P1b：streamId 是 1 到 MAX_STREAM_ID 的整数；文件路径（path、from、to）非空、不含 NUL、按 UTF-8 不超过 FS_PATH_MAX_BYTES 字节；
 *   exec.stream 的 command、cwd、stdin、timeoutMs 规则同 exec，但不给 timeoutMs 表示不超时；
 *   overwrite、recursive 是布尔值，不给按 false。
 * 参数对象里多余的字段在校验时被去掉（UserMessage 内部的字段除外，原样保留）。
 */
export interface MethodSpec {
  'session.open': {
    params: {
      cwd?: string;
      model?: string;
      permissionMode?: PermissionMode;
      effort?: EffortLevel;
      resume?: string;
      /** 附在默认系统提示后面（p1c 规格 agent-session「附加系统提示」）；空字符串等同于不带。 */
      appendSystemPrompt?: string;
      /** 这个会话禁用的 Skill（「按对话禁用 Skill」）。 */
      disabledSkills?: string[];
      /** 这个会话禁用的 MCP 服务器，规范化前的名字（「按对话禁用 MCP 服务器」）。 */
      disabledMcpServers?: string[];
      /** 分叉点：resume 对话里一条消息的 uuid，只能和 resume 一起出现（「分叉对话」）。 */
      forkAt?: string;
    };
    /** attached：resume 的对话已经有一个未结束的会话，返回的是那个会话（规格 agent-session「同一个对话同时只有一个会话」）。 */
    result: { sid: string; claudeSessionId: string; attached: boolean };
  };
  'session.send': { params: { sid: string; message: UserMessage }; result: Record<string, never> };
  /** stopTasks：为 true 时中断之后再逐个停掉在跑的后台任务（p1c 规格 agent-session「停止时一并停掉后台任务」），不带为 false。 */
  'session.interrupt': { params: { sid: string; stopTasks?: boolean }; result: Record<string, never> };
  'session.close': { params: { sid: string }; result: Record<string, never> };
  'session.list': {
    params: Record<string, never>;
    result: { sessions: SessionInfo[] };
  };
  'session.subscribe': { params: { sid: string; afterSeq: number }; result: Record<string, never> };
  exec: {
    params: { command: string; stdin?: string; cwd?: string; timeoutMs?: number };
    result: ExecResult;
  };
  'session.answer': { params: { sid: string; requestId: string; response: PermissionAnswer }; result: Record<string, never> };
  'session.setModel': { params: { sid: string; model?: string }; result: Record<string, never> };
  'session.setEffort': { params: { sid: string; effort: EffortLevel | null }; result: Record<string, never> };
  'session.setPermissionMode': { params: { sid: string; mode: PermissionMode }; result: Record<string, never> };
  'session.stopTask': { params: { sid: string; taskId: string }; result: Record<string, never> };
  // P1b
  'exec.stream': {
    params: { streamId: number; command: string; stdin?: string; cwd?: string; timeoutMs?: number };
    result: Record<string, never>;
  };
  'fs.download': { params: { streamId: number; path: string }; result: { size: number; mtimeMs: number } };
  'fs.upload': { params: { streamId: number; path: string; overwrite?: boolean }; result: Record<string, never> };
  /** omitted：名字不是合法 UTF-8 而没有列出的条目数。 */
  'fs.list': { params: { path: string }; result: { entries: FsEntry[]; truncated: boolean; omitted: number } };
  'fs.stat': { params: { path: string }; result: FsStat };
  'fs.mkdir': { params: { path: string; recursive?: boolean }; result: Record<string, never> };
  'fs.rename': { params: { from: string; to: string; overwrite?: boolean }; result: Record<string, never> };
  'fs.remove': { params: { path: string; recursive?: boolean }; result: Record<string, never> };
  'fs.realpath': { params: { path: string }; result: { path: string } };
  // P1c
  /** 会话当前每个待回答的请求，按出现先后，和事件流里的 control_request 事件相同（p1c 规格 session-approval「列出待回答的请求」）。 */
  'session.pendingRequests': { params: { sid: string }; result: { requests: ControlRequestEvent[] } };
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
      type: 'deepsea_event_omitted';
      reason: 'too_large';
      /** 原消息编码成 JSON 后按 UTF-8 的字节数。 */
      bytes: number;
    }
  | {
      /** 嵌套过深的消息中转端不编码，算不出字节数，所以不带 bytes。 */
      type: 'deepsea_event_omitted';
      reason: 'too_deep';
    };

/** CONTROL_FAILED 错误的 data（规格 session-control）。 */
export interface ControlFailedData {
  /** timeout：claude 在期限内没有回应；rejected：claude 拒绝；no_process：会话已休眠，没有 claude 进程（stopTask）。 */
  reason: 'timeout' | 'rejected' | 'no_process';
  /**
   * 失败在哪一步（p2-manager design.md 决策 15）：只有 session.interrupt 带。interrupt：中断本身失败；
   * stop_task：中断之后停后台任务失败（stopTasks 为 true 时）。
   */
  step?: 'interrupt' | 'stop_task';
}

/**
 * 中转端追加的会话状态事件（放在会话事件的 msg 里）。中转端自己的事件 type 都以 deepsea_ 开头
 * （例外是按线上格式合成的 control_request）。
 */
export type SessionStateEvent =
  | { type: 'deepsea_session_state'; state: 'ended'; reason: 'closed' | 'claude_exited' }
  | { type: 'deepsea_session_state'; state: 'dormant'; reason: 'idle' | 'unattended' };

/**
 * 中转端按 claude stream-json 线上格式合成的审批请求事件（规格 session-approval）。
 * request_id 由中转端生成（UUID，满足 ID_PATTERN）；permission_suggestions、decision_reason、blocked_path 只在 claude 给出时带。
 */
export interface ControlRequestEvent {
  type: 'control_request';
  request_id: string;
  request: {
    subtype: 'can_use_tool';
    tool_name: string;
    input: Record<string, unknown>;
    tool_use_id: string;
    permission_suggestions?: unknown[];
    decision_reason?: string;
    blocked_path?: string;
  };
}

/** 审批请求被回答或作废时追加的事件，每个请求恰好一条。 */
export interface RequestSettledEvent {
  type: 'deepsea_request_settled';
  request_id: string;
  outcome: 'answered' | 'cancelled';
}
