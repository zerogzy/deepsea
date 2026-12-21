// 中转端会话（规格 agent-session；p0-relay-poc design.md 决策 8，p1a-session-interaction design.md 决策 1–3）。
// 行为说明见 agent.ts 文件头。
//
// 会话 ID（sid）由中转端随机生成；Claude 对话 ID（claudeSessionId）是 claude 自己的对话 ID：
// 新对话由中转端生成 UUID，以 sessionId 选项交给 claude；接上旧对话时就是 resume 的值，以 resume 选项交给 claude。
// 同一个 claudeSessionId 同时最多一个未结束的会话（两个进程同时写同一个会话记录会把它写坏）。
//
// 每个会话：一个用户消息队列、一次 query()、一个读循环。读循环把 SDK 吐出的每条消息交给 SessionEvents
// 编号、存缓冲、推给订阅者。会话状态：
//   - pendingTurns > 0 为 running：send 加 1，读到 result 减 1（中断那一轮也以 result 结束）；
//   - 读循环结束（正常或抛错）后为 ended，追加结束事件。原因按谁先发起：调用过 close 的记 'closed'，
//     否则记 'claude_exited'（design.md 决策 8：关闭时读循环抛错也按正常关闭处理）。
// 已结束的会话最多保留 MAX_ENDED_SESSIONS 个（design.md 决策 9「资源的最小防护」）：再有会话结束时，
// 释放结束得最早的那个（连同事件缓冲和订阅），之后它不在 session.list 里，所有方法回 NO_SUCH_SESSION。
//
// 审批和提问（design.md 决策 6）：canUseTool 被调用时登记一个待回答的请求，发布合成的 control_request 事件；
// session.answer 回答它。请求在 claude 撤回（signal）、会话关闭、claude 退出时作废。每个请求只结束一次：
// 先从登记表删掉、再发 moor_request_settled，后到的回答和重复的作废都找不到它。作废发生在结束事件之前。
// 日志只记 sid、请求 ID、工具名和结果，不记工具参数和回答内容。
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getSessionInfo, query } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, PermissionResult, Query, SDKUserMessage, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { DEFAULT_PERMISSION_MODE, rpcError } from '@moor/protocol';
import type {
  AgentSessionEvent,
  ControlRequestEvent,
  EffortLevel,
  ParamsOf,
  PermissionMode,
  RequestSettledEvent,
  ResultOf,
  SessionState,
  SessionStateEvent,
} from '@moor/protocol';
import type { AgentLogger } from './connection.ts';
import { RpcFailure } from './connection.ts';
import { SessionEvents, toEventMsg } from './events.ts';
import type { EventMsg } from './events.ts';
import { isClaudeQueryClosed, runClaudeControl } from './sdk/control.ts';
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
  eventBufferSize: number;
  interruptTimeoutMs: number;
  closeTimeoutMs: number;
  /** 控制指令的期限，见 DEFAULT_CONTROL_TIMEOUT_MS。 */
  controlTimeoutMs: number;
  /** 回收时长，见 DEFAULT_RECLAIM。 */
  reclaim: ReclaimOptions;
  /** 不给时用 SDK 的 getSessionInfo（见 FindConversation）。 */
  findConversation?: FindConversation;
  /** 发一条事件帧；没连上时由调用方丢弃。 */
  sendEvent: (event: AgentSessionEvent) => void;
  /** 到管理端连接的发送积压字节数，补发按它分批（design.md 决策 9）。必填，免得漏接后补发退回同步写出。 */
  sendBacklog: () => number;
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
}

/** 一个待回答的请求（design.md 决策 6）。 */
interface PendingRequest {
  toolName: string;
  /** 原始参数：allow 没给 updatedInput 时原样交回。 */
  input: Record<string, unknown>;
  resolve: (r: PermissionResult) => void;
  /** 去掉 signal 上的监听。 */
  detach: () => void;
}

/** 作废时交给 SDK 的回答；这时 SDK 已经不需要它，内容无所谓。 */
const CANCELLED: PermissionResult = { behavior: 'deny', message: 'request cancelled' };

class Session {
  readonly sid: string;
  /** Claude 自己的对话 ID。 */
  readonly claudeSessionId: string;
  readonly settings: SessionSettings;
  readonly events: SessionEvents;
  readonly queue: ClaudeUserMessageQueue;
  readonly q: Query;
  /** 待回答的请求，按请求 ID。 */
  readonly pending = new Map<string, PendingRequest>();
  readonly delivery: DeliveryOrder;
  pendingTurns = 0;
  ended = false;
  closeRequested = false;
  /** 读循环结束时 resolve。 */
  readonly done: Promise<void>;

  constructor(
    sid: string,
    claudeSessionId: string,
    settings: SessionSettings,
    events: SessionEvents,
    queue: ClaudeUserMessageQueue,
    q: Query,
    onMessage: (m: EventMsg) => void,
    onEnd: (s: Session) => void,
  ) {
    this.sid = sid;
    this.claudeSessionId = claudeSessionId;
    this.settings = settings;
    this.events = events;
    this.queue = queue;
    this.q = q;
    const delivery = new DeliveryOrder(q);
    this.delivery = delivery;
    this.done = (async () => {
      try {
        for await (const m of q) {
          onMessage(m as unknown as EventMsg);
          if (m.type === 'result' && this.pendingTurns > 0) this.pendingTurns--;
          delivery.consumedOne();
        }
      } catch {
        // 读循环抛错就是 claude 进程退出（或关闭时的错误 result），原因由 closeRequested 定
      } finally {
        // 还没发布的审批请求先发布，随后在 onEnd 里和其他请求一起作废
        delivery.flush();
        this.ended = true;
        this.pendingTurns = 0;
        queue.fail(new Error('claude session ended'));
        try {
          q.close();
        } catch {
          // 已经关闭
        }
        onEnd(this);
      }
    })();
  }

  get state(): SessionState {
    if (this.ended || this.closeRequested) return 'ended';
    return this.pendingTurns > 0 ? 'running' : 'idle';
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  /** 已结束会话的 sid，按结束先后排列。 */
  private readonly endedOrder: string[] = [];
  private readonly opts: SessionManagerOptions;
  private readonly findConversation: FindConversation;

  constructor(options: SessionManagerOptions) {
    this.opts = options;
    this.findConversation = options.findConversation ?? findConversationWithSdk;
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
    // 接上而不是另起进程（design.md 决策 1）：这个对话已经有未结束的会话，就返回那个会话，忽略这次带的其他参数
    const live = this.liveByConversation(resume);
    if (live !== undefined) return { sid: live.sid, claudeSessionId: resume, attached: true };
    return this.openNew(params, resume, resume);
  }

  private async openNew(
    params: ParamsOf<'session.open'>,
    claudeSessionId: string,
    resume: string | undefined,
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
    // resume 之前先查会话记录（design.md 决策 3）；错误信息不带路径和对话 ID
    if (resume !== undefined && !(await this.findConversation(resume, cwd))) {
      throw new RpcFailure(rpcError('NO_SUCH_CONVERSATION', 'no such conversation in this working directory'));
    }
    // 查记录期间另一个 open 可能已经开出了这个对话的会话。从这里到 this.sessions.set 之间没有 await，
    // 所以同一个对话的几个 open 里只有先查完的那个会启动 claude。
    if (resume !== undefined) {
      const live = this.liveByConversation(resume);
      if (live !== undefined) return { sid: live.sid, claudeSessionId: resume, attached: true };
    }
    const settings: SessionSettings = {
      cwd,
      model: params.model,
      effort: params.effort,
      // 不带时显式传 auto：SDK 在没有这个选项时不一定用 auto（design.md 决策 8，任务 1.3 实测）
      permissionMode: params.permissionMode ?? DEFAULT_PERMISSION_MODE,
    };
    const sid = randomUUID();
    const queue = createClaudeUserMessageQueue();
    // 读循环在 query() 返回之后才开始，canUseTool 被调用时 session 已经赋值
    let session: Session | undefined;
    const canUseTool: CanUseTool = (toolName, input, opts) =>
      new Promise<PermissionResult>((resolve) => {
        if (session === undefined) {
          resolve(CANCELLED);
          return;
        }
        const s = session;
        s.delivery.afterQueued(() => this.publishRequest(s, toolName, input, opts, resolve));
      });
    const q = query({
      prompt: queue.messages,
      options: {
        cwd,
        ...(settings.model === undefined ? {} : { model: settings.model }),
        ...(settings.effort === undefined ? {} : { effort: settings.effort }),
        ...(this.opts.claudePath === undefined ? {} : { pathToClaudeCodeExecutable: this.opts.claudePath }),
        ...(this.opts.spawnClaudeCodeProcess === undefined ? {} : { spawnClaudeCodeProcess: this.opts.spawnClaudeCodeProcess }),
        // 新对话用 sessionId 指定对话 ID，接上用 resume（design.md 决策 1）
        ...(resume === undefined ? { sessionId: claudeSessionId } : { resume }),
        permissionMode: settings.permissionMode,
        canUseTool,
        // 带上它以后才能切到 bypassPermissions；跳过审批由 claude 按权限模式自己处理（design.md 决策 6）
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        // 会话记录写进磁盘（SDK 默认）：resume 和使用端的历史都靠它（design.md 决策 2）
      },
    });
    const events = new SessionEvents(sid, this.opts.eventBufferSize, this.opts.sendEvent, this.opts.sendBacklog);
    const log = this.opts.logger;
    session = new Session(
      sid,
      claudeSessionId,
      settings,
      events,
      queue,
      q,
      (m) => {
        const msg = toEventMsg(m);
        const seq = events.publish(msg);
        if (msg !== m) log.warn('event_omitted', { sid, seq, reason: msg['reason'] });
      },
      (s) => {
        // 待回答的请求先作废，settled 排在结束事件之前。SDK 0.3.330 在进程退出时会先触发各请求的 signal，
        // 走不到这里；这里是兜底，保证不依赖 SDK 的这个行为，每个请求也都会结束
        this.cancelAll(s);
        const reason: EndReason = s.closeRequested ? 'closed' : 'claude_exited';
        const ended: SessionStateEvent = { type: 'moor_session_state', state: 'ended', reason };
        events.publish(ended as unknown as EventMsg);
        log.info('session_ended', { sid, reason });
        this.retireEnded(sid);
      },
    );
    if (!session.delivery.available) log.warn('approval_order_unavailable', { sid });
    this.sessions.set(sid, session);
    log.info('session_opened', { sid, resumed: resume !== undefined });
    return { sid, claudeSessionId, attached: false };
  }

  /** 登记并发布一个审批请求（design.md 决策 6）。 */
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
    // 不用 SDK 给的 ID：中转端要保证格式，而且同一会话的几个进程之间不能重复
    const requestId = randomUUID();
    const onAbort = (): void => {
      this.settle(s, requestId, 'cancelled', CANCELLED);
    };
    s.pending.set(requestId, {
      toolName,
      input,
      resolve,
      detach: () => opts.signal.removeEventListener('abort', onAbort),
    });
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
    s.events.publish(event as unknown as EventMsg);
    this.opts.logger.info('approval_requested', { sid: s.sid, requestId, tool: toolName });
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
    const event: RequestSettledEvent = { type: 'moor_request_settled', request_id: requestId, outcome };
    s.events.publish(event as unknown as EventMsg);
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
    for (const requestId of [...s.pending.keys()]) this.settle(s, requestId, 'cancelled', CANCELLED);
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
    s.pendingTurns++;
    // 进队列即返回成功（规格：消息进入输入队列后返回）；写给 claude 失败说明进程已退出，由读循环处理
    s.queue.push(message).catch(() => {});
    return {};
  }

  async interrupt(params: ParamsOf<'session.interrupt'>): Promise<ResultOf<'session.interrupt'>> {
    const s = this.live(params.sid);
    if (s.state !== 'running') return {};
    try {
      await runClaudeControl('interrupt', () => s.q.interrupt(), this.opts.interruptTimeoutMs);
    } catch (err) {
      if (isClaudeQueryClosed(err) || s.ended) throw new RpcFailure(rpcError('SESSION_ENDED', 'session has ended'));
      throw err;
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
    // 关闭时作废待回答的请求（design.md 决策 6），settled 排在结束事件之前
    this.cancelAll(s);
    s.queue.end();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      s.done.then(() => false),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(true), this.opts.closeTimeoutMs))),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      // 超时强制结束：q.close() 结束 claude 进程，读循环随之结束
      s.q.close();
      await s.done;
    }
  }

  list(): ResultOf<'session.list'> {
    return {
      sessions: [...this.sessions.values()].map((s) => ({
        sid: s.sid,
        state: s.state,
        lastSeq: s.events.lastSeq,
        claudeSessionId: s.claudeSessionId,
        pending: s.pending.size,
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

  /** 与管理端断开：取消全部订阅（重连后 cid 会被重新分配）。 */
  dropAllSubscriptions(): void {
    for (const s of this.sessions.values()) s.events.unsubscribeAll();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.closeSession(s)));
  }
}
