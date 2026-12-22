// 会话桥接（p1c design.md 决策 5）：把中转端的会话事件翻译成 claude-remote 渲染层认的 ev，把界面的指令映射成 session.* RPC。
//
// - 事件来源：订阅收到的会话事件 msg。SDK 的消息和 stream-json 的行形状相同，中转端合成的 control_request 和 claude 线上的
//   审批请求格式一致，所以沿用原来 runClaude 里"stream-json 消息 → ev"的翻译（EventTranslator）。
// - 新增的 ev：turn（一轮不是这个窗口发起的）、settled（请求被回答或作废）、notice（有消息没显示、有一段输出没收到）、
//   bound（会话开好后告诉界面中转端的 sid，界面存进本机记录）。
// - 一轮结束由桥接合成（TurnTracker）：收到 result、没有待回答的请求、没有在跑的后台任务，安静满 3 秒发 end。
// - 发给界面的每个 ev 都带上它来自的事件序号（lastSeq），界面存进本机记录，接回时从这里订阅。
import { EventEmitter } from 'node:events';
import type { MoorClient } from '../../../packages/client-core/src/index.ts';
import type { EffortLevel, PermissionAnswer, PermissionMode } from '../../../packages/protocol/src/index.ts';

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

/** 请求被回答或作废（来自 moor_request_settled）。byMe：是这个窗口回答的。 */
export interface SettledEv {
  type: 'settled';
  requestId: string;
  outcome: 'answered' | 'cancelled';
  byMe: boolean;
}

/** omitted：有一条消息太大没有显示（moor_event_omitted）；gap：有一段输出没收到（订阅的缺口）。 */
export interface NoticeEv {
  type: 'notice';
  kind: 'omitted' | 'gap';
}

/** 会话开好（或接上已有的会话）后发一次：界面把 sid 存进本机记录。 */
export interface BoundEv {
  type: 'bound';
  sid: string;
  claudeSessionId: string;
}

export type BridgeEv = LegacyEv | TurnEv | SettledEv | NoticeEv | BoundEv;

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

/** 开会话、切换时用的 permissionMode：打开计划模式时为 plan，否则按界面的权限模式。 */
export function permissionModeOf(perm: UiPermMode, plan: boolean): PermissionMode {
  void perm;
  void plan;
  throw new Error('not implemented');
}

// ---------- 卡片的回答 ----------

/** 提问卡片：选了选项是 allow，updatedInput 为原参数加 answers；跳过是 deny。 */
export function askAnswer(input: Record<string, unknown>, answers: Record<string, string> | null, skip: boolean): PermissionAnswer {
  void input;
  void answers;
  void skip;
  throw new Error('not implemented');
}

/** 计划卡片：批准是 allow，updatedPermissions 为一条 setMode（模式取这个对话的基础权限模式）；打回是 deny，message 带意见。 */
export function planAnswer(input: Record<string, unknown>, approve: boolean, feedback: string, basePerm: UiPermMode): PermissionAnswer {
  void input;
  void approve;
  void feedback;
  void basePerm;
  throw new Error('not implemented');
}

/** "本次对话总是允许"要加的规则：Bash 取命令的前两个词（命令里带管道、分号等就只认这一整条），其余工具放行这一类。 */
export function alwaysRule(tool: string, input: Record<string, unknown>): { toolName: string; ruleContent?: string } | null {
  void tool;
  void input;
  throw new Error('not implemented');
}

/** 其他工具的审批：允许、拒绝；总是允许时 updatedPermissions 为一条 addRules 规则。 */
export function permAnswer(tool: string, input: Record<string, unknown>, allow: boolean, always: boolean): PermissionAnswer {
  void tool;
  void input;
  void allow;
  void always;
  throw new Error('not implemented');
}

// ---------- 事件翻译 ----------

/** 一个对话的事件翻译（原 runClaude 的 handleLine）：输入一条会话事件，输出要发给渲染层的 ev。 */
export class EventTranslator {
  /** 这个对话待回答的请求：request_id → 卡片种类、工具名、原参数。 */
  readonly requests = new Map<string, { kind: 'ask' | 'plan' | 'perm'; tool: string; input: Record<string, unknown> }>();
  /** 在跑的后台任务（来自 background_tasks_changed）。 */
  readonly runningTasks = new Set<string>();
  /** claude 自己的对话 ID（system/init 的 session_id）。 */
  claudeSessionId: string | null = null;

  /** explainResultError：一轮以错误结束时，把 claude 的原文换成用户能看懂的说明。 */
  constructor(options: { explainResultError?: (text: string) => string } = {}) {
    void options;
    throw new Error('not implemented');
  }

  translate(msg: Record<string, unknown>): BridgeEv[] {
    void msg;
    throw new Error('not implemented');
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
  constructor(options: { quietMs?: number; onEnd: () => void; onTurn: () => void }) {
    void options;
    throw new Error('not implemented');
  }

  /** 是否在一轮中（从开始到 onEnd）。 */
  get inTurn(): boolean {
    throw new Error('not implemented');
  }

  /** 这个窗口发起了一轮（session.send 之前）。 */
  begin(): void {
    throw new Error('not implemented');
  }

  /** 收到一条会话事件之后调用；pending、tasks 是处理完这条事件后的待回答请求数和在跑的后台任务数。 */
  onEvent(msg: Record<string, unknown>, pending: number, tasks: number): void {
    void msg;
    void pending;
    void tasks;
    throw new Error('not implemented');
  }

  /** 停止或对话被删除：取消计时，不再调回调。 */
  dispose(): void {
    throw new Error('not implemented');
  }
}

// ---------- 桥接 ----------

/** claude:run 的参数：界面发出一条消息。 */
export interface RunArgs {
  /** 本机的对话 ID。 */
  sessionId: string;
  prompt: string;
  /** 本机记下的中转端会话 sid 和收到的最后序号（开过会话的对话）。 */
  moorSid?: string | null;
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

/** 主进程里只有一个：管所有对话的会话、订阅和轮次。 */
export class SessionBridge extends EventEmitter {
  constructor(options: SessionBridgeOptions) {
    super();
    void options;
    throw new Error('not implemented');
  }

  /** 换成新的客户端（登录、退出登录时）。退出登录时取消所有订阅，不停会话。 */
  setClient(client: MoorClient | null): void {
    void client;
    throw new Error('not implemented');
  }

  /** 发一条消息：没有可用的会话先 session.open 并订阅，再 session.send。 */
  run(args: RunArgs): Promise<RunResult> {
    void args;
    throw new Error('not implemented');
  }

  /** 回复中追加一条消息：session.send 到同一个会话。 */
  input(sessionId: string, prompt: string): Promise<void> {
    void sessionId;
    void prompt;
    throw new Error('not implemented');
  }

  /** 停止：session.interrupt 带 stopTasks，返回后发 stopped。 */
  stop(sessionId: string): Promise<void> {
    void sessionId;
    throw new Error('not implemented');
  }

  setModel(sessionId: string, model: string | null): Promise<void> {
    void sessionId;
    void model;
    throw new Error('not implemented');
  }

  setEffort(sessionId: string, effort: EffortLevel | null): Promise<void> {
    void sessionId;
    void effort;
    throw new Error('not implemented');
  }

  /** 切换权限模式或计划模式：session.setPermissionMode；成功后记下新的基础权限模式（批准计划时用）。 */
  setPermissionMode(sessionId: string, perm: UiPermMode, plan: boolean): Promise<void> {
    void sessionId;
    void perm;
    void plan;
    throw new Error('not implemented');
  }

  stopTask(sessionId: string, taskId: string): Promise<void> {
    void sessionId;
    void taskId;
    throw new Error('not implemented');
  }

  answerAsk(sessionId: string, requestId: string, answers: Record<string, string> | null, skip: boolean): Promise<void> {
    void sessionId;
    void requestId;
    void answers;
    void skip;
    throw new Error('not implemented');
  }

  answerPlan(sessionId: string, requestId: string, approve: boolean, feedback: string): Promise<void> {
    void sessionId;
    void requestId;
    void approve;
    void feedback;
    throw new Error('not implemented');
  }

  answerPerm(sessionId: string, requestId: string, allow: boolean, always: boolean): Promise<void> {
    void sessionId;
    void requestId;
    void allow;
    void always;
    throw new Error('not implemented');
  }

  /** 正在一轮中的对话（界面核对"运行中"用）。 */
  alive(): string[] {
    throw new Error('not implemented');
  }

  /** 这个对话的会话 sid 和 claude 的对话 ID（没有会话时为 null）。 */
  sessionOf(sessionId: string): { sid: string; claudeSessionId: string | null } | null {
    void sessionId;
    throw new Error('not implemented');
  }
}
