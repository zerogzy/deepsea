// 摘自 orca src/main/claude/sdk-transport/claude-agent-sdk-control-requests.ts @ cb8c17e9（MIT，Copyright (c) 2026 Lovecast Inc.）
// 改动：只保留控制请求的超时处理（runClaudeControl、超时错误、查询已关闭的判断），
// 去掉 provider 诊断、MCP、设置读取等中转端用不到的部分（design.md 决策 8："超时处理照 orca 简化"）。

export const CLAUDE_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** A timeout leaves the request outcome unknown; the CLI may still apply it. */
export class ClaudeControlRequestTimeoutError extends Error {
  readonly subtype: string;
  constructor(subtype: string) {
    super(`claude ${subtype} request timed out`);
    this.name = 'ClaudeControlRequestTimeoutError';
    this.subtype = subtype;
  }
}

// Exact SDK error used to distinguish query closure from CLI rejection.
export const QUERY_CLOSED_MESSAGE = 'Query closed before response received';

export function isClaudeQueryClosed(error: unknown): boolean {
  return error instanceof Error && error.message === QUERY_CLOSED_MESSAGE;
}

// Orca owns the deadline; null disables it. Query closure remains a transport failure.
export function runClaudeControl<T>(
  subtype: string,
  run: () => Promise<T>,
  timeoutMs: number | null = CLAUDE_DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request = Promise.resolve().then(run);
  if (timeoutMs === null) {
    return request;
  }
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ClaudeControlRequestTimeoutError(subtype)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([request, deadline]).finally(() => clearTimeout(timer));
}
