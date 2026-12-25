// 会话桥接（p1c design.md 决策 5）：把中转端的会话事件翻译成 claude-remote 渲染层认的 ev，把界面的指令映射成 session.* RPC。
//
// - 事件来源：订阅收到的会话事件 msg。SDK 的消息和 stream-json 的行形状相同，中转端合成的 control_request 和 claude 线上的
//   审批请求格式一致，所以沿用原来 runClaude 里"stream-json 消息 → ev"的翻译（EventTranslator）。
// - 新增的 ev：turn（一轮不是这个窗口发起的）、settled（请求被回答或作废）、notice（有消息没显示、有一段输出没收到）、
//   bound（会话开好后告诉界面中转端的 sid，界面存进本机记录）、rebuild（缺口之后按会话记录重建显示）。
// - 启动时 resume 接回本机记着的会话；退出应用只 dispose，不停会话；删除对话用 close。
// - 一轮结束由桥接合成（TurnTracker）：收到 result、没有待回答的请求、没有在跑的后台任务，安静满 3 秒发 end。
// - 发给界面的每个 ev 都带上它来自的事件序号（lastSeq），界面存进本机记录，接回时从这里订阅。
import { EventEmitter } from 'node:events';
import type { DeepSeaClient, Subscription } from '../../../packages/client-core/src/index.ts';
import type { EffortLevel, PermissionAnswer, PermissionMode, SessionInfo } from '../../../packages/protocol/src/index.ts';

// ---------- 渲染层的 ev ----------

/** 原来 runClaude 发给渲染层的 ev（init、text、tool、tool_result、result、ask、perm、plan、task、end……），形状不变。 */
export interface LegacyEv {
  type: string;
  [key: string]: unknown;
}

/** 一轮不是这个窗口发起的：claude 自己开的一轮，或者接回时会话正在进行。渲染层像自己发起时那样建立 live[sid]。 */
export interface TurnEv {
  type: 'turn';
}

/** 请求被回答或作废（来自 deepsea_request_settled）。byMe：是这个窗口回答的。 */
export interface SettledEv {
  type: 'settled';
  requestId: string;
  outcome: 'answered' | 'cancelled';
  byMe: boolean;
}

/**
 * omitted：有一条消息太大没有显示（deepsea_event_omitted）；gap：有一段输出没收到（订阅的缺口）；
 * quota：Claude 的使用额度用完了（rate_limit_event 为 rejected，或 result 是额度用完的报错），不带重置时间。
 */
export interface NoticeEv {
  type: 'notice';
  kind: 'omitted' | 'gap' | 'quota';
}

/** 额度用完时显示的固定提示（规格「不显示 Claude 账号信息和额度」）。 */
export const QUOTA_TEXT = 'Claude 的使用额度已用完，请稍后再试或联系管理员';
/** claude 以额度用完结束一轮时 result 的原文（如 "Claude AI usage limit reached|1797800000"、"You've hit your limit · resets 3pm"）。 */
const QUOTA_ERROR_RE = /usage limit reached|hit your (?:session |weekly |opus |sonnet )?limit|out of extra usage/i;

/** 会话开好（或接上已有的会话）后发一次：界面把 sid 存进本机记录。 */
export interface BoundEv {
  type: 'bound';
  sid: string;
  claudeSessionId: string;
}

/** 收到过缺口的一轮结束了（或缺口出现时不在一轮中）：界面按 VM 上的会话记录重建这个对话的显示。 */
export interface RebuildEv {
  type: 'rebuild';
  claudeSessionId: string | null;
}

export type BridgeEv = LegacyEv | TurnEv | SettledEv | NoticeEv | BoundEv | RebuildEv;

/** resume 的一项：本机记着中转端 sid 的对话。 */
export interface ResumeConv {
  sessionId: string;
  sid: string;
  /** 本机收到的最后序号，从它之后订阅。 */
  lastSeq: number;
  /** 这个对话的基础权限模式（批准计划时切回它）。 */
  perm: UiPermMode;
}

/** 发给渲染层的一条：sessionId 是本机的对话 ID；seq 是这条 ev 来自的会话事件序号（不是来自事件的没有）。 */
export interface BridgeOutput {
  sessionId: string;
  ev: BridgeEv;
  seq?: number;
}

// ---------- 权限模式 ----------

/** 界面上的权限模式：自动、默认、全部放行。 */
export type UiPermMode = 'auto' | 'manual' | 'bypass';

/** 界面的权限模式 → 中转端的 permissionMode（自动 → auto、默认 → default、全部放行 → bypassPermissions）。 */
export const UI_PERMISSION_MODES: Record<UiPermMode, PermissionMode> = {
  auto: 'auto',
  manual: 'default',
  bypass: 'bypassPermissions',
};

function basePermissionMode(perm: UiPermMode): PermissionMode {
  return Object.hasOwn(UI_PERMISSION_MODES, perm) ? UI_PERMISSION_MODES[perm] : 'auto';
}

/** 开会话、切换时用的 permissionMode：打开计划模式时为 plan，否则按界面的权限模式。 */
export function permissionModeOf(perm: UiPermMode, plan: boolean): PermissionMode {
  return plan ? 'plan' : basePermissionMode(perm);
}

// ---------- 卡片的回答 ----------

const ASK_SKIPPED = '用户跳过了这个问题，没有选择。请按你的判断继续，或者用文字说明需要用户决定的事。';
const PERM_DENIED = '用户拒绝了这一步操作。不要重试同样的操作；如果这一步是必须的，停下来向用户说明原因。';
const PLAN_REJECTED = '用户还不想按这个计划执行，想先调整。请停下来等用户说明要怎么改，不要开始执行。';

/** 提问卡片：选了选项是 allow，updatedInput 为原参数加 answers；跳过是 deny。 */
export function askAnswer(input: Record<string, unknown>, answers: Record<string, string> | null, skip: boolean): PermissionAnswer {
  if (skip) return { behavior: 'deny', message: ASK_SKIPPED };
  return { behavior: 'allow', updatedInput: { ...input, answers: answers ?? {} } };
}

/** 计划卡片：批准是 allow，updatedPermissions 为一条 setMode（模式取这个对话的基础权限模式）；打回是 deny，message 带意见。 */
export function planAnswer(input: Record<string, unknown>, approve: boolean, feedback: string, basePerm: UiPermMode): PermissionAnswer {
  if (approve) {
    return { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: basePermissionMode(basePerm), destination: 'session' }] };
  }
  const fb = feedback.trim();
  return { behavior: 'deny', message: fb ? `用户还不想按这个计划执行，修改意见：${fb}\n请按意见修改计划后再给用户确认。` : PLAN_REJECTED };
}

/** "本次对话总是允许"要加的规则：Bash 取命令的前两个词（命令里带管道、分号等就只认这一整条），其余工具放行这一类。 */
export function alwaysRule(tool: string, input: Record<string, unknown>): { toolName: string; ruleContent?: string } | null {
  if (!tool) return null;
  if (tool !== 'Bash') return { toolName: tool };
  const cmd = String(input.command ?? '').trim();
  if (!cmd) return null;
  if (/[;&|`$<>\n(){}]/.test(cmd)) return { toolName: 'Bash', ruleContent: cmd };
  const w = cmd.split(/\s+/);
  return { toolName: 'Bash', ruleContent: w.length > 2 ? `${w[0]} ${w[1]}:*` : cmd };
}

/** 其他工具的审批：允许、拒绝；总是允许时 updatedPermissions 为一条 addRules 规则。 */
export function permAnswer(tool: string, input: Record<string, unknown>, allow: boolean, always: boolean): PermissionAnswer {
  if (!allow) return { behavior: 'deny', message: PERM_DENIED };
  const rule = always ? alwaysRule(tool, input) : null;
  if (rule === null) return { behavior: 'allow', updatedInput: input };
  return { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'addRules', rules: [rule], behavior: 'allow', destination: 'session' }] };
}

// ---------- 事件翻译 ----------

type Obj = Record<string, any>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 工具结果的预览文字（原 main.js 的 previewOf）。 */
export function previewOf(content: unknown): string {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((c: Obj) => (c?.type === 'text' ? String(c.text ?? '') : c?.type === 'image' ? '（这是一张图片，点右上角「预览」查看）' : `[${c?.type}]`))
      .join('\n');
  }
  return text.length > 1500 ? text.slice(0, 1500) + '\n…' : text;
}

/** 中转端每条控制指令等 claude 回应的期限（agent 的 interruptTimeoutMs、DEFAULT_CONTROL_TIMEOUT_MS 默认值）。 */
const AGENT_CONTROL_TIMEOUT_MS = 30_000;
/** 停止请求的期限：中断一条加每个后台任务一条，再留 10 秒网络余量。 */
export function stopTimeoutMs(tasks: number): number {
  return AGENT_CONTROL_TIMEOUT_MS * (1 + Math.max(0, tasks)) + 10_000;
}

/** 停止的结果（p2-manager 决策 17）：没成时 message 是给界面的中文提示，stopped 表示中断已成、已按停止收尾。 */
export type StopOutcome = { ok: true } | { ok: false; message: string; stopped: boolean };

/**
 * 停止失败的错误 → 提示和这一轮怎么办（决策 17 的表）：
 * - ClientError('disconnected')：连接断了，停止没有完成；
 * - ClientError('timeout')：VM 没有回应，停止没有完成；
 * - CONTROL_FAILED、data.step 为 interrupt：这一轮没能中断；
 * - CONTROL_FAILED、data.step 为 stop_task：有后台任务没能停掉（stopped 为 true，中断已成）；
 * - 其他：停止没有完成。
 */
export function stopFailure(err: unknown): { message: string; stopped: boolean } {
  const e = err as { name?: unknown; kind?: unknown; code?: unknown; data?: unknown } | null;
  if (e?.name === 'ClientError') {
    if (e.kind === 'disconnected') return { message: '连接断了，停止没有完成', stopped: false };
    if (e.kind === 'timeout') return { message: 'VM 没有回应，停止没有完成', stopped: false };
  }
  if (e?.code === 'CONTROL_FAILED') {
    const step = (e.data as { step?: unknown } | null | undefined)?.step;
    if (step === 'interrupt') return { message: '这一轮没能中断', stopped: false };
    if (step === 'stop_task') return { message: '有后台任务没能停掉', stopped: true };
  }
  return { message: '停止没有完成', stopped: false };
}

/** 后台任务结束的状态（暂停的任务之后还会接着跑，不算结束）。 */
const TASK_DONE_RE = /^(completed|failed|stopped|killed|cancelled|canceled|error|done)$/i;
const DRAFT_HINT_RE = /"(?:file_path|notebook_path|description|command|pattern|url|query)"\s*:\s*"((?:[^"\\]|\\.){1,160})/;

/** 一个对话的事件翻译（原 runClaude 的 handleLine）：输入一条会话事件，输出要发给渲染层的 ev。 */
export class EventTranslator {
  /** 这个对话待回答的请求：request_id → 卡片种类、工具名、原参数。 */
  readonly requests = new Map<string, { kind: 'ask' | 'plan' | 'perm'; tool: string; input: Record<string, unknown> }>();
  /** 在跑的后台任务（来自 background_tasks_changed）。 */
  readonly runningTasks = new Set<string>();
  /** 后台任务的类型和输出文件（task_* 事件里带的）。 */
  readonly tasks = new Map<string, { type: string | null; outputFile: string | null }>();
  /** claude 自己的对话 ID（system/init 的 session_id）。 */
  claudeSessionId: string | null = null;
  /** 用户点了停止：这一轮以错误结束时不当成出错展示。 */
  stopped = false;

  /**
   * 换了会话（旧会话已结束、开了新会话）：丢掉旧会话待回答的请求和在跑的任务。
   * 中转端重启、claude 退出时不会补发 settled 和空的任务列表，留着的话新会话的每一轮都结束不了（p1c 审查第 2 轮 F1）
   */
  resetSession(): void {
    this.requests.clear();
    this.runningTasks.clear();
    this.tasks.clear();
    this.stopped = false;
  }
  /** 这一轮输出了多少 token（思考用 claude 报的估算，文字和工具参数按字符数 ÷ 4，一条写完换成真实数）。 */
  private tok = { kept: 0, cur: 0, est: false };
  private draft: { name: string; json: string; tail: string; len: number; sent: number; hint: string } | null = null;
  private readonly explain: (text: string) => string;
  private readonly now: () => number;

  /** explainResultError：一轮以错误结束时，把 claude 的原文换成用户能看懂的说明。 */
  constructor(options: { explainResultError?: (text: string) => string; now?: () => number } = {}) {
    this.explain = options.explainResultError ?? ((t) => t);
    this.now = options.now ?? Date.now;
  }

  /** 当前这一轮输出 token 的计数（toks ev 的 n）。 */
  get tokens(): number {
    return Math.round(this.tok.kept + this.tok.cur);
  }

  private countTok(op: 'start' | 'set' | 'add', n: number): void {
    if (op === 'start') {
      this.tok.kept += this.tok.cur;
      this.tok.cur = 0;
    } else if (op === 'set') this.tok.cur = n;
    else this.tok.cur += n;
  }

  translate(msg: Record<string, unknown>): BridgeEv[] {
    const d = msg as Obj;
    const out: BridgeEv[] = [];
    const type = d.type;
    // 中转端自己的事件
    if (type === 'deepsea_request_settled') {
      if (typeof d.request_id === 'string') this.requests.delete(d.request_id);
      return out; // settled 的 byMe 由桥接补上
    }
    if (type === 'deepsea_event_omitted') return [{ type: 'notice', kind: 'omitted' }];
    if (type === 'deepsea_session_state') return out;
    // 子助手（Agent 工具）内部的步骤：挂到派出它的那个工具调用下面
    if (typeof d.parent_tool_use_id === 'string' && d.parent_tool_use_id) {
      const parent = d.parent_tool_use_id;
      const content = isObj(d.message) && Array.isArray(d.message.content) ? (d.message.content as Obj[]) : [];
      if (type === 'assistant') {
        for (const c of content) {
          if (c?.type === 'tool_use') out.push({ type: 'sub', parent, ev: { type: 'tool', id: c.id, name: c.name, input: c.input } });
          else if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) out.push({ type: 'sub', parent, ev: { type: 'text', text: c.text } });
        }
      } else if (type === 'user') {
        for (const c of content) {
          if (c?.type === 'tool_result') out.push({ type: 'sub', parent, ev: { type: 'tool_result', id: c.tool_use_id, isError: !!c.is_error, preview: previewOf(c.content) } });
        }
      }
      return out;
    }
    if (type === 'system' && d.subtype === 'background_tasks_changed') {
      this.runningTasks.clear();
      for (const t of Array.isArray(d.tasks) ? (d.tasks as Obj[]) : []) if (typeof t?.task_id === 'string') this.runningTasks.add(t.task_id);
      return out;
    }
    // 后台任务：后台运行的命令（local_bash）和派出的助手（local_agent）
    if (type === 'system' && typeof d.subtype === 'string' && d.subtype.startsWith('task_')) {
      const st = d.status ?? (isObj(d.patch) ? d.patch.status : undefined);
      if (typeof d.task_id === 'string') {
        const t = this.tasks.get(d.task_id) ?? { type: null, outputFile: null };
        if (typeof d.task_type === 'string') t.type = d.task_type;
        if (typeof d.output_file === 'string') t.outputFile = d.output_file;
        this.tasks.set(d.task_id, t);
        // background_tasks_changed 之外，结束通知到达时也从在跑的里去掉（两者先后不定）
        if (typeof st === 'string' && TASK_DONE_RE.test(st)) this.runningTasks.delete(d.task_id);
      }
      const u = isObj(d.usage) ? d.usage : null;
      out.push({
        type: 'task',
        subtype: d.subtype,
        taskId: d.task_id,
        taskType: d.task_type ?? null,
        toolId: d.tool_use_id ?? null,
        description: d.description ?? null,
        status: st ?? null,
        summary: typeof d.summary === 'string' ? d.summary.slice(0, 4000) : null,
        usage: u ? { tokens: u.total_tokens || 0, tools: u.tool_uses || 0, ms: u.duration_ms || 0 } : null,
      });
      return out;
    }
    // 审批和提问（中转端按线上格式合成）
    if (type === 'control_request' && typeof d.request_id === 'string') {
      const r: Obj = isObj(d.request) ? d.request : {};
      if (r.subtype !== 'can_use_tool') return out;
      const input: Record<string, unknown> = isObj(r.input) ? r.input : {};
      const tool = typeof r.tool_name === 'string' ? r.tool_name : '';
      const toolId = r.tool_use_id ?? null;
      if (tool === 'AskUserQuestion') {
        this.requests.set(d.request_id, { kind: 'ask', tool, input });
        out.push({ type: 'ask', requestId: d.request_id, toolId, questions: Array.isArray(input.questions) ? input.questions : [] });
      } else if (tool === 'ExitPlanMode') {
        this.requests.set(d.request_id, { kind: 'plan', tool, input });
        out.push({ type: 'plan', requestId: d.request_id, toolId, plan: typeof input.plan === 'string' ? input.plan : '' });
      } else {
        this.requests.set(d.request_id, { kind: 'perm', tool, input });
        out.push({ type: 'perm', requestId: d.request_id, toolId, name: tool, input, reason: typeof r.decision_reason === 'string' ? r.decision_reason.slice(0, 500) : '' });
      }
      return out;
    }
    if (type === 'system' && d.subtype === 'init') {
      if (typeof d.session_id === 'string') this.claudeSessionId = d.session_id;
      this.tok = { kept: 0, cur: 0, est: false };
      out.push({
        type: 'init',
        model: d.model,
        claudeId: d.session_id,
        mcp: (Array.isArray(d.mcp_servers) ? d.mcp_servers : []).map((m: Obj) => ({ name: m?.name, status: m?.status })),
        skills: Array.isArray(d.skills) ? d.skills : [],
        plugins: (Array.isArray(d.plugins) ? d.plugins : []).map((p: Obj | string) => (isObj(p) ? p.name : p)),
        slashCommands: (Array.isArray(d.slash_commands) ? d.slash_commands : []).slice(0, 500),
        tools: Array.isArray(d.tools) ? d.tools.length : 0,
        permissionMode: d.permissionMode ?? null,
      });
    } else if (type === 'system' && d.subtype === 'thinking_tokens') {
      // 思考时的实时 token 估算（只给加密内容、没有文字时也有）
      this.tok.est = true;
      this.countTok('add', Number(d.estimated_tokens_delta) || 0);
    } else if (type === 'system' && d.subtype === 'status') {
      out.push({ type: 'status', status: d.status ?? null });
    } else if (type === 'system' && d.subtype === 'compact_boundary') {
      out.push({ type: 'compacted' });
    } else if (type === 'stream_event') {
      this.streamEvent(isObj(d.event) ? d.event : {}, out);
    } else if (type === 'assistant' && isObj(d.message) && Array.isArray(d.message.content)) {
      if (typeof d.uuid === 'string') out.push({ type: 'anchor', uuid: d.uuid });
      for (const c of d.message.content as Obj[]) {
        if (c?.type === 'tool_use') out.push({ type: 'tool', id: c.id, name: c.name, input: c.input });
      }
    } else if (type === 'user' && isObj(d.message) && Array.isArray(d.message.content)) {
      for (const c of d.message.content as Obj[]) {
        if (c?.type !== 'tool_result') continue;
        // 子代理交回结果时带着它实际用的模型（resolvedModel）
        const tr: Obj = isObj(d.tool_use_result) ? d.tool_use_result : {};
        out.push({ type: 'tool_result', id: c.tool_use_id, isError: !!c.is_error, preview: previewOf(c.content), model: tr.resolvedModel ?? null });
      }
    } else if (type === 'rate_limit_event') {
      // 额度（决策 10）：不显示用量和重置时间；额度用完时只发一个固定的提示
      const info: Obj = isObj(d.rate_limit_info) ? d.rate_limit_info : {};
      if (info.status === 'rejected') out.push({ type: 'notice', kind: 'quota' });
    } else if (type === 'result') {
      this.result(d, out);
    }
    return out;
  }

  private streamEvent(e: Obj, out: BridgeEv[]): void {
    const delta: Obj = isObj(e.delta) ? e.delta : {};
    const block: Obj = isObj(e.content_block) ? e.content_block : {};
    if (e.type === 'content_block_delta' && delta.type === 'text_delta') {
      const text = String(delta.text ?? '');
      this.countTok('add', text.length / 4);
      out.push({ type: 'text', text });
    } else if (e.type === 'content_block_delta' && delta.type === 'thinking_delta') {
      const text = String(delta.thinking ?? '');
      if (!this.tok.est) this.countTok('add', text.length / 4);
      if (text) out.push({ type: 'thinkdelta', text });
    } else if (e.type === 'content_block_delta' && delta.type === 'input_json_delta') {
      // claude 正在写一个工具调用的参数：整段写完才出现工具卡片，这之前只报进度，最多每 300 毫秒一次
      const part = String(delta.partial_json ?? '');
      this.countTok('add', part.length / 4);
      const dr = this.draft;
      if (dr) {
        dr.len += part.length;
        if (dr.json.length < 4000) dr.json += part;
        dr.tail = (dr.tail + part).slice(-600);
        const now = this.now();
        if (now - dr.sent > 300) {
          dr.sent = now;
          if (!dr.hint) {
            const m = DRAFT_HINT_RE.exec(dr.json.slice(0, 4000));
            if (m) dr.hint = m[1]!.replace(/\\(.)/g, '$1');
          }
          out.push({ type: 'tooldraft', name: dr.name, chars: dr.len, hint: dr.hint, tail: dr.tail });
        }
      }
    } else if (e.type === 'content_block_start' && block.type === 'tool_use') {
      this.draft = { name: String(block.name ?? ''), json: '', tail: '', len: 0, sent: this.now(), hint: '' };
      out.push({ type: 'tooldraft', name: this.draft.name, chars: 0, hint: '' });
    } else if (e.type === 'content_block_stop') {
      this.draft = null;
    } else if (e.type === 'content_block_start' && block.type === 'thinking') {
      out.push({ type: 'thinking' });
    } else if (e.type === 'message_start') {
      this.countTok('start', 0);
      out.push({ type: 'msgstart' });
    } else if (e.type === 'message_delta' && isObj(e.usage) && e.usage.output_tokens) {
      this.countTok('set', Number(e.usage.output_tokens) || 0);
    }
  }

  private result(d: Obj, out: BridgeEv[]): void {
    // 用量统计：各模型的 token 和 claude 按 API 价格算的金额；turn 是这一轮主模型自己的用量
    const modelUsage: Obj = isObj(d.modelUsage) ? d.modelUsage : {};
    if (Object.keys(modelUsage).length) {
      const mu: Record<string, { in: number; out: number; cr: number; cw: number; cost: number }> = {};
      for (const [id, x] of Object.entries(modelUsage) as Array<[string, Obj]>) {
        const k = typeof x?.canonicalModel === 'string' ? x.canonicalModel : id.replace(/\[.*\]$/, '').replace(/-\d{8}$/, '');
        const m = (mu[k] ??= { in: 0, out: 0, cr: 0, cw: 0, cost: 0 });
        m.in += x?.inputTokens || 0;
        m.out += x?.outputTokens || 0;
        m.cr += x?.cacheReadInputTokens || 0;
        m.cw += x?.cacheCreationInputTokens || 0;
        m.cost += x?.costUSD || 0;
      }
      const tu: Obj = isObj(d.usage) ? d.usage : {};
      out.push({
        type: 'tokens',
        modelUsage: mu,
        turn: (tu.input_tokens || 0) + (tu.cache_read_input_tokens || 0) + (tu.cache_creation_input_tokens || 0) + (tu.output_tokens || 0),
        turnUsage: { in: tu.input_tokens || 0, out: tu.output_tokens || 0, cr: tu.cache_read_input_tokens || 0, cw: tu.cache_creation_input_tokens || 0 },
      });
    }
    // 用户主动停止时 claude 以错误结束，不当成出错展示
    if (this.stopped) return;
    // 上下文用量：最后一次请求的输入（含缓存）+ 输出；上限取模型的 contextWindow
    const u: Obj = isObj(d.usage) ? d.usage : {};
    const it: Obj = Array.isArray(u.iterations) && u.iterations.length ? u.iterations[u.iterations.length - 1] : u;
    const context = (it.input_tokens || 0) + (it.cache_read_input_tokens || 0) + (it.cache_creation_input_tokens || 0) + (it.output_tokens || 0);
    const window = Object.values(modelUsage).reduce((m: number, x: Obj) => Math.max(m, x?.contextWindow || 0), 0);
    out.push({ type: 'usage', context, window, cost: typeof d.total_cost_usd === 'number' ? d.total_cost_usd : 0 });
    const isError = !!d.is_error || (typeof d.subtype === 'string' && d.subtype !== 'success');
    const raw = typeof d.result === 'string' ? d.result : '';
    // 额度用完的报错原文里带重置时间：换成固定的提示，不显示原文
    if (isError && QUOTA_ERROR_RE.test(raw)) {
      out.push({ type: 'notice', kind: 'quota' });
      out.push({ type: 'result', isError, text: QUOTA_TEXT, subtype: d.subtype, durationMs: d.duration_ms });
      return;
    }
    out.push({ type: 'result', isError, text: isError ? this.explain(raw) : raw, subtype: d.subtype, durationMs: d.duration_ms });
  }
}

// ---------- 一轮结束 ----------

/** 一轮结束前要安静多久（决策 5：只用来避免界面闪动）。 */
export const TURN_QUIET_MS = 3000;

/**
 * 一个对话的轮次状态（决策 5「一轮结束」）：
 * - 收到 result 后，待回答的请求和后台任务都为空时开始计时；期间每来一条事件就重新计时；满 quietMs 调 onEnd；
 * - 计时期间看到 system/init，取消计时，这一轮接着算；
 * - onEnd 之后又看到 system/init，先调 onTurn。
 */
export class TurnTracker {
  private active = false;
  private resultSeen = false;
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;
  private readonly quietMs: number;
  private readonly onEnd: () => void;
  private readonly onTurn: () => void;

  constructor(options: { quietMs?: number; onEnd: () => void; onTurn: () => void }) {
    this.quietMs = options.quietMs ?? TURN_QUIET_MS;
    this.onEnd = options.onEnd;
    this.onTurn = options.onTurn;
  }

  /** 是否在一轮中（从开始到 onEnd）。 */
  get inTurn(): boolean {
    return this.active;
  }

  /** 这个窗口发起了一轮，或者往这一轮里追加了消息（session.send 之前）：之前的 result 不再算数。 */
  begin(): void {
    this.active = true;
    this.resultSeen = false;
    this.cancel();
  }

  /**
   * 接回时会话正在进行（不是这个窗口发起的）：开始一轮并调 onTurn。已在一轮中时什么都不做。
   * resultSeen：这一轮的 result 已经收到过（会话空闲、只剩后台任务），之后任务数归零就开始计时。
   */
  resume(options: { resultSeen?: boolean } = {}): void {
    if (this.active || this.disposed) return;
    this.active = true;
    this.resultSeen = options.resultSeen === true;
    this.onTurn();
  }

  /** session.send 失败：这一轮没开始，回到空闲，不调回调。 */
  abort(): void {
    this.active = false;
    this.resultSeen = false;
    this.cancel();
  }

  /** 收到一条会话事件之后调用；pending、tasks 是处理完这条事件后的待回答请求数和在跑的后台任务数。 */
  onEvent(msg: Record<string, unknown>, pending: number, tasks: number): void {
    if (this.disposed) return;
    if (msg.type === 'system' && msg.subtype === 'init') {
      this.cancel();
      this.resultSeen = false;
      if (!this.active) {
        this.active = true;
        this.onTurn();
      }
      return;
    }
    if (!this.active) return;
    if (msg.type === 'result') this.resultSeen = true;
    this.cancel();
    if (this.resultSeen && pending === 0 && tasks === 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.active = false;
        this.resultSeen = false;
        this.onEnd();
      }, this.quietMs);
    }
  }

  /** 立即结束这一轮（会话已经结束、停止时会话不在一轮中）：在一轮中才调 onEnd。 */
  endNow(): void {
    this.cancel();
    if (!this.active) return;
    this.active = false;
    this.resultSeen = false;
    this.onEnd();
  }

  /** 停止或对话被删除：取消计时，不再调回调。 */
  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

// ---------- 桥接 ----------

/** claude:run 的参数：界面发出一条消息。 */
export interface RunArgs {
  /** 本机的对话 ID。 */
  sessionId: string;
  prompt: string;
  /** 本机记下的中转端会话 sid 和收到的最后序号（开过会话的对话）。 */
  deepseaSid?: string | null;
  lastSeq?: number;
  /** 接上：VM 上 claude 的对话 ID（已经开始过的对话，会话已经没了时以它 resume）。 */
  resume?: string | null;
  /** 分叉：从对话 from 的消息 at（uuid）处分出。 */
  fork?: { from: string; at: string } | null;
  /** 工作目录（绝对路径），主进程已经解析好。 */
  cwd: string;
  model?: string | null;
  effort?: EffortLevel | null;
  perm: UiPermMode;
  plan: boolean;
  appendSystemPrompt?: string;
  disabledSkills?: string[];
  disabledMcpServers?: string[];
}

export interface RunResult {
  sid: string;
  claudeSessionId: string;
  /** 这次新开了会话（否则是接着已有的会话发）。 */
  opened: boolean;
}

export interface SessionBridgeOptions {
  /** 把 ev 发给渲染层。 */
  emit: (out: BridgeOutput) => void;
  explainResultError?: (text: string) => string;
  quietMs?: number;
}

/** 输出 token 计数最多多久报一次。 */
const TOKS_INTERVAL_MS = 150;
/** 订阅第一次成功之前最多等多久。 */
const SUBSCRIBE_TIMEOUT_MS = 30_000;

interface Conv {
  readonly sessionId: string;
  sid: string | null;
  claudeSessionId: string | null;
  /** 会话的工作目录（开会话时给的，接上已有会话时取 session.list 的）。 */
  cwd: string | null;
  /** 会话已经结束（deepsea_session_state ended、session.list 里没有）：下次发消息重新开。 */
  ended: boolean;
  sub: Subscription | null;
  readonly translator: EventTranslator;
  readonly tracker: TurnTracker;
  /** 这个对话的基础权限模式（批准计划时切回它）。 */
  perm: UiPermMode;
  /** 这个窗口回答过的请求（deepsea_request_settled 到达时用来区分"已在别处回答"）。 */
  readonly answered: Set<string>;
  /** 已经结束的请求（接回时 session.pendingRequests 的结果晚于 settled 到达，不再发卡片）。 */
  readonly settled: Set<string>;
  /** 收到过缺口：这一轮结束后发 rebuild。 */
  gap: boolean;
  /**
   * 接回时 session.list 报的后台任务数：接回前的任务列表不会补发，翻译器不知道在跑的任务，
   * 收到下一条 background_tasks_changed（带完整列表）之前用它算任务数。
   */
  tasksHint: number | null;
  toksTimer: NodeJS.Timeout | null;
  toksSent: number;
}

/** 错误表示会话在中转端已经没了。 */
function isSessionGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'NO_SUCH_SESSION' || code === 'SESSION_ENDED';
}

function sameSid(a: Subscription | null, sid: string): boolean {
  return a !== null && a.sid === sid;
}

/** 主进程里只有一个：管所有对话的会话、订阅和轮次。 */
export class SessionBridge extends EventEmitter {
  private client: DeepSeaClient | null = null;
  private readonly convs = new Map<string, Conv>();
  private readonly options: SessionBridgeOptions;

  constructor(options: SessionBridgeOptions) {
    super();
    this.options = options;
  }

  /** 换成新的客户端（登录、退出登录时）。退出登录时取消所有订阅，不停会话。 */
  setClient(client: DeepSeaClient | null): void {
    if (client === this.client) return;
    for (const conv of this.convs.values()) this.drop(conv);
    this.convs.clear();
    this.client = client;
  }

  /** 退出应用：取消所有订阅和计时器，不发任何 RPC（不 interrupt、不 close，会话在 VM 里接着跑）。 */
  dispose(): void {
    for (const conv of this.convs.values()) this.drop(conv);
    this.convs.clear();
    this.client = null;
  }

  /**
   * 启动接回（决策 5「启动和接回」）：调一次 session.list；
   * - 列表里有且未结束的：在跑、有待回答的请求或有后台任务的先发 turn，再从 lastSeq 之后订阅；
   *   有待回答的请求的再调 session.pendingRequests 发卡片，和补发来的按 request_id 去重；
   * - 列表里没有或已结束的放进 cleared（主进程清掉本机记的 sid），不订阅。
   * 一个对话接回失败不影响其他对话。
   */
  async resume(convs: ResumeConv[]): Promise<{ cleared: string[] }> {
    const client = this.need();
    const { sessions } = await client.call('session.list', {});
    const cleared: string[] = [];
    await Promise.all(
      convs.map(async (rc) => {
        const info = sessions.find((s) => s.sid === rc.sid);
        if (info === undefined || info.state === 'ended') {
          cleared.push(rc.sid);
          // 桥接里还记着这个会话（中转端重启过）：一并复位，否则下次发消息仍发到已经没了的 sid
          const known = this.convs.get(rc.sessionId);
          if (known !== undefined && known.sid === rc.sid) this.endConv(known);
          return;
        }
        const conv = this.conv(rc.sessionId);
        this.bindSid(conv, info.sid);
        conv.claudeSessionId = info.claudeSessionId;
        conv.cwd = info.cwd;
        conv.ended = false;
        conv.perm = rc.perm;
        conv.tasksHint = info.backgroundTasks > 0 ?info.backgroundTasks : null;
        // 只剩后台任务（这一轮的 result 已经在关掉应用前收到，不会再补发）：当作已见过 result，任务数归零后照常收尾
        if (info.state === 'running' || info.pending > 0 || info.backgroundTasks > 0) conv.tracker.resume({ resultSeen: info.state !== 'running' && info.pending === 0 });
        try {
          await this.subscribe(conv, info.sid, Math.min(rc.lastSeq, info.lastSeq));
          if (info.pending > 0) {
            const { requests } = await client.call('session.pendingRequests', { sid: info.sid });
            if (conv.sub === null) return; // 期间会话结束或对话被删
            for (const req of requests) this.onEvent(conv, undefined, req as unknown as Record<string, unknown>);
          }
        } catch {
          // 订阅失败：下次发消息时按 run 的规则重新接上
          conv.tracker.abort();
        }
      }),
    );
    return { cleared };
  }

  /** 忘掉这个对话的绑定（取消订阅、计时器），不发 RPC。返回它原来接着的会话 sid。 */
  forget(sessionId: string): string | null {
    const conv = this.convs.get(sessionId);
    if (conv === undefined) return null;
    this.drop(conv);
    this.convs.delete(sessionId);
    return conv.sid;
  }

  /** 删除对话：会话在中转端还在时 session.close（不在就跳过），取消订阅，忘掉这个对话。 */
  async close(sessionId: string, sid?: string | null): Promise<void> {
    const conv = this.convs.get(sessionId);
    const target = conv?.sid ?? sid ?? null;
    if (conv !== undefined) {
      this.drop(conv);
      this.convs.delete(sessionId);
    }
    if (target === null) return;
    const client = this.need();
    if ((await this.liveSession(target)) === null) return;
    try {
      await client.call('session.close', { sid: target });
    } catch (err) {
      // 查完列表到 close 之间会话结束了：当作已经关掉
      const code = (err as { code?: unknown }).code;
      if (code !== 'NO_SUCH_SESSION' && code !== 'SESSION_ENDED') throw err;
    }
  }

  private rebuild(conv: Conv): void {
    conv.gap = false;
    this.send(conv, { type: 'rebuild', claudeSessionId: conv.translator.claudeSessionId ?? conv.claudeSessionId });
  }

  private need(): DeepSeaClient {
    if (this.client === null) throw new Error('还没有登录');
    return this.client;
  }

  private send(conv: Conv, ev: BridgeEv, seq?: number): void {
    this.options.emit(seq === undefined ? { sessionId: conv.sessionId, ev } : { sessionId: conv.sessionId, ev, seq });
  }

  private conv(sessionId: string): Conv {
    let conv = this.convs.get(sessionId);
    if (conv === undefined) {
      const c: Conv = {
        sessionId,
        sid: null,
        claudeSessionId: null,
        cwd: null,
        ended: false,
        sub: null,
        translator: new EventTranslator(this.options.explainResultError ? { explainResultError: this.options.explainResultError } : {}),
        tracker: new TurnTracker({
          ...(this.options.quietMs === undefined ? {} : { quietMs: this.options.quietMs }),
          onEnd: () => {
            this.flushToks(c);
            c.translator.stopped = false;
            this.send(c, { type: 'end' });
            if (c.gap) this.rebuild(c);
          },
          onTurn: () => this.send(c, { type: 'turn' }),
        }),
        perm: 'auto',
        answered: new Set(),
        settled: new Set(),
        gap: false,
        tasksHint: null,
        toksTimer: null,
        toksSent: -1,
      };
      conv = c;
      this.convs.set(sessionId, conv);
    }
    return conv;
  }

  private drop(conv: Conv): void {
    conv.sub?.close();
    conv.sub = null;
    conv.tracker.dispose();
    if (conv.toksTimer !== null) clearTimeout(conv.toksTimer);
    conv.toksTimer = null;
  }

  /** 输出 token 计数：最多每 TOKS_INTERVAL_MS 报一次，最后一次一定报出。 */
  private scheduleToks(conv: Conv): void {
    if (conv.toksTimer !== null) return;
    conv.toksTimer = setTimeout(() => {
      conv.toksTimer = null;
      this.flushToks(conv);
    }, TOKS_INTERVAL_MS);
  }

  private flushToks(conv: Conv): void {
    if (conv.toksTimer !== null) clearTimeout(conv.toksTimer);
    conv.toksTimer = null;
    const n = conv.translator.tokens;
    if (n === conv.toksSent) return;
    conv.toksSent = n;
    this.send(conv, { type: 'toks', n });
  }

  private onEvent(conv: Conv, seq: number | undefined, msg: Record<string, unknown>): void {
    const t = conv.translator;
    // 接回时同一个请求可能从补发和 session.pendingRequests 各来一次：按 request_id 只发一张卡片；已经结束的不再发
    if (msg.type === 'control_request' && typeof msg.request_id === 'string' && (t.requests.has(msg.request_id) || conv.settled.has(msg.request_id))) return;
    const before = t.tokens;
    const evs = t.translate(msg);
    if (msg.type === 'deepsea_request_settled' && typeof msg.request_id === 'string') {
      conv.settled.add(msg.request_id);
      const outcome = msg.outcome === 'cancelled' ? 'cancelled' : 'answered';
      const byMe = conv.answered.delete(msg.request_id) && outcome === 'answered';
      evs.push({ type: 'settled', requestId: msg.request_id, outcome, byMe });
    }
    if (msg.type === 'deepsea_session_state' && msg.state === 'ended') conv.ended = true;
    if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') conv.tasksHint = null;
    // turn 要在这条事件的 ev（比如 init）之前发
    conv.tracker.onEvent(msg, t.requests.size, conv.tasksHint ?? t.runningTasks.size);
    for (const ev of evs) this.send(conv, ev, seq);
    if (t.tokens !== before) this.scheduleToks(conv);
    // claude 退出或会话被关掉：这一轮不会再有 result，立即收尾
    if (conv.ended) this.endConv(conv);
  }

  /**
   * 会话在中转端已经没了（ended 事件、中转端重启后订阅回 NO_SUCH_SESSION、session.list 里没有）：
   * 记为已结束、取消订阅、正在一轮中的立即收尾；下次发消息按 run 的规则重新开。
   */
  private endConv(conv: Conv): void {
    conv.ended = true;
    conv.sub?.close();
    conv.sub = null;
    conv.tracker.endNow();
  }

  /** 对话接到会话 sid 上。换了会话时，旧会话的请求、任务、提示值都不算数（p1c 审查第 2 轮 F1）。 */
  private bindSid(conv: Conv, sid: string): void {
    if (conv.sid !== sid) {
      conv.translator.resetSession();
      conv.tasksHint = null;
      conv.settled.clear();
    }
    conv.sid = sid;
  }

  /** 订阅会话的事件，等到第一次订阅成功。 */
  private async subscribe(conv: Conv, sid: string, afterSeq: number): Promise<void> {
    if (sameSid(conv.sub, sid)) return;
    conv.sub?.close();
    const sub = this.need().subscribe(sid, afterSeq, {
      onEvent: (seq, msg) => {
        if (conv.sub === sub) this.onEvent(conv, seq, msg);
      },
      onGap: () => {
        if (conv.sub !== sub) return;
        this.send(conv, { type: 'notice', kind: 'gap' });
        // 这一轮结束后按会话记录重建；不在一轮中时现在就重建
        if (conv.tracker.inTurn) conv.gap = true;
        else this.rebuild(conv);
      },
      // 中转端重启后会话没了：client-core 重新订阅时回 NO_SUCH_SESSION，不复位的话之后每次发消息都会失败
      onError: (error) => {
        if (conv.sub === sub && isSessionGone(error)) this.endConv(conv);
      },
    });
    conv.sub = sub;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        sub.ready,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('订阅会话超时')), SUBSCRIBE_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      sub.close();
      if (conv.sub === sub) conv.sub = null;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 会话 sid 在中转端是否还在、没结束；在的话返回它的信息。 */
  private async liveSession(sid: string): Promise<SessionInfo | null> {
    const { sessions } = await this.need().call('session.list', {});
    const info = sessions.find((s) => s.sid === sid);
    return info !== undefined && info.state !== 'ended' ? info : null;
  }

  /**
   * 发一条消息：没有可用的会话先 session.open 并订阅，再 session.send。
   * send 回会话已经没了（中转端重启后订阅的错误还没到）：复位后重新开一次再发。
   */
  async run(args: RunArgs): Promise<RunResult> {
    try {
      return await this.runOnce(args);
    } catch (err) {
      const conv = this.convs.get(args.sessionId);
      if (conv === undefined || !isSessionGone(err)) throw err;
      this.endConv(conv);
      return await this.runOnce({ ...args, deepseaSid: null });
    }
  }

  private async runOnce(args: RunArgs): Promise<RunResult> {
    const client = this.need();
    const conv = this.conv(args.sessionId);
    conv.perm = args.perm;
    let opened = false;
    if (conv.sid === null || conv.ended || conv.sub === null) {
      // 本机记着的会话还在就接着用，否则开新的
      const known = conv.sid !== null && !conv.ended ? conv.sid : (args.deepseaSid ?? null);
      const info = known !== null ? await this.liveSession(known) : null;
      if (info !== null) {
        this.bindSid(conv, info.sid);
        conv.claudeSessionId = info.claudeSessionId;
        conv.cwd = info.cwd;
        conv.ended = false;
        await this.subscribe(conv, info.sid, Math.min(args.lastSeq ?? info.lastSeq, info.lastSeq));
      } else {
        await this.open(conv, args);
        opened = true;
      }
    }
    const sid = conv.sid as string;
    conv.translator.stopped = false;
    conv.tracker.begin();
    try {
      await client.call('session.send', { sid, message: { type: 'user', message: { role: 'user', content: args.prompt } } });
    } catch (err) {
      conv.tracker.abort();
      throw err;
    }
    return { sid, claudeSessionId: conv.claudeSessionId ?? '', opened };
  }

  private async open(conv: Conv, args: RunArgs): Promise<void> {
    const client = this.need();
    const params: Record<string, unknown> = { cwd: args.cwd, permissionMode: permissionModeOf(args.perm, args.plan) };
    if (args.model) params.model = args.model;
    if (args.effort) params.effort = args.effort;
    if (args.fork) {
      params.resume = args.fork.from;
      params.forkAt = args.fork.at;
    } else if (args.resume) params.resume = args.resume;
    if (args.appendSystemPrompt) params.appendSystemPrompt = args.appendSystemPrompt;
    if (args.disabledSkills?.length) params.disabledSkills = args.disabledSkills;
    if (args.disabledMcpServers?.length) params.disabledMcpServers = args.disabledMcpServers;
    const r = await client.call('session.open', params as never);
    this.bindSid(conv, r.sid);
    conv.claudeSessionId = r.claudeSessionId;
    conv.cwd = args.cwd;
    conv.ended = false;
    conv.answered.clear();
    this.send(conv, { type: 'bound', sid: r.sid, claudeSessionId: r.claudeSessionId });
    // 接上的是已有的会话（attached）：只要之后的事件，之前的界面上已经有了
    let afterSeq = 0;
    if (r.attached) afterSeq = (await this.liveSession(r.sid))?.lastSeq ?? 0;
    await this.subscribe(conv, r.sid, afterSeq);
  }

  private session(sessionId: string): { client: DeepSeaClient; conv: Conv; sid: string } | null {
    const conv = this.convs.get(sessionId);
    if (conv === undefined || conv.sid === null || conv.ended) return null;
    return { client: this.need(), conv, sid: conv.sid };
  }

  private requireSession(sessionId: string): { client: DeepSeaClient; conv: Conv; sid: string } {
    const s = this.session(sessionId);
    if (s === null) throw new Error('这个对话还没有开始，或者会话已经结束');
    return s;
  }

  /** 回复中追加一条消息：session.send 到同一个会话。 */
  async input(sessionId: string, prompt: string): Promise<void> {
    const { client, conv, sid } = this.requireSession(sessionId);
    conv.tracker.begin();
    try {
      await client.call('session.send', { sid, message: { type: 'user', message: { role: 'user', content: prompt } } });
    } catch (err) {
      conv.tracker.abort();
      throw err;
    }
  }

  /**
   * 停止：session.interrupt 带 stopTasks，返回后发 stopped。会话不在一轮中时直接收尾。
   * 没成时按 stopFailure 返回提示（p2-manager 决策 17）：stopped 为 true（CONTROL_FAILED、step 为 stop_task）时
   * 中断已成，照样发 stopped 收尾；其余这一轮照常进行。
   */
  async stop(sessionId: string): Promise<StopOutcome> {
    const s = this.session(sessionId);
    if (s === null || !s.conv.tracker.inTurn) {
      // 主进程这边没有这一轮了（会话已结束、刚启动还没发出去）：让界面强制收尾
      const conv = this.convs.get(sessionId);
      if (conv !== undefined) conv.tracker.abort();
      this.options.emit({ sessionId, ev: { type: 'forceEnd' } });
      return { ok: true };
    }
    s.conv.translator.stopped = true;
    try {
      // 中转端先中断、再逐个停后台任务，每条控制指令最多等 claude 30 秒：按任务数放宽这次请求的期限，
      // 免得中转端还在停、这边先超时报「停止没有完成」（p1c 审查第 3 轮 G2）
      const tasks = s.conv.tasksHint ?? s.conv.translator.runningTasks.size;
      await s.client.call('session.interrupt', { sid: s.sid, stopTasks: true }, { timeoutMs: stopTimeoutMs(tasks) });
    } catch (err) {
      // 会话在中转端已经没了：这一轮也随之结束，按已停止收尾（p1c 审查第 2 轮 F2）
      if (isSessionGone(err)) {
        this.send(s.conv, { type: 'stopped' });
        this.endConv(s.conv);
        return { ok: true };
      }
      const f = stopFailure(err);
      if (f.stopped) {
        // 中断已成、只是有后台任务没停掉：按已停止收尾
        this.send(s.conv, { type: 'stopped' });
        return { ok: false, message: f.message, stopped: true };
      }
      // 停止没成：这一轮照常进行，之后的出错结果照常显示
      s.conv.translator.stopped = false;
      return { ok: false, message: f.message, stopped: false };
    }
    this.send(s.conv, { type: 'stopped' });
    return { ok: true };
  }

  async setModel(sessionId: string, model: string | null): Promise<void> {
    const s = this.session(sessionId);
    if (s === null) return; // 还没开会话：下次开会话时带上
    await s.client.call('session.setModel', model ? { sid: s.sid, model } : { sid: s.sid });
  }

  async setEffort(sessionId: string, effort: EffortLevel | null): Promise<void> {
    const s = this.session(sessionId);
    if (s === null) return;
    await s.client.call('session.setEffort', { sid: s.sid, effort });
  }

  /** 切换权限模式或计划模式：session.setPermissionMode；成功后记下新的基础权限模式（批准计划时用）。 */
  async setPermissionMode(sessionId: string, perm: UiPermMode, plan: boolean): Promise<void> {
    const s = this.session(sessionId);
    if (s !== null) await s.client.call('session.setPermissionMode', { sid: s.sid, mode: permissionModeOf(perm, plan) });
    this.conv(sessionId).perm = perm;
  }

  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const { client, sid } = this.requireSession(sessionId);
    await client.call('session.stopTask', { sid, taskId });
  }

  private async answer(sessionId: string, requestId: string, kind: 'ask' | 'plan' | 'perm', make: (req: { tool: string; input: Record<string, unknown> }, conv: Conv) => PermissionAnswer): Promise<void> {
    const { client, conv, sid } = this.requireSession(sessionId);
    const req = conv.translator.requests.get(requestId);
    if (req === undefined || req.kind !== kind) throw new Error('这个请求已经失效（已经回答过或者作废了）');
    const response = make(req, conv);
    // settled 可能比 RPC 的响应先到：先记下是这个窗口回答的
    conv.answered.add(requestId);
    try {
      await client.call('session.answer', { sid, requestId, response });
    } catch (err) {
      conv.answered.delete(requestId);
      throw err;
    }
  }

  answerAsk(sessionId: string, requestId: string, answers: Record<string, string> | null, skip: boolean): Promise<void> {
    return this.answer(sessionId, requestId, 'ask', (req) => askAnswer(req.input, answers, skip));
  }

  answerPlan(sessionId: string, requestId: string, approve: boolean, feedback: string): Promise<void> {
    return this.answer(sessionId, requestId, 'plan', (req, conv) => planAnswer(req.input, approve, feedback, conv.perm));
  }

  answerPerm(sessionId: string, requestId: string, allow: boolean, always: boolean): Promise<void> {
    return this.answer(sessionId, requestId, 'perm', (req) => permAnswer(req.tool, req.input, allow, always));
  }

  /** 正在一轮中的对话（界面核对"运行中"用）。 */
  alive(): string[] {
    return [...this.convs.values()].filter((c) => c.tracker.inTurn).map((c) => c.sessionId);
  }

  /** 对话所在会话的工作目录；还没有会话时为 null。 */
  cwdOf(sessionId: string): string | null {
    return this.convs.get(sessionId)?.cwd ?? null;
  }

  /** 这个对话的会话 sid 和 claude 的对话 ID（没有会话时为 null）。 */
  sessionOf(sessionId: string): { sid: string; claudeSessionId: string | null } | null {
    const conv = this.convs.get(sessionId);
    if (conv === undefined || conv.sid === null) return null;
    return { sid: conv.sid, claudeSessionId: conv.translator.claudeSessionId ?? conv.claudeSessionId };
  }

  /** 后台任务的输出文件（任务事件里带的）。 */
  taskOutputFile(sessionId: string, taskId: string): string | null {
    return this.convs.get(sessionId)?.translator.tasks.get(taskId)?.outputFile ?? null;
  }
}
