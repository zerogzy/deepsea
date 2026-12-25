// 中转端会话（规格 agent-session；p0-relay-poc design.md 决策 8，p1a-session-interaction design.md 决策 1–3）。
// 行为说明见 agent.ts 文件头。
//
// 会话 ID（sid）由中转端随机生成；Claude 对话 ID（claudeSessionId）是 claude 自己的对话 ID：
// 新对话由中转端生成 UUID，以 sessionId 选项交给 claude；接上旧对话时就是 resume 的值，以 resume 选项交给 claude。
// 同一个 claudeSessionId 同时最多一个未结束的会话（两个进程同时写同一个会话记录会把它写坏）。
//
// 每个会话有一个 SessionEvents（编号、缓冲、订阅者），在会话的整个生命里不变；会话当前的 claude 进程是一个
// ClaudeRun：一个用户消息队列、一次 query()、一个读循环，读循环把 SDK 吐出的每条消息交给 SessionEvents。
// 会话状态（p1a design.md 决策 4）：
//   - 有进程时，pendingTurns > 0 为 running，否则 idle（p1c design.md 决策 6「轮次判定」）：进程是否在一轮中
//     （inTurn）在 send 和观察到 system/init 时置为 true，观察到 result 时置为 false（中断那一轮也以 result 结束）。
//     一轮进行中再发的消息由 claude 合进当前这一轮、只有一个 result，所以不能按 send 计数；result 之后 claude 又
//     发出 system/init 是 claude 自己开了新的一轮（例如后台任务完成后）。回收中积下的消息另算；
//   - 空闲满时长，或者只在等回答、没人订阅满等待上限时回收：结束进程，转为 dormant，追加休眠事件。
//     回收中仍显示原来的状态；回收中收到的消息等旧进程退出后交给新进程。dormant 的会话收到消息时以
//     resume 启动新进程，沿用会话当前的设置（决策 5），事件序号接着编；
//   - 不是回收引起的读循环结束（正常或抛错）后为 ended，追加结束事件。原因按谁先发起：调用过 close 的记
//     'closed'，否则记 'claude_exited'（p0 design.md 决策 8：关闭时读循环抛错也按正常关闭处理）。
// 已结束的会话最多保留 MAX_ENDED_SESSIONS 个（design.md 决策 9「资源的最小防护」）：再有会话结束时，
// 释放结束得最早的那个（连同事件缓冲和订阅），之后它不在 session.list 里，所有方法回 NO_SUCH_SESSION。
//
// 审批和提问（design.md 决策 6）：canUseTool 被调用时登记一个待回答的请求，发布合成的 control_request 事件；
// session.answer 回答它。请求在 claude 撤回（signal）、会话关闭、claude 退出时作废。每个请求只结束一次：
// 先从登记表删掉、再发 deepsea_request_settled，后到的回答和重复的作废都找不到它。作废发生在结束事件之前。
// 日志只记 sid、请求 ID、工具名和结果，不记工具参数和回答内容。
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSessionInfo, getSessionMessages, query } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, Options, PermissionResult, Query, SDKUserMessage, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { DEFAULT_PERMISSION_MODE, normalizeMcpServerName, PERMISSION_MODES, rpcError } from '@deepsea/protocol';
import type {
  AgentSessionEvent,
  AgentSubscriptionLostCtl,
  ControlFailedData,
  ControlRequestEvent,
  EffortLevel,
  ParamsOf,
  PermissionMode,
  RequestSettledEvent,
  ResultOf,
  SessionState,
  SessionStateEvent,
} from '@deepsea/protocol';
import type { AgentLogger } from './connection.ts';
import { RpcFailure } from './connection.ts';
import { SessionEvents, toEventMsg } from './events.ts';
import type { EventMsg } from './events.ts';
import type { FlowControl } from './flow-control.ts';
import { ClaudeControlRequestTimeoutError, isClaudeQueryClosed, runClaudeControl } from './sdk/control.ts';
import { DeliveryOrder } from './sdk/delivery-order.ts';
import { createClaudeUserMessageQueue } from './sdk/user-message-queue.ts';
import type { ClaudeUserMessageQueue } from './sdk/user-message-queue.ts';

/**
 * 查这个工作目录下有没有这个 Claude 对话的会话记录（design.md 决策 3）。默认用 SDK 的 getSessionInfo；
 * 宿主机上的场景测试注入只认得录制里那几个对话 ID 的假实现。
 */
export type FindConversation = (claudeSessionId: string, cwd: string) => Promise<boolean>;

/** 默认的 FindConversation：SDK 的 getSessionInfo 在这个工作目录的会话记录里找（任务 9.1 的端到端测试覆盖）。 */
export const findConversationWithSdk: FindConversation = async (claudeSessionId, cwd) =>
  (await getSessionInfo(claudeSessionId, { dir: cwd })) !== undefined;

/**
 * 查这个工作目录下 Claude 对话的会话记录里有没有 uuid 为 messageUuid 的消息（p1c design.md 决策 6「分叉」）。
 * 默认在 SDK 的 getSessionMessages 里找；宿主机上的场景测试注入假实现。
 */
export type FindMessage = (claudeSessionId: string, messageUuid: string, cwd: string) => Promise<boolean>;

/** 默认的 FindMessage：在 SDK 的 getSessionMessages 返回的消息里按 uuid 找（第 16 组的端到端测试覆盖）。 */
export const findMessageWithSdk: FindMessage = async (claudeSessionId, messageUuid, cwd) =>
  (await getSessionMessages(claudeSessionId, { dir: cwd })).some((m) => m.uuid.toLowerCase() === messageUuid);

/** CONTROL_FAILED 的固定文字（不带 claude 返回的原文）。 */
function controlFailedMessage(reason: 'timeout' | 'rejected'): string {
  return reason === 'timeout' ? 'claude did not respond in time' : 'claude rejected the request';
}

/** 回收时长（design.md 决策 9），单位毫秒，0 表示永不按这条规则回收。 */
export interface ReclaimOptions {
  /** 什么都没在做时，距最后一次活动多久回收。 */
  idleMs: number;
  /** 只在等回答、没人订阅时，从没有订阅者起多久回收。 */
  unattendedMs: number;
}

export const DEFAULT_RECLAIM: ReclaimOptions = { idleMs: 30 * 60_000, unattendedMs: 24 * 60 * 60_000 };

/** 控制指令（setModel 等）等 claude 回应的默认期限（design.md 决策 7）。 */
export const DEFAULT_CONTROL_TIMEOUT_MS = 30_000;

export interface SessionManagerOptions {
  claudePath?: string;
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  /** 每次启动 claude 时取一份交给 SDK 的 env（p2-manager 决策 15 的 childEnv）；不给时 SDK 用 process.env。 */
  env?: () => Record<string, string | undefined>;
  eventBufferSize: number;
  interruptTimeoutMs: number;
  closeTimeoutMs: number;
  /** 控制指令的期限，见 DEFAULT_CONTROL_TIMEOUT_MS。 */
  controlTimeoutMs: number;
  /** 回收时长，见 DEFAULT_RECLAIM。 */
  reclaim: ReclaimOptions;
  /** 不给时用 SDK 的 getSessionInfo（见 FindConversation）。 */
  findConversation?: FindConversation;
  /** 不给时用 SDK 的 getSessionMessages（见 FindMessage）。 */
  findMessage?: FindMessage;
  /** 发一条事件帧；没连上时由调用方丢弃。 */
  sendEvent: (event: AgentSessionEvent) => void;
  /**
   * 整个中转端共用的流控（p1b design.md 决策 10）：到管理端的发送积压（补发、推送按它分批）和管理端暂停的 cid。
   * 必填，免得漏接后补发退回同步写出、暂停的连接照常被推送。
   */
  flow: FlowControl;
  /** 发 subscription_lost：按游标推送的订阅因事件被淘汰而取消（p1b design.md 决策 10）。 */
  sendSubscriptionLost: (ctl: AgentSubscriptionLostCtl) => void;
  logger: AgentLogger;
}

/** 保留的已结束会话个数上限（design.md 决策 9）。 */
export const MAX_ENDED_SESSIONS = 16;

export type EndReason = 'closed' | 'claude_exited';

/** 会话当前的设置：下次启动 claude 时带上（design.md 决策 5）。 */
interface SessionSettings {
  cwd: string;
  model: string | undefined;
  effort: EffortLevel | undefined;
  permissionMode: PermissionMode;
  /** 附在默认系统提示后面；开会话时带的是空字符串也记为 undefined（p1c design.md 决策 6）。 */
  appendSystemPrompt: string | undefined;
  /** 开会话时算好：Skill(<名>) 在前，mcp__<规范化后的名> 在后；空数组时不传给 SDK。 */
  disallowedTools: string[];
  /** 分叉出的对话：从 from 对话的 at 那条消息分叉。发出第一条消息之前都以分叉方式启动。 */
  fork: { from: string; at: string } | undefined;
}

/** 一个待回答的请求（design.md 决策 6）。 */
interface PendingRequest {
  toolName: string;
  /** 原始参数：allow 没给 updatedInput 时原样交回。 */
  input: Record<string, unknown>;
  resolve: (r: PermissionResult) => void;
  /** 去掉 signal 上的监听。 */
  detach: () => void;
  /** 发布时的请求事件：session.pendingRequests 原样返回（p1c design.md 决策 6）。 */
  event: ControlRequestEvent;
}

/** 作废时交给 SDK 的回答；这时 SDK 已经不需要它，内容无所谓。 */
const CANCELLED: PermissionResult = { behavior: 'deny', message: 'request cancelled' };
/**
 * 关闭、claude 退出、无人值守回收、请求发不出去时作废用的回答：进程可能还活着，带 interrupt 让这一轮立即停下，
 * 免得 claude 当作用户拒绝了这次调用、在没人看着时换别的工具继续做（design.md 决策 6）。
 */
const CANCELLED_INTERRUPT: PermissionResult = { behavior: 'deny', message: 'request cancelled', interrupt: true };

/** 一个 claude 进程：一个用户消息队列、一次 query()、一个读循环（design.md 决策 4：会话休眠后不再有进程）。 */
class ClaudeRun {
  readonly queue: ClaudeUserMessageQueue;
  readonly q: Query;
  readonly delivery: DeliveryOrder;
  /** 这个进程在一轮中：send 或 system/init 之后、result 之前（p1c design.md 决策 6）。 */
  inTurn = false;
  /** 读循环结束时 resolve。 */
  done: Promise<void> = Promise.resolve();

  constructor(queue: ClaudeUserMessageQueue, q: Query) {
    this.queue = queue;
    this.q = q;
    this.delivery = new DeliveryOrder(q);
  }
}

class Session {
  readonly sid: string;
  /** Claude 自己的对话 ID。 */
  readonly claudeSessionId: string;
  readonly settings: SessionSettings;
  readonly events: SessionEvents;
  /** 待回答的请求，按请求 ID。 */
  readonly pending = new Map<string, PendingRequest>();
  /** 当前的 claude 进程；没有结束、也没有进程的会话是 dormant。 */
  run: ClaudeRun | undefined;
  /** 回收中：旧进程退出后转为 dormant（design.md 决策 4 回收的步骤）。 */
  reclaiming: DormantReason | undefined;
  /** 回收中收到的消息：旧进程退出后交给新进程。 */
  wake: SDKUserMessage[] = [];
  /**
   * 在跑的后台任务（ambient 的不算）的 task_id，取自最近一条 background_tasks_changed；没有字符串 task_id 的
   * 记为 undefined，照样计数（p1c design.md 决策 6「后台任务」）。
   */
  backgroundTaskIds: Array<string | undefined> = [];
  /** 最后一次活动（design.md 决策 4）。 */
  lastActivity = Date.now();
  /** 没有订阅者的起始时刻。 */
  noSubscriberSince = Date.now();
  /** 有过订阅者：之后无人值守的起点只取最后一个订阅者离开的时刻（design.md 决策 4）。 */
  everSubscribed = false;
  timer: NodeJS.Timeout | undefined;
  /**
   * claude 的会话记录里已经有这个对话：接上旧对话的，或者发过消息的。还没有时唤醒不能用 resume
   * （claude 找不到这个对话会退出），仍以 sessionId 开这个对话。
   */
  conversationStarted = false;
  ended = false;
  closeRequested = false;

  constructor(sid: string, claudeSessionId: string, settings: SessionSettings, events: SessionEvents) {
    this.sid = sid;
    this.claudeSessionId = claudeSessionId;
    this.settings = settings;
    this.events = events;
  }

  get backgroundTasks(): number {
    return this.backgroundTaskIds.length;
  }

  get pendingTurns(): number {
    return (this.run?.inTurn === true ? 1 : 0) + this.wake.length;
  }

  get state(): SessionState {
    if (this.ended || this.closeRequested) return 'ended';
    if (this.run === undefined) return 'dormant';
    // 回收中仍显示原来的状态，直到旧进程退出
    return this.pendingTurns > 0 ? 'running' : 'idle';
  }
}

type DormantReason = 'idle' | 'unattended';

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  /** 已结束会话的 sid，按结束先后排列。 */
  private readonly endedOrder: string[] = [];
  private readonly opts: SessionManagerOptions;
  private readonly findConversation: FindConversation;
  private readonly findMessage: FindMessage;

  constructor(options: SessionManagerOptions) {
    this.opts = options;
    this.findConversation = options.findConversation ?? findConversationWithSdk;
    this.findMessage = options.findMessage ?? findMessageWithSdk;
  }

  /** 未结束（idle、running、dormant）的、Claude 对话 ID 相同的会话。 */
  private liveByConversation(claudeSessionId: string): Session | undefined {
    for (const s of this.sessions.values()) if (s.claudeSessionId === claudeSessionId && s.state !== 'ended') return s;
    return undefined;
  }

  private get(sid: string): Session {
    const s = this.sessions.get(sid);
    if (s === undefined) throw new RpcFailure(rpcError('NO_SUCH_SESSION', 'no such session'));
    return s;
  }

  private live(sid: string): Session {
    const s = this.get(sid);
    if (s.state === 'ended') throw new RpcFailure(rpcError('SESSION_ENDED', 'session has ended'));
    return s;
  }

  async open(params: ParamsOf<'session.open'>): Promise<ResultOf<'session.open'>> {
    const resume = params.resume?.toLowerCase();
    if (resume === undefined) return this.openNew(params, randomUUID(), undefined);
    // 分叉开的是新对话（p1c design.md 决策 6）：不接到已有会话上，也不等原对话关闭中的进程（分叉不写原记录）
    if (params.forkAt !== undefined) return this.openNew(params, randomUUID(), undefined, { from: resume, at: params.forkAt.toLowerCase() });
    // 接上而不是另起进程（design.md 决策 1）：这个对话已经有未结束的会话，就返回那个会话，忽略这次带的其他参数
    const live = this.liveByConversation(resume);
    if (live !== undefined) return this.attach(live);
    return this.openNew(params, resume, resume);
  }

  /** 已经关闭（对外是 ended）、旧进程还没退出的、Claude 对话 ID 相同的会话。 */
  private closingByConversation(claudeSessionId: string): Session | undefined {
    for (const s of this.sessions.values()) {
      if (s.claudeSessionId === claudeSessionId && s.state === 'ended' && s.run !== undefined) return s;
    }
    return undefined;
  }

  /** 等这个对话关闭中的旧进程都退出（design.md 决策 1：关闭中的会话也挡）。 */
  private async closingDone(claudeSessionId: string): Promise<void> {
    for (let c = this.closingByConversation(claudeSessionId); c !== undefined; c = this.closingByConversation(claudeSessionId)) {
      await c.run!.done;
    }
  }

  /** 接上已有的会话（休眠的也不启动进程）。 */
  private attach(s: Session): ResultOf<'session.open'> {
    // 从来没有订阅者时，起点取打开或被接上的时刻
    if (!s.everSubscribed) {
      s.noSubscriberSince = Date.now();
      this.schedule(s);
    }
    return { sid: s.sid, claudeSessionId: s.claudeSessionId, attached: true };
  }

  private async openNew(
    params: ParamsOf<'session.open'>,
    claudeSessionId: string,
    resume: string | undefined,
    fork?: { from: string; at: string },
  ): Promise<ResultOf<'session.open'>> {
    const cwd = path.resolve(params.cwd ?? os.homedir());
    let isDir = false;
    try {
      isDir = (await stat(cwd)).isDirectory();
    } catch {
      isDir = false;
    }
    // 错误信息不带路径
    if (!isDir) throw new RpcFailure(rpcError('BAD_REQUEST', 'cwd is not an existing directory'));
    if (resume !== undefined) {
      for (;;) {
        // 这个对话还有关闭中的旧进程：等它退出，免得两个进程同时写会话记录（design.md 决策 1）
        await this.closingDone(resume);
        // resume 之前先查会话记录（design.md 决策 3）；错误信息不带路径和对话 ID
        if (!(await this.findConversation(resume, cwd))) {
          throw new RpcFailure(rpcError('NO_SUCH_CONVERSATION', 'no such conversation in this working directory'));
        }
        // 查记录期间另一个 open 可能已经开出了这个对话的会话，或者又有一个开始关闭。从这里到 this.sessions.set
        // 之间没有 await，所以同一个对话的几个 open 里只有先查完的那个会启动 claude。
        const live = this.liveByConversation(resume);
        if (live !== undefined) return this.attach(live);
        if (this.closingByConversation(resume) === undefined) break;
      }
    }
    if (fork !== undefined) {
      // 原对话的记录里要有分叉点；查不到的和找不到对话一样回 NO_SUCH_CONVERSATION，错误信息不带路径和 ID
      const found = (await this.findConversation(fork.from, cwd)) && (await this.findMessage(fork.from, fork.at, cwd).catch(() => false));
      if (!found) throw new RpcFailure(rpcError('NO_SUCH_CONVERSATION', 'no such conversation or message in this working directory'));
    }
    const disallowedTools = [
      ...(params.disabledSkills ?? []).map((name) => `Skill(${name})`),
      ...(params.disabledMcpServers ?? []).map((name) => {
        const normalized = normalizeMcpServerName(name);
        // schema 已经拒绝了规范化不了的名字，这里只是兜底
        if (normalized === null) throw new RpcFailure(rpcError('BAD_REQUEST', 'invalid params: disabledMcpServers'));
        return `mcp__${normalized}`;
      }),
    ];
    const settings: SessionSettings = {
      cwd,
      model: params.model,
      effort: params.effort,
      // 不带时显式传 auto：SDK 在没有这个选项时不一定用 auto（design.md 决策 8，任务 1.3 实测）
      permissionMode: params.permissionMode ?? DEFAULT_PERMISSION_MODE,
      appendSystemPrompt: params.appendSystemPrompt === '' ? undefined : params.appendSystemPrompt,
      disallowedTools,
      fork,
    };
    const sid = randomUUID();
    const events = new SessionEvents(sid, this.opts.eventBufferSize, this.opts.sendEvent, this.opts.flow, (cid, oldestSeq) =>
      this.opts.sendSubscriptionLost({ ch: 'ctl', type: 'subscription_lost', cid, sid, oldestSeq }),
    );
    const s = new Session(sid, claudeSessionId, settings, events);
    events.onSubscribersChanged = (n) => {
      if (n > 0) s.everSubscribed = true;
      else s.noSubscriberSince = Date.now();
      this.schedule(s);
    };
    s.conversationStarted = resume !== undefined;
    this.startRun(s);
    this.sessions.set(sid, s);
    this.opts.logger.info('session_opened', { sid, resumed: resume !== undefined, forked: fork !== undefined });
    this.schedule(s);
    return { sid, claudeSessionId, attached: false };
  }

  /**
   * 启动一个 claude 进程：会话记录里已经有这个对话时以 resume 接上，否则以 sessionId 开这个对话；
   * 都带上会话当前的设置（design.md 决策 5）。
   */
  private startRun(s: Session): void {
    const { settings, claudeSessionId } = s;
    const queue = createClaudeUserMessageQueue();
    // 读循环在 query() 返回之后才开始，canUseTool 被调用时 run 已经赋值
    let run: ClaudeRun | undefined;
    const canUseTool: CanUseTool = (toolName, input, opts) =>
      new Promise<PermissionResult>((resolve) => {
        if (run === undefined) {
          resolve(CANCELLED);
          return;
        }
        run.delivery.afterQueued(() => this.publishRequest(s, toolName, input, opts, resolve));
      });
    const q = query({
      prompt: queue.messages,
      options: {
        cwd: settings.cwd,
        ...(settings.model === undefined ? {} : { model: settings.model }),
        ...(settings.effort === undefined ? {} : { effort: settings.effort }),
        ...(this.opts.claudePath === undefined ? {} : { pathToClaudeCodeExecutable: this.opts.claudePath }),
        ...(this.opts.spawnClaudeCodeProcess === undefined ? {} : { spawnClaudeCodeProcess: this.opts.spawnClaudeCodeProcess }),
        ...(this.opts.env === undefined ? {} : { env: this.opts.env() }),
        ...this.conversationOptions(s),
        // 默认系统提示、三处设置、思考摘要（p1c design.md 决策 6「startRun 每次都传」）：想要的默认值显式传，不靠省略
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          ...(settings.appendSystemPrompt === undefined ? {} : { append: settings.appendSystemPrompt }),
        },
        settingSources: ['user', 'project', 'local'],
        thinking: { type: 'adaptive', display: 'summarized' },
        ...(settings.disallowedTools.length === 0 ? {} : { disallowedTools: settings.disallowedTools }),
        permissionMode: settings.permissionMode,
        canUseTool,
        // 带上它以后才能切到 bypassPermissions；跳过审批由 claude 按权限模式自己处理（design.md 决策 6）
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        // 会话记录写进磁盘（SDK 默认）：resume 和使用端的历史都靠它（design.md 决策 2）
      },
    });
    run = new ClaudeRun(queue, q);
    s.run = run;
    if (!run.delivery.available) this.opts.logger.warn('approval_order_unavailable', { sid: s.sid });
    s.backgroundTaskIds = [];
    const r = run;
    r.done = (async () => {
      try {
        for await (const m of q) {
          this.observe(s, r, m as unknown as EventMsg);
          this.publish(s, m as unknown as EventMsg);
          r.delivery.consumedOne();
        }
      } catch {
        // 读循环抛错就是 claude 进程退出（或关闭时的错误 result），原因由 closeRequested 和 reclaiming 定
      } finally {
        // 还没发布的审批请求先发布，随后和其他请求一起作废
        r.delivery.flush();
        queue.fail(new Error('claude session ended'));
        try {
          q.close();
        } catch {
          // 已经关闭
        }
        // 回收的分叉会话还没发过消息：旧进程已经退出，看 claude 有没有写下新对话的记录。写下了就改用 resume，
        // 免得第二次用同一个 sessionId 分叉（p1c design.md 决策 6「分叉」）。查的期间仍是回收中，收到的消息进 wake
        if (s.reclaiming !== undefined && !s.conversationStarted && s.settings.fork !== undefined) {
          if (await this.findConversation(s.claudeSessionId, s.settings.cwd).catch(() => false)) s.conversationStarted = true;
        }
        this.runEnded(s, r);
      }
    })();
  }

  /**
   * 以什么方式接这个对话：会话记录里已经有这个对话时以 resume 接上；分叉出的、还没有记录的以分叉方式启动；
   * 其余以 sessionId 开这个对话（design.md 决策 1，p1c design.md 决策 6「分叉」）。
   */
  private conversationOptions(s: Session): Pick<Options, 'resume' | 'resumeSessionAt' | 'forkSession' | 'sessionId'> {
    const { claudeSessionId } = s;
    const { fork } = s.settings;
    if (s.conversationStarted) return { resume: claudeSessionId };
    if (fork !== undefined) return { resume: fork.from, resumeSessionAt: fork.at, forkSession: true, sessionId: claudeSessionId };
    return { sessionId: claudeSessionId };
  }

  /** 发布前从消息里取会话状态：轮次的开始和结束、后台任务、claude 报告的权限模式（design.md 决策 4、5，p1c 决策 6）。 */
  private observe(s: Session, r: ClaudeRun, m: EventMsg): void {
    if (m['type'] === 'result') r.inTurn = false;
    if (m['type'] !== 'system') return;
    // 每一轮开始时 claude 都发 system/init；result 之后又出现，是 claude 自己开了新的一轮
    if (m['subtype'] === 'init') r.inTurn = true;
    if (m['subtype'] === 'background_tasks_changed' && Array.isArray(m['tasks'])) {
      // 水平信号：每次用整条消息替换
      s.backgroundTaskIds = (m['tasks'] as unknown[])
        .filter((t) => (t as { ambient?: unknown } | null)?.ambient !== true)
        .map((t) => {
          const id = (t as { task_id?: unknown } | null)?.task_id;
          return typeof id === 'string' ? id : undefined;
        });
    }
    const mode = m['permissionMode'];
    if (typeof mode === 'string' && (PERMISSION_MODES as readonly string[]).includes(mode)) {
      s.settings.permissionMode = mode as PermissionMode;
    }
  }

  /** 发布一条事件；发布算一次活动。返回事件是否被换成了 deepsea_event_omitted。 */
  private publish(s: Session, m: EventMsg): boolean {
    const msg = toEventMsg(m);
    const seq = s.events.publish(msg);
    if (msg !== m) this.opts.logger.warn('event_omitted', { sid: s.sid, seq, reason: msg['reason'] });
    this.touch(s);
    return msg !== m;
  }

  private touch(s: Session): void {
    s.lastActivity = Date.now();
    this.schedule(s);
  }

  /** 读循环结束：回收的转为 dormant，其他的转为 ended。 */
  private runEnded(s: Session, r: ClaudeRun): void {
    if (s.run !== r) return;
    s.run = undefined;
    s.backgroundTaskIds = [];
    const reason = s.reclaiming;
    s.reclaiming = undefined;
    // 待回答的请求先作废，settled 排在状态事件之前。SDK 0.3.330 在进程退出时会先触发各请求的 signal，
    // 一般走不到这里；这里是兜底，保证不依赖 SDK 的这个行为，每个请求也都会结束
    this.cancelAll(s);
    if (reason !== undefined && !s.closeRequested) {
      const dormant: SessionStateEvent = { type: 'deepsea_session_state', state: 'dormant', reason };
      this.publish(s, dormant as unknown as EventMsg);
      this.opts.logger.info('session_dormant', { sid: s.sid, reason });
      // 回收中收到了消息：旧进程已经退出，立即接上
      if (s.wake.length > 0) this.wakeUp(s);
      return;
    }
    s.wake = [];
    this.endSession(s, s.closeRequested ? 'closed' : 'claude_exited');
  }

  private endSession(s: Session, reason: EndReason): void {
    s.ended = true;
    clearTimeout(s.timer);
    s.timer = undefined;
    const ended: SessionStateEvent = { type: 'deepsea_session_state', state: 'ended', reason };
    s.events.publish(ended as unknown as EventMsg);
    this.opts.logger.info('session_ended', { sid: s.sid, reason });
    this.retireEnded(s.sid);
  }

  /** 休眠的会话收到消息：以 resume 启动新进程，交给它回收中积下的消息（design.md 决策 4、5）。 */
  private wakeUp(s: Session): void {
    const messages = s.wake;
    s.wake = [];
    this.startRun(s);
    const run = s.run!;
    for (const m of messages) {
      run.inTurn = true;
      run.queue.push(m).catch(() => {});
      s.conversationStarted = true;
    }
    if (!s.everSubscribed) s.noSubscriberSince = Date.now();
    this.opts.logger.info('session_woken', { sid: s.sid });
    this.schedule(s);
  }

  // ---- 空闲回收（design.md 决策 4）----

  /** 现在该不该回收、按哪条规则。 */
  private reclaimDue(s: Session): { reason: DormantReason; at: number } | undefined {
    const { idleMs, unattendedMs } = this.opts.reclaim;
    let due: { reason: DormantReason; at: number } | undefined;
    if (idleMs > 0 && s.pendingTurns === 0 && s.pending.size === 0 && s.backgroundTasks === 0) {
      due = { reason: 'idle', at: s.lastActivity + idleMs };
    }
    if (unattendedMs > 0 && s.pending.size > 0 && s.backgroundTasks === 0 && s.events.subscriberCount === 0) {
      const at = s.noSubscriberSince + unattendedMs;
      if (due === undefined || at < due.at) due = { reason: 'unattended', at };
    }
    return due;
  }

  /** 按当前状态重新安排回收计时器；到点时再判断一次。 */
  private schedule(s: Session): void {
    clearTimeout(s.timer);
    s.timer = undefined;
    if (s.ended || s.closeRequested || s.reclaiming !== undefined || s.run === undefined) return;
    const now = Date.now();
    const due = this.reclaimDue(s);
    if (due === undefined) return;
    // 已经过了截止时间的也走计时器（延迟 0），不在发布事件的途中回收
    s.timer = setTimeout(() => {
      s.timer = undefined;
      const d = this.reclaimDue(s);
      if (d !== undefined && d.at <= Date.now()) void this.reclaim(s, d.reason);
      else this.schedule(s);
    }, Math.max(0, due.at - now));
    s.timer.unref();
  }

  /** 回收：结束 claude 进程，会话转为 dormant（design.md 决策 4 回收的步骤）。 */
  private async reclaim(s: Session, reason: DormantReason): Promise<void> {
    const run = s.run;
    if (run === undefined || s.reclaiming !== undefined || s.ended || s.closeRequested) return;
    // 1. 标记回收中，读循环结束时不当作 claude_exited
    s.reclaiming = reason;
    clearTimeout(s.timer);
    s.timer = undefined;
    // 2. 无人值守的先作废待回答的请求
    if (reason === 'unattended') this.cancelAll(s);
    this.opts.logger.info('session_reclaiming', { sid: s.sid, reason });
    // 3. 结束队列，等进程退出；4、5 在 runEnded 里
    await this.stopRun(run);
  }

  /** 结束队列，等进程退出，最多等 closeTimeoutMs，超时 q.close() 强制结束。 */
  private async stopRun(run: ClaudeRun): Promise<void> {
    run.queue.end();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      run.done.then(() => false),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(true), this.opts.closeTimeoutMs))),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      run.q.close();
      await run.done;
    }
  }

  // ---- 审批和提问（design.md 决策 6）----

  /** 登记并发布一个审批请求。 */
  private publishRequest(
    s: Session,
    toolName: string,
    input: Record<string, unknown>,
    opts: Parameters<CanUseTool>[2],
    resolve: (r: PermissionResult) => void,
  ): void {
    if (s.ended) {
      resolve(CANCELLED);
      return;
    }
    // 关闭中、回收中：待回答的请求已经作废，旧进程正在退出，新请求不登记、不发事件（design.md 决策 6）
    if (s.closeRequested || s.reclaiming !== undefined) {
      this.opts.logger.warn('approval_request_while_stopping', { sid: s.sid, tool: toolName });
      resolve(CANCELLED_INTERRUPT);
      return;
    }
    // 不用 SDK 给的 ID：中转端要保证格式，而且同一会话的几个进程之间不能重复
    const requestId = randomUUID();
    const onAbort = (): void => {
      this.settle(s, requestId, 'cancelled', CANCELLED);
    };
    const event: ControlRequestEvent = {
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: toolName,
        input,
        tool_use_id: opts.toolUseID,
        ...(opts.suggestions === undefined ? {} : { permission_suggestions: opts.suggestions }),
        ...(opts.decisionReason === undefined ? {} : { decision_reason: opts.decisionReason }),
        ...(opts.blockedPath === undefined ? {} : { blocked_path: opts.blockedPath }),
      },
    };
    s.pending.set(requestId, {
      toolName,
      input,
      resolve,
      detach: () => opts.signal.removeEventListener('abort', onAbort),
      event,
    });
    const omitted = this.publish(s, event as unknown as EventMsg);
    this.opts.logger.info('approval_requested', { sid: s.sid, requestId, tool: toolName });
    if (omitted) {
      // 使用端看不到请求 ID、没法回答：立即作废（design.md 决策 6）
      this.opts.logger.warn('approval_request_omitted', { sid: s.sid, requestId, tool: toolName });
      this.settle(s, requestId, 'cancelled', CANCELLED_INTERRUPT);
      return;
    }
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  /** 结束一个请求。已经结束过（不在登记表里）返回 false，什么也不做。 */
  private settle(s: Session, requestId: string, outcome: RequestSettledEvent['outcome'], result: PermissionResult): boolean {
    const p = s.pending.get(requestId);
    if (p === undefined) return false;
    // 先删登记、再发事件：后到的回答和重复的作废都找不到它
    s.pending.delete(requestId);
    p.detach();
    p.resolve(result);
    const event: RequestSettledEvent = { type: 'deepsea_request_settled', request_id: requestId, outcome };
    this.publish(s, event as unknown as EventMsg);
    this.opts.logger.info('approval_settled', {
      sid: s.sid,
      requestId,
      tool: p.toolName,
      outcome,
      ...(outcome === 'answered' ? { behavior: result.behavior } : {}),
    });
    return true;
  }

  private cancelAll(s: Session): void {
    for (const requestId of [...s.pending.keys()]) this.settle(s, requestId, 'cancelled', CANCELLED_INTERRUPT);
  }

  answer(params: ParamsOf<'session.answer'>): ResultOf<'session.answer'> {
    const s = this.get(params.sid);
    const p = s.pending.get(params.requestId);
    if (p === undefined) throw new RpcFailure(rpcError('NO_SUCH_REQUEST', 'no such request'));
    const r = params.response;
    const result: PermissionResult =
      r.behavior === 'allow'
        ? {
            behavior: 'allow',
            // 没给 updatedInput 时交回原参数（design.md 决策 6）
            updatedInput: r.updatedInput ?? p.input,
            ...(r.updatedPermissions === undefined
              ? {}
              : { updatedPermissions: r.updatedPermissions as unknown as NonNullable<Extract<PermissionResult, { behavior: 'allow' }>['updatedPermissions']> }),
          }
        : { behavior: 'deny', message: r.message, ...(r.interrupt === undefined ? {} : { interrupt: r.interrupt }) };
    this.settle(s, params.requestId, 'answered', result);
    return {};
  }

  private retireEnded(sid: string): void {
    this.endedOrder.push(sid);
    while (this.endedOrder.length > MAX_ENDED_SESSIONS) {
      const old = this.endedOrder.shift()!;
      // 还在补发的订阅请求按"会话不存在"失败，免得使用端以为订阅成功、却再也收不到事件
      this.sessions.get(old)?.events.unsubscribeAll(new RpcFailure(rpcError('NO_SUCH_SESSION', 'no such session')));
      this.sessions.delete(old);
      this.opts.logger.info('session_released', { sid: old });
    }
  }

  send(params: ParamsOf<'session.send'>): ResultOf<'session.send'> {
    const s = this.live(params.sid);
    const message = { parent_tool_use_id: null, ...params.message } as unknown as SDKUserMessage;
    if (s.reclaiming !== undefined) {
      // 回收进行中：旧进程退出后交给新进程，不会同时有两个进程（design.md 决策 4）
      s.wake.push(message);
    } else {
      if (s.run === undefined) this.wakeUp(s);
      const run = s.run!;
      run.inTurn = true;
      s.conversationStarted = true;
      // 进队列即返回成功（规格：消息进入输入队列后返回）；写给 claude 失败说明进程已退出，由读循环处理
      run.queue.push(message).catch(() => {});
    }
    this.touch(s);
    return {};
  }

  async interrupt(params: ParamsOf<'session.interrupt'>): Promise<ResultOf<'session.interrupt'>> {
    const s = this.live(params.sid);
    this.touch(s);
    const run = s.run;
    // 休眠的、回收中的没有在进行的轮次可以中断，也没有后台任务可以停（p1c design.md 决策 6「停止」）
    if (run === undefined || s.reclaiming !== undefined) return {};
    // 中断或停任务失败时照样做完其余的步骤，最后以第一个失败报 CONTROL_FAILED，data 带 step（p2-manager design.md 决策 15）
    let first: { data: ControlFailedData; message: string } | undefined;
    if (run.inTurn) {
      try {
        await runClaudeControl('interrupt', () => run.q.interrupt(), this.opts.interruptTimeoutMs);
      } catch (err) {
        if (s.ended || s.closeRequested) throw new RpcFailure(rpcError('SESSION_ENDED', 'session has ended'));
        // 在途时会话被回收：这一轮已经随旧进程结束，按休眠处理（design.md 决策 7）
        if (s.reclaiming !== undefined || s.run !== run) return {};
        if (isClaudeQueryClosed(err)) throw new RpcFailure(rpcError('SESSION_ENDED', 'session has ended'));
        const reason: ControlFailedData['reason'] = err instanceof ClaudeControlRequestTimeoutError ? 'timeout' : 'rejected';
        this.opts.logger.warn('control_failed', { sid: s.sid, subtype: 'interrupt', reason });
        first = { data: { reason, step: 'interrupt' }, message: controlFailedMessage(reason) };
      }
    }
    if (params.stopTasks === true) {
      try {
        await this.stopAllTasks(s, run);
      } catch (err) {
        if (!(err instanceof RpcFailure) || err.error.code !== 'CONTROL_FAILED') throw err;
        first ??= { data: { reason: (err.error.data as ControlFailedData).reason, step: 'stop_task' }, message: err.error.message };
      }
    }
    if (first !== undefined) throw new RpcFailure(rpcError('CONTROL_FAILED', first.message, first.data));
    return {};
  }

  /**
   * 逐个停掉中断时在跑的后台任务：前一个返回或失败后再发下一个；有失败的照样停其余的，最后以第一个失败的原因
   * 报 CONTROL_FAILED（p1c design.md 决策 6「停止」）。中途会话被回收、进程换了的不再往下停，那些任务已随旧进程结束。
   */
  private async stopAllTasks(s: Session, run: ClaudeRun): Promise<void> {
    let firstFailure: RpcFailure | undefined;
    for (const taskId of [...s.backgroundTaskIds]) {
      if (taskId === undefined) continue;
      if (s.run !== run || s.reclaiming !== undefined) break;
      try {
        if (!(await this.control(s, 'stop_task', (q) => q.stopTask(taskId)))) break;
      } catch (err) {
        if (!(err instanceof RpcFailure) || err.error.code !== 'CONTROL_FAILED') throw err;
        firstFailure ??= err;
      }
    }
    if (firstFailure !== undefined) throw firstFailure;
  }

  // ---- 控制指令（design.md 决策 7）----

  /**
   * 把一条控制指令交给会话当前的 claude 进程。没有进程（dormant，或者回收中、旧进程正在退出）时返回 false，
   * 由调用方决定只记设置还是报 no_process。错误的 message 是固定文字，不带 claude 返回的原文。
   */
  private async control(s: Session, subtype: string, run: (q: Query) => Promise<void>): Promise<boolean> {
    this.touch(s);
    const r = s.run;
    if (r === undefined || s.reclaiming !== undefined) return false;
    try {
      await runClaudeControl(subtype, () => run(r.q), this.opts.controlTimeoutMs);
    } catch (err) {
      if (s.ended || s.closeRequested) throw new RpcFailure(rpcError('SESSION_ENDED', 'session has ended'));
      // 在途时会话被回收、没等到 claude 的回答（回收超时的 q.close() 让在途请求失败，或超时）：按休眠处理，
      // 由调用方只记设置。claude 自己拒绝的照常报 rejected（design.md 决策 7）
      const unanswered = isClaudeQueryClosed(err) || err instanceof ClaudeControlRequestTimeoutError;
      if (unanswered && (s.reclaiming !== undefined || s.run !== r)) return false;
      if (isClaudeQueryClosed(err)) throw new RpcFailure(rpcError('SESSION_ENDED', 'session has ended'));
      const reason: ControlFailedData['reason'] = err instanceof ClaudeControlRequestTimeoutError ? 'timeout' : 'rejected';
      this.opts.logger.warn('control_failed', { sid: s.sid, subtype, reason });
      throw new RpcFailure(rpcError('CONTROL_FAILED', controlFailedMessage(reason), { reason }));
    }
    return true;
  }

  async setModel(params: ParamsOf<'session.setModel'>): Promise<ResultOf<'session.setModel'>> {
    const s = this.live(params.sid);
    // 休眠时只记下设置，下次启动时带上（design.md 决策 5）
    await this.control(s, 'set_model', (q) => q.setModel(params.model));
    s.settings.model = params.model;
    return {};
  }

  async setEffort(params: ParamsOf<'session.setEffort'>): Promise<ResultOf<'session.setEffort'>> {
    const s = this.live(params.sid);
    // 只开放 effortLevel 这一个键；null 表示恢复默认
    await this.control(s, 'apply_flag_settings', (q) => q.applyFlagSettings({ effortLevel: params.effort }));
    s.settings.effort = params.effort ?? undefined;
    return {};
  }

  async setPermissionMode(params: ParamsOf<'session.setPermissionMode'>): Promise<ResultOf<'session.setPermissionMode'>> {
    const s = this.live(params.sid);
    await this.control(s, 'set_permission_mode', (q) => q.setPermissionMode(params.mode));
    s.settings.permissionMode = params.mode;
    return {};
  }

  async stopTask(params: ParamsOf<'session.stopTask'>): Promise<ResultOf<'session.stopTask'>> {
    const s = this.live(params.sid);
    // 休眠的会话没有后台任务，不为它启动进程
    if (!(await this.control(s, 'stop_task', (q) => q.stopTask(params.taskId)))) {
      throw new RpcFailure(rpcError('CONTROL_FAILED', 'session has no claude process', { reason: 'no_process' }));
    }
    return {};
  }

  async close(params: ParamsOf<'session.close'>): Promise<ResultOf<'session.close'>> {
    const s = this.get(params.sid);
    await this.closeSession(s);
    return {};
  }

  private async closeSession(s: Session): Promise<void> {
    if (!s.ended) s.closeRequested = true;
    clearTimeout(s.timer);
    s.timer = undefined;
    // 关闭时作废待回答的请求（design.md 决策 6），settled 排在结束事件之前
    this.cancelAll(s);
    s.wake = [];
    const run = s.run;
    if (run === undefined) {
      // 休眠的会话没有进程要结束
      if (!s.ended) this.endSession(s, 'closed');
      return;
    }
    await this.stopRun(run);
  }

  /**
   * 会话当前每个待回答的请求，按出现先后（Map 按插入顺序），和发布时的事件相同（p1c design.md 决策 6「pendingRequests」）。
   * 只读：不改请求状态，也不算会话的活动。休眠和已结束的会话没有待回答的请求，返回空数组。
   */
  pendingRequests(params: ParamsOf<'session.pendingRequests'>): ResultOf<'session.pendingRequests'> {
    const s = this.get(params.sid);
    return { requests: [...s.pending.values()].map((p) => p.event) };
  }

  list(): ResultOf<'session.list'> {
    return {
      sessions: [...this.sessions.values()].map((s) => ({
        sid: s.sid,
        state: s.state,
        lastSeq: s.events.lastSeq,
        claudeSessionId: s.claudeSessionId,
        pending: s.pending.size,
        cwd: s.settings.cwd,
        model: s.settings.model ?? null,
        effort: s.settings.effort ?? null,
        permissionMode: s.settings.permissionMode,
        backgroundTasks: s.backgroundTasks,
      })),
    };
  }

  /** 检查和登记是同步的（client_gone 排在它后面也能取消掉）；补发完成后返回。 */
  async subscribe(params: ParamsOf<'session.subscribe'>, cid: string): Promise<ResultOf<'session.subscribe'>> {
    await this.get(params.sid).events.subscribe(cid, params.afterSeq);
    return {};
  }

  /** 使用端连接断开：取消它的全部订阅。 */
  dropClient(cid: string): void {
    for (const s of this.sessions.values()) s.events.unsubscribe(cid);
  }

  /**
   * 换掉回收时长（agent.setReclaim，p2-manager design.md 决策 15）：参数已由协议层校验。
   * 立即对所有会话按新值重算到期时刻；已经过了新到期时刻的，计时器以 0 延迟触发、照常回收。
   */
  setReclaim(reclaim: ReclaimOptions): void {
    this.opts.reclaim = { idleMs: reclaim.idleMs, unattendedMs: reclaim.unattendedMs };
    this.opts.logger.info('reclaim_updated', { idleMs: reclaim.idleMs, unattendedMs: reclaim.unattendedMs });
    for (const s of this.sessions.values()) this.schedule(s);
  }

  /** 与管理端断开：取消全部订阅（重连后 cid 会被重新分配）。 */
  dropAllSubscriptions(): void {
    for (const s of this.sessions.values()) s.events.unsubscribeAll();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.closeSession(s)));
  }
}
