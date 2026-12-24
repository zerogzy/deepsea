// RPC 错误码和错误对象。错误响应里不得出现凭据、堆栈或文件路径。

export const ERROR_CODES = [
  'BAD_REQUEST',
  'UNKNOWN_METHOD',
  'AGENT_OFFLINE',
  'NO_SUCH_SESSION',
  'SESSION_ENDED',
  'STREAM_GAP',
  'EXEC_FAILED',
  'INTERNAL',
  // P1a
  'NO_SUCH_CONVERSATION',
  'NO_SUCH_REQUEST',
  'CONTROL_FAILED',
  // P1b
  'FS_FAILED',
  'CANCELLED',
  // P2：Claude 授权失败，data 见 manager-methods.ts 的 SignInFailedData
  'SIGN_IN_FAILED',
  // P3b：中转端升级失败，data 见 manager-methods.ts 的 UpgradeFailedData
  'UPGRADE_FAILED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface RpcError {
  code: ErrorCode;
  message: string;
  data?: unknown;
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/** 构造错误对象。data 为 undefined 时不带 data 字段。 */
export function rpcError(code: ErrorCode, message: string, data?: unknown): RpcError {
  return data === undefined ? { code, message } : { code, message, data };
}

/** 未预料的异常统一回这个：固定的概括性说明，不带异常内容。 */
export const INTERNAL_ERROR_MESSAGE = 'internal error';

export function internalError(): RpcError {
  return { code: 'INTERNAL', message: INTERNAL_ERROR_MESSAGE };
}
