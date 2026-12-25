// chat 的待回答请求（p1a design.md 决策 10「待回答的请求」，约定见 main.ts 文件头）。
//
// 中转端发来的 control_request 按收到的顺序排队，队首请求的提示打印之后输入的下一行就是它的回答（哪一行算，由 main.ts 判断）：
// - 审批：y 允许，n 拒绝（message 为 "denied by user"）；
// - 计划（ExitPlanMode）：y 允许，n 拒绝（message 为 "plan rejected by user"）；
// - 提问（AskUserQuestion）：逐题读一行。输入编号就选那个选项的 label，多选题用逗号分隔几个编号，
//   其他内容当作自己写的回答；全部题目读完后以 {...input, answers: {题目: 回答}} 允许。
// 别处回答或作废了的请求（deepsea_request_settled）移出队列。
//
// 显示的内容都来自 claude，可能被提示注入：写进 `deepsea:` 行的按 cleanLine 过滤；计划正文和参数 JSON 是多行的，
// 每行缩进两格，免得某一行伪造成 `deepsea:` 提示。参数完整显示、不截短（用户要看全才能决定），末尾再打一次审批提示，
// 保证最后一行一定是真的；JSON 里 JSON.stringify 不转义的 DEL、C1 和不可见的字符（sanitize.ts 的 INVISIBLE），以及字符串里
// 连续超过 8 个的空白字符（含盲文空白 U+2800、组合符号、未分配的码位）写成 \uXXXX，免得借终端折行伪造顶格的提示（p1a design.md 决策 10）。
import type { PermissionAnswer } from '@deepsea/protocol';
import { INVISIBLE, cleanLine, cleanText } from './sanitize.ts';

/** JSON.stringify 不转义的 DEL 和 C1 控制字符。 */
// eslint-disable-next-line no-control-regex
const DEL_C1 = /[\u007f-\u009f]/g;
/** JSON 的字符串字面量（键和值）。 */
const JSON_STRING = /"(?:[^"\\]|\\.)*"/g;
/**
 * 字符串里连续超过 8 个的空白字符。盲文空白 U+2800、组合符号和未分配的码位（不少终端显示成空白）夹在中间会把串断开，
 * 也算进来；私用区不算（图标字体的图标在那里，看得见）。
 */
const LONG_SPACE = /[\s\u2800\p{M}\p{Cn}]{9,}/gu;

/** 写成 \uXXXX（补充平面的字符写成两个代理项）。 */
function escape(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) out += `\\u${text.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return out;
}

/** 参数的 JSON：缩进格式，不可见字符和字符串里的长串空白写成转义，结果仍能按 JSON 解析回原值。 */
function inputJson(input: Record<string, unknown>): string {
  const json = JSON.stringify(input, null, 2) ?? '{}';
  return json
    .replace(DEL_C1, escape)
    .replace(INVISIBLE, escape)
    .replace(JSON_STRING, (str) => str.replace(LONG_SPACE, escape));
}

interface Question {
  question: string;
  multiSelect: boolean;
  labels: string[];
  descriptions: string[];
}

interface Pending {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  /** 提问的题目；不是提问时为 undefined。 */
  questions: Question[] | undefined;
  answers: Record<string, string>;
  /** 正在问第几题。 */
  index: number;
}

export type Feed =
  /** 这个请求答完了，用 response 回答它。 */
  | { kind: 'answer'; requestId: string; response: PermissionAnswer }
  /** 还在同一个请求里（下一题，或者输入不对要重答）：打印 lines。 */
  | { kind: 'more'; lines: string[] };

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** 从 AskUserQuestion 的 input 里取题目；格式不对的返回 undefined，按普通审批处理。 */
function parseQuestions(input: Record<string, unknown>): Question[] | undefined {
  const qs = input['questions'];
  if (!Array.isArray(qs) || qs.length === 0) return undefined;
  const out: Question[] = [];
  for (const q of qs) {
    if (q === null || typeof q !== 'object') return undefined;
    const o = q as Record<string, unknown>;
    const options = Array.isArray(o['options']) ? (o['options'] as unknown[]) : [];
    out.push({
      question: str(o['question']),
      multiSelect: o['multiSelect'] === true,
      labels: options.map((x) => str((x as Record<string, unknown> | null)?.['label'])),
      descriptions: options.map((x) => str((x as Record<string, unknown> | null)?.['description'])),
    });
  }
  return out;
}

export class RequestQueue {
  private readonly queue: Pending[] = [];
  /** 已经答完、回答还在发送的请求：发送失败时放回队首重答。 */
  private readonly inflight = new Map<string, Pending>();

  get size(): number {
    return this.queue.length;
  }

  has(requestId: string): boolean {
    return this.queue.some((p) => p.id === requestId) || this.inflight.has(requestId);
  }

  /** 队首请求的 ID。 */
  get headId(): string | undefined {
    return this.queue[0]?.id;
  }

  /** 回答已经送到。 */
  answered(requestId: string): void {
    this.inflight.delete(requestId);
  }

  /** 回答没送到：放回队首，从头重答。请求已经在别处结束（被 remove）时返回 false。 */
  restore(requestId: string): boolean {
    const p = this.inflight.get(requestId);
    if (p === undefined) return false;
    this.inflight.delete(requestId);
    p.answers = {};
    p.index = 0;
    this.queue.unshift(p);
    return true;
  }

  /** 收到一个 control_request 事件。格式不对的忽略，返回 false。新请求排到队首时返回 true。 */
  add(msg: Record<string, unknown>): boolean {
    const id = msg['request_id'];
    const req = msg['request'] as Record<string, unknown> | undefined;
    if (typeof id !== 'string' || req === undefined || req === null || req['subtype'] !== 'can_use_tool') return false;
    if (this.has(id)) return false;
    const tool = str(req['tool_name']);
    const input = req['input'] !== null && typeof req['input'] === 'object' ? (req['input'] as Record<string, unknown>) : {};
    this.queue.push({
      id,
      tool,
      input,
      questions: tool === 'AskUserQuestion' ? parseQuestions(input) : undefined,
      answers: {},
      index: 0,
    });
    return this.queue.length === 1;
  }

  /** 请求在别处结束：移出队列。返回 {removed, wasHead}。 */
  remove(requestId: string): { removed: boolean; wasHead: boolean } {
    this.inflight.delete(requestId);
    const i = this.queue.findIndex((p) => p.id === requestId);
    if (i < 0) return { removed: false, wasHead: false };
    this.queue.splice(i, 1);
    return { removed: true, wasHead: i === 0 };
  }

  clear(): void {
    this.queue.length = 0;
    this.inflight.clear();
  }

  /** 队首请求现在要打印的内容（每项一行，不带 "deepsea: " 的由调用方原样写）。队列空时为空数组。 */
  prompt(): string[] {
    const p = this.queue[0];
    if (p === undefined) return [];
    if (p.questions !== undefined) return questionLines(p.questions[p.index]!);
    if (p.tool === 'ExitPlanMode') {
      const plan = cleanText(str(p.input['plan']));
      return [...plan.split('\n').map((l) => `  ${l}`), 'deepsea: approve plan? [y/n]'];
    }
    const ask = `deepsea: allow ${cleanLine(p.tool)}? [y/n]`;
    return [ask, ...inputJson(p.input).split('\n').map((l) => `  ${l}`), ask];
  }

  /** 用一行输入回答队首请求。队列空时不该调用。 */
  feed(line: string): Feed {
    const p = this.queue[0]!;
    const text = line.trim();
    if (p.questions === undefined) {
      if (text !== 'y' && text !== 'n') return { kind: 'more', lines: ['deepsea: please answer y or n', ...this.prompt()] };
      this.queue.shift();
      this.inflight.set(p.id, p);
      if (text === 'y') return { kind: 'answer', requestId: p.id, response: { behavior: 'allow' } };
      const message = p.tool === 'ExitPlanMode' ? 'plan rejected by user' : 'denied by user';
      return { kind: 'answer', requestId: p.id, response: { behavior: 'deny', message } };
    }
    const q = p.questions[p.index]!;
    p.answers[q.question] = answerOf(q, text);
    p.index++;
    if (p.index < p.questions.length) return { kind: 'more', lines: this.prompt() };
    this.queue.shift();
    this.inflight.set(p.id, p);
    return { kind: 'answer', requestId: p.id, response: { behavior: 'allow', updatedInput: { ...p.input, answers: p.answers } } };
  }
}

function questionLines(q: Question): string[] {
  const lines = [`deepsea: ${cleanLine(q.question)}${q.multiSelect ? ' (numbers separated by commas)' : ''}`];
  q.labels.forEach((label, i) => {
    const d = q.descriptions[i];
    lines.push(`deepsea:   ${i + 1}. ${cleanLine(label)}${d ? ` - ${cleanLine(d)}` : ''}`);
  });
  return lines;
}

/** 编号选对应的 label；多选题逗号分隔的几个编号用 ", " 连接；其他内容原样作为回答。 */
function answerOf(q: Question, text: string): string {
  const parts = q.multiSelect ? text.split(',').map((s) => s.trim()) : [text];
  const picked: string[] = [];
  for (const s of parts) {
    if (!/^[1-9][0-9]*$/.test(s)) return text;
    const label = q.labels[Number(s) - 1];
    if (label === undefined) return text;
    picked.push(label);
  }
  return picked.join(', ');
}
