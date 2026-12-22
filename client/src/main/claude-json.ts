// 解析 `claude -p --output-format json` 的输出。原在 setup.js，删 setup.js（p1c design.md 决策 11）时挪到这里。

/** claude -p --output-format json 的结果：一般是一行 JSON；settings.json 里开了 verbose 时是一个数组（含 init、消息等），取里面的 result。 */
export function parseClaudeJson(out: unknown): Record<string, any> {
  const lines = String(out || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') || l.startsWith('['));
  for (let i = lines.length - 1; i >= 0; i--) {
    let j: any;
    try {
      j = JSON.parse(lines[i]!);
    } catch {
      continue;
    }
    if (Array.isArray(j)) j = j.filter((x) => x && x.type === 'result').pop();
    if (j && typeof j === 'object' && (j.type === 'result' || 'result' in j || 'is_error' in j)) return j;
  }
  throw new Error('没有读到 Claude 的结果');
}
