// MCP 服务器名的规范化（p1c design.md 决策 6）：中转端把要禁用的服务器禁成 mcp__<规范化后的名字>。

/**
 * 按 claude 给 MCP 工具起名的规则规范化服务器名：字母、数字、_、- 以外的字符都换成 _。
 * 结果以 _ 开头或结尾、或含 __ 时返回 null（__ 会被 claude 当成服务器名和工具名之间的分隔），调用方按 BAD_REQUEST 处理。
 */
export function normalizeMcpServerName(name: string): string | null {
  const normalized = name.replace(/[^A-Za-z0-9_-]/g, '_');
  if (normalized.startsWith('_') || normalized.endsWith('_') || normalized.includes('__')) return null;
  return normalized;
}
