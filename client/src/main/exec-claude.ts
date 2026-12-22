// 经 exec 在 VM 上跑一次 claude 命令行的功能（p1c design.md 决策 8）：起标题、/context、旁问、模型列表、/status，
// 以及一轮结束后找本轮改过的文件。都不经过会话。
//
// - 提示词、问题、/context 一律走 stdin，不放在命令行上（--tools 这类可变参数会吞掉后面的参数，见 docs/lessons.md）；
// - 模型列表：claude 的输出在 VM 上经 MODELS_FILTER_SCRIPT 过滤，只把 models 和 commands 传回来，账号字段不离开 VM；
// - /status 只跑 claude --version，不跑 claude auth status。
import path from 'node:path';
import { CLAUDE_PATH_PREFIX } from './agent-remote.ts';
import { parseClaudeJson } from './claude-json.ts';

/** AgentRemote 里经 exec 调 claude 用到的三个方法。 */
export interface ExecRemote {
  exec(command: string, stdin?: string): Promise<{ code: number; out: string; err: string }>;
  execStream(command: string, stdin?: string): Promise<ExecStream>;
  toShell(p: string): string;
}

/** execStream 的返回值：'data'（Buffer）、stderr 的 'data'、'close'，close() 结束命令。 */
export interface ExecStream {
  on(event: string, listener: (...args: any[]) => void): unknown;
  readonly stderr: { on(event: string, listener: (...args: any[]) => void): unknown } | null | undefined;
  close(): void;
}

export interface ModelInfo {
  value: string;
  resolved: string;
  name: string;
  description: string;
  efforts: string[];
}

export interface CommandInfo {
  name: string;
  description: string;
  hint: string;
}

export type BtwEvent = { type: 'text'; text: string } | { type: 'done'; isError: boolean; text: string; cost: number } | { type: 'closed'; err: string };

export interface ChangedFile {
  rel: string;
  path: string;
  size: number;
  mtime: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_RE = /^[a-z0-9.\-[\]]+$/i;
const CLAUDE = `${CLAUDE_PATH_PREFIX}; claude`;

export function shQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

const cdTo = (r: ExecRemote, wd: string): string => `cd ${shQuote(r.toShell(wd))}`;

/** 起标题：Claude Code 无界面模式不会自动起标题，用 Haiku 根据第一轮内容起一个（不保存记录）。 */
export async function genTitle(r: ExecRemote, o: { wd: string; user: string; reply: string }): Promise<string> {
  const prompt = `给下面这段对话起一个简短的中文标题（不超过 14 个字，不要标点和引号），只输出标题本身。\n\n用户：${String(o.user || '').slice(0, 600)}\n\n助手：${String(o.reply || '').slice(0, 600)}`;
  const res = await r.exec(`${cdTo(r, o.wd)} && ${CLAUDE} -p --no-session-persistence --model haiku --output-format json`, prompt);
  let j: Record<string, any>;
  try {
    j = parseClaudeJson(res.out);
  } catch {
    throw new Error('起标题失败');
  }
  const title = String(j.result || '')
    .split('\n')[0]!
    .replace(/^["'“”《]+|["'“”》。.]+$/g, '')
    .trim()
    .slice(0, 30);
  if (j.is_error || !title) throw new Error('起标题失败');
  return title;
}

/** /context：读取会话但不写入（--no-session-persistence），对话里不会多一条记录。 */
export async function readContext(r: ExecRemote, o: { wd: string; claudeId: string }): Promise<{ text: string }> {
  if (!UUID_RE.test(o.claudeId || '')) throw new Error('这个对话还没有开始');
  const res = await r.exec(`${cdTo(r, o.wd)} && ${CLAUDE} -p --no-session-persistence --output-format json --resume ${shQuote(o.claudeId)}`, '/context');
  let j: Record<string, any>;
  try {
    j = parseClaudeJson(res.out);
  } catch {
    throw new Error((res.err || res.out || '读取失败').slice(-300));
  }
  if (j.is_error) throw new Error(String(j.result || '读取失败').slice(0, 300));
  return { text: String(j.result || '') };
}

const BTW_PROMPT = '这是用户在对话进行中插问的一个旁支问题。只根据已有的对话内容和你的知识简短回答，不要调用任何工具，也不要继续之前的任务。';

/**
 * 旁问（/btw）：从这个会话分叉一份（--fork-session）且不保存（--no-session-persistence），不能用任何工具，
 * 不会动文件，也不会出现在原对话里。问题走 stdin。
 */
export async function startBtw(
  r: ExecRemote,
  o: { wd: string; claudeId: string | null; started: boolean; question: string; model: string | null },
  onEvent: (e: BtwEvent) => void,
): Promise<{ close(): void }> {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--no-session-persistence', '--tools', '', '--append-system-prompt', BTW_PROMPT];
  if (o.started && UUID_RE.test(o.claudeId || '')) args.push('--resume', o.claudeId as string, '--fork-session');
  if (o.model && o.model !== 'default' && MODEL_RE.test(o.model)) args.push('--model', o.model);
  const ch = await r.execStream(`${cdTo(r, o.wd)}; ${CLAUDE_PATH_PREFIX}; exec claude ${args.map(shQuote).join(' ')}`, String(o.question || ''));
  let buf = '';
  let got = false;
  let answer = '';
  ch.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let d: any;
      try {
        d = JSON.parse(line);
      } catch {
        continue;
      }
      if (d === null || typeof d !== 'object') continue;
      const e = d.type === 'stream_event' && d.event;
      if (e && e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
        got = true;
        answer += String(e.delta.text ?? '');
        onEvent({ type: 'text', text: String(e.delta.text ?? '') });
      } else if (d.type === 'assistant' && !got && d.message && Array.isArray(d.message.content)) {
        // 没收到逐字的流（有时会这样）：从完整的消息里把文字拿出来
        const t = d.message.content
          .filter((c: any) => c && c.type === 'text' && c.text)
          .map((c: any) => c.text)
          .join('\n\n');
        if (t) {
          got = true;
          answer += t;
          onEvent({ type: 'text', text: t });
        }
      } else if (d.type === 'result') {
        // done 带完整的回答（界面用它替换逐字拼起来的文字）
        let text = got ? answer : String(d.result || '');
        // 结束了却一个字都没有：说清楚原因，不留空白
        if (!got && !text.trim()) text = `Claude 没有给出文字回答${d.subtype && d.subtype !== 'success' ? `（${d.subtype}）` : ''}。可能是它想调用工具（旁问里不能用工具），换个问法再试，或者直接在对话里问`;
        onEvent({ type: 'done', isError: !!d.is_error, text, cost: Number(d.total_cost_usd) || 0 });
      }
    }
  });
  let errText = '';
  ch.stderr?.on('data', (x: Buffer | string) => {
    errText += typeof x === 'string' ? x : x.toString('utf8');
  });
  ch.on('close', () => onEvent({ type: 'closed', err: errText.trim().slice(-300) }));
  return { close: () => ch.close() };
}

/**
 * 模型列表的 VM 端过滤（python）：从 stdin 读 claude 的 stream-json 输出，找到 initialize 的成功响应，
 * 只打印 {"models":[...],"commands":[...]}（各项只留界面用到的字段），以 0 退出。账号等其他字段不打印。
 * 没有成功响应时 stdout 为空、以 3 退出。不打印输入内容（出错也不带回溯），stderr 里不会有账号。
 */
export const MODELS_FILTER_SCRIPT = String.raw`
import json, sys
def pick(d, keys):
    return {k: d[k] for k in keys if k in d}
found = None
try:
    # 按 UTF-8 读字节：stdin 的编码随 locale（LANG=C 时是 ASCII），按它解码会出错或变成乱码
    for raw in sys.stdin.buffer:
        line = raw.decode('utf-8', 'replace').strip()
        if not line.startswith('{'): continue
        try: d = json.loads(line)
        except Exception: continue
        if not isinstance(d, dict) or d.get('type') != 'control_response': continue
        r = d.get('response')
        if not isinstance(r, dict) or r.get('subtype') != 'success': continue
        res = r.get('response')
        if not isinstance(res, dict) or not isinstance(res.get('models'), list): continue
        found = res
        break
except Exception:
    found = None
if found is None:
    sys.exit(3)
models = [pick(m, ['value', 'resolvedModel', 'displayName', 'description', 'supportsEffort', 'supportedEffortLevels']) for m in found['models'] if isinstance(m, dict)]
commands = [pick(c, ['name', 'description', 'argumentHint']) for c in (found.get('commands') or []) if isinstance(c, dict)]
sys.stdout.write(json.dumps({'models': models, 'commands': commands}) + '\n')
`;

/** VM 上找一个能用的 python 解释器，存进 $__p（和 history.js 的 PY 一样）。 */
export const FIND_PY = 'for __p in python3 python py; do "$__p" -c "import sys" >/dev/null 2>&1 && break; __p=; done; [ -n "$__p" ] || { echo "python3: command not found" >&2; exit 127; }';

const str = (x: unknown): string => (typeof x === 'string' ? x : '');

/** 可选的模型和斜杠命令：向 VM 上的 claude 发一个 initialize（不调用模型、不耗额度），输出在 VM 上过滤掉账号。 */
export async function listModels(r: ExecRemote): Promise<{ models: ModelInfo[]; commands: CommandInfo[] }> {
  const req = JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n';
  const claude = `${CLAUDE} -p --no-session-persistence --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio 2>/dev/null`;
  const res = await r.exec(`cd ~ && ${FIND_PY}; ${claude} | "$__p" -c ${shQuote(MODELS_FILTER_SCRIPT)}`, req);
  if (res.code === 127) throw new Error('VM 上没有 python3，取不到模型列表');
  let j: any;
  try {
    j = JSON.parse(res.out.trim());
  } catch {
    throw new Error('VM 上的 Claude Code 没有返回模型列表（版本可能太旧）');
  }
  if (!j || !Array.isArray(j.models)) throw new Error('VM 上的 Claude Code 没有返回模型列表（版本可能太旧）');
  return {
    models: j.models
      .filter((x: any) => x && typeof x.value === 'string')
      .map((x: any) => ({
        value: x.value,
        resolved: str(x.resolvedModel),
        name: str(x.displayName) || x.value,
        description: str(x.description),
        efforts: x.supportsEffort && Array.isArray(x.supportedEffortLevels) ? x.supportedEffortLevels.filter((e: unknown) => typeof e === 'string') : [],
      })),
    commands: (Array.isArray(j.commands) ? j.commands : [])
      .filter((c: any) => c && typeof c.name === 'string' && c.name && !c.name.startsWith('__'))
      .map((c: any) => ({ name: c.name, description: str(c.description), hint: str(c.argumentHint) })),
  };
}

/** /status：只取 claude 的版本（不跑 claude auth status，账号不离开 VM）。 */
export async function claudeVersion(r: ExecRemote): Promise<string> {
  const res = await r.exec(`${CLAUDE} --version 2>/dev/null`);
  const v = res.out.trim().split('\n').pop() || '';
  if (!v) throw new Error('读不到 VM 上 Claude Code 的版本');
  return v;
}

/**
 * 本轮开始后工作目录里新建、修改过的文件（排除隐藏目录、上传目录和依赖缓存）。
 * Linux（GNU find）和 macOS（BSD find）写法不同；两边都支持 -mmin，先按分钟粗筛，再按精确时间过滤。
 */
export async function changedFiles(r: ExecRemote, wd: string, sinceSec: number): Promise<ChangedFile[]> {
  const mins = Math.max(1, Math.ceil((Date.now() / 1000 - sinceSec) / 60) + 1);
  // 整个目录直接跳过（不进去遍历）：隐藏目录、上传目录、依赖缓存，以及工作目录是家目录时的 Library（macOS）/ AppData（Windows）
  const prune = `\\( -path '*/.*' -o -path ./uploads -o -path ./Library -o -path ./AppData -o -name node_modules -o -name __pycache__ -o -name venv -o -name site-packages \\) -prune -o`;
  const gnu = `find . -maxdepth 6 ${prune} -type f -mmin -${mins} -printf '%T@\\t%s\\t%P\\n'`;
  const bsd = `find . -maxdepth 6 ${prune} -type f -mmin -${mins} -exec stat -f '%m%t%z%t%N' {} +`;
  const cmd = `${cdTo(r, wd)} && if find --version >/dev/null 2>&1; then ${gnu}; else ${bsd}; fi 2>/dev/null | sort -rn | head -n 400`;
  const res = await r.exec(cmd);
  return res.out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [mtime, size, rel0] = line.split('\t');
      const rel = String(rel0 || '').replace(/^\.\//, '');
      return { rel, path: path.posix.join(wd, rel), size: Number(size), mtime: Number(mtime) * 1000 };
    })
    .filter((f) => f.rel && f.mtime >= (sinceSec - 1) * 1000)
    .sort((a, b) => b.mtime - a.mtime);
}
