// 读后台任务的输出：claude 把后台任务的输出写在 VM 上 <临时目录>/claude-<uid>/<目录>/<会话>/tasks/<任务>.output。
// 读取走 exec（p1c design.md 决策 5「tasks:output 仍用 exec 读输出文件」）。脚本单独放这里，
// client/test/vm-scripts/task-output.linux.test.ts 在 Linux 上直接跑它们。
// 从 main.js 的 taskFile / taskOutput 移出（原样摘自 claude-remote src/main.js @ 9a6ab65，MIT）。

export const TASK_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 任务事件里带的输出文件路径（output_file）。 */
const KNOWN_FILE_RE = /^\/[^\0\n]*\/tasks\/[A-Za-z0-9_-]+\.output$/;
/** 最多读输出的最后多少字节。 */
export const TASK_OUTPUT_TAIL = 16000;

export type Exec = (cmd: string) => Promise<{ out: string }>;

export function shQuote(s: string): string {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

/** 按会话和任务编号找输出文件的脚本：找到就打印路径。调用前要先校验 claudeSid 和 taskId。 */
export function findTaskFileScript(claudeSid: string, taskId: string): string {
  const tail = `${claudeSid}/tasks/${taskId}.output`;
  return `for f in "\${TMPDIR:-/tmp}"/claude*/*/${tail} /tmp/claude*/*/${tail}; do [ -f "$f" ] && { echo "$f"; break; }; done; true`;
}

/** 读输出文件的大小和最后 TASK_OUTPUT_TAIL 字节。 */
export function readTaskOutputScript(file: string): string {
  return `f=${shQuote(file)}; wc -c < "$f"; echo ---; tail -c ${TASK_OUTPUT_TAIL} -- "$f"`;
}

export function parseTaskOutput(out: string): { size: number; text: string } {
  const i = out.indexOf('---\n');
  if (i < 0) return { size: 0, text: '' };
  return { size: Number(out.slice(0, i).trim()) || 0, text: out.slice(i + 4) };
}

/** 任务的输出文件：任务事件里带了路径就用它，否则按会话和任务编号去找。 */
export async function taskFile(exec: Exec, claudeSid: string | null | undefined, taskId: string, known: string | null | undefined): Promise<string> {
  if (!TASK_ID_RE.test(taskId || '')) throw new Error('任务编号不合法');
  if (known && KNOWN_FILE_RE.test(known)) return known;
  if (!UUID_RE.test(claudeSid || '')) throw new Error('找不到这个任务的输出');
  const r = await exec(findTaskFileScript(claudeSid as string, taskId));
  const f = r.out.trim().split('\n')[0];
  if (!f) throw new Error('找不到这个任务的输出（可能已被系统清理）');
  return f;
}

export async function readTaskOutput(exec: Exec, file: string): Promise<{ size: number; text: string }> {
  return parseTaskOutput((await exec(readTaskOutputScript(file))).out);
}
