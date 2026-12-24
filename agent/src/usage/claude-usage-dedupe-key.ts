// 摘自 orca src/main/claude-usage/claude-usage-dedupe-key.ts @ cb8c17e9（MIT）
// 改动：原样摘入，下一个提交改写（代码风格）。
/** One key per Claude response, shared by Stats & Usage and the session scanner so both count it once. */
export function buildClaudeUsageDedupeKey(parsed: {
  uuid?: string | null
  requestId?: string | null
  message?: { id?: string | null } | null
}): string | null {
  const messageId = parsed.message?.id?.trim()
  const requestId = parsed.requestId?.trim()
  if (messageId && requestId) {
    return `${messageId}:${requestId}`
  }
  if (messageId) {
    return `msg:${messageId}`
  }
  const uuid = parsed.uuid?.trim()
  if (uuid) {
    return `uuid:${uuid}`
  }
  return null
}
