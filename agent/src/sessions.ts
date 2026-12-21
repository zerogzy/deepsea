// 中转端会话（规格 agent-session，design.md 决策 8）。行为说明见 agent.ts 文件头。
//
// 每个会话：一个用户消息队列、一次 query()、一个读循环。读循环把 SDK 吐出的每条消息交给 SessionEvents
// 编号、存缓冲、推给订阅者。会话状态：
//   - pendingTurns > 0 为 running：send 加 1，读到 result 减 1（中断那一轮也以 result 结束）；
//   - 读循环结束（正常或抛错）后为 ended，追加结束事件。原因按谁先发起：调用过 close 的记 'closed'，
//     否则记 'claude_exited'（design.md 决策 8：关闭时读循环抛错也按正常关闭处理）。
// 已结束的会话最多保留 MAX_ENDED_SESSIONS 个（design.md 决策 9「资源的最小防护」）：再有会话结束时，
// 释放结束得最早的那个（连同事件缓冲和订阅），之后它不在 session.list 里，所有方法回 NO_SUCH_SESSION。
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Query, SDKUserMessage, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { rpcError } from '@moor/protocol';
import type { AgentSessionEvent, ParamsOf, ResultOf, SessionState, SessionStateEvent } from '@moor/protocol';
import type { AgentLogger } from './connection.ts';
import { RpcFailure } from './connection.ts';
import { SessionEvents, toEventMsg } from './events.ts';
import type { EventMsg } from './events.ts';
import { isClaudeQueryClosed, runClaudeControl } from './sdk/control.ts';
import { createClaudeUserMessageQueue } from './sdk/user-message-queue.ts';
import type { ClaudeUserMessageQueue } from './sdk/user-message-queue.ts';

export interface SessionManagerOptions {
  claudePath?: string;
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  eventBufferSize: number;
  interruptTimeoutMs: number;
  closeTimeoutMs: number;
  /** 发一条事件帧；没连上时由调用方丢弃。 */
  sendEvent: (event: AgentSessionEvent) => void;
  /** 到管理端连接的发送积压字节数，补发按它分批（design.md 决策 9）。必填，免得漏接后补发退回同步写出。 */
  sendBacklog: () => number;
  logger: AgentLogger;
}

/** 保留的已结束会话个数上限（design.md 决策 9）。 */
export const MAX_ENDED_SESSIONS = 16;

export type EndReason = 'closed' | 'claude_exited';

class Session {
  readonly sid: string;
  /** Claude 自己的对话 ID。任务 4.3 之前只是生成出来报给使用端，还没有交给 claude。 */
  readonly claudeSessionId = randomUUID();
  readonly events: SessionEvents;
  readonly queue: ClaudeUserMessageQueue;
  readonly q: Query;
  pendingTurns = 0;
  ended = false;
  closeRequested = false;
  /** 读循环结束时 resolve。 */
  readonly done: Promise<void>;

  constructor(sid: string, events: SessionEvents, queue: ClaudeUserMessageQueue, q: Query, onMessage: (m: EventMsg) => void, onEnd: (s: Session) => void) {
    this.sid = sid;
    this.events = events;
    this.queue = queue;
    this.q = q;
    this.done = (async () => {
      try {
        for await (const m of q) {
          onMessage(m as unknown as EventMsg);
          if (m.type === 'result' && this.pendingTurns > 0) this.pendingTurns--;
        }
      } catch {
        // 读循环抛错就是 claude 进程退出（或关闭时的错误 result），原因由 closeRequested 定
      } finally {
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

  constructor(options: SessionManagerOptions) {
    this.opts = options;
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
    const cwd = params.cwd ?? os.homedir();
    let isDir = false;
    try {
      isDir = (await stat(cwd)).isDirectory();
    } catch {
      isDir = false;
    }
    // 错误信息不带路径
    if (!isDir) throw new RpcFailure(rpcError('BAD_REQUEST', 'cwd is not an existing directory'));
    const sid = randomUUID();
    const queue = createClaudeUserMessageQueue();
    const q = query({
      prompt: queue.messages,
      options: {
        cwd,
        ...(params.model === undefined ? {} : { model: params.model }),
        ...(this.opts.claudePath === undefined ? {} : { pathToClaudeCodeExecutable: this.opts.claudePath }),
        ...(this.opts.spawnClaudeCodeProcess === undefined ? {} : { spawnClaudeCodeProcess: this.opts.spawnClaudeCodeProcess }),
        // P0 不经过工具审批（规格 agent-session「P0 会话不经过工具审批」）；SDK 要求两者同时给
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        includePartialMessages: true,
        // claude 不把对话写进 VM 的 ~/.claude/projects，免得 VM 再分配后留给下一个人（design.md 决策 8）
        persistSession: false,
      },
    });
    const events = new SessionEvents(sid, this.opts.eventBufferSize, this.opts.sendEvent, this.opts.sendBacklog);
    const log = this.opts.logger;
    const session = new Session(
      sid,
      events,
      queue,
      q,
      (m) => {
        const msg = toEventMsg(m);
        const seq = events.publish(msg);
        if (msg !== m) log.warn('event_omitted', { sid, seq, reason: msg['reason'] });
      },
      (s) => {
        const reason: EndReason = s.closeRequested ? 'closed' : 'claude_exited';
        const ended: SessionStateEvent = { type: 'moor_session_state', state: 'ended', reason };
        events.publish(ended as unknown as EventMsg);
        log.info('session_ended', { sid, reason });
        this.retireEnded(sid);
      },
    );
    this.sessions.set(sid, session);
    log.info('session_opened', { sid });
    // 占位：claudeSessionId 交给 claude、attached 在任务 4.3 实现
    return { sid, claudeSessionId: session.claudeSessionId, attached: false };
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
      // 占位：pending 在任务 5.2 实现
      sessions: [...this.sessions.values()].map((s) => ({
        sid: s.sid,
        state: s.state,
        lastSeq: s.events.lastSeq,
        claudeSessionId: s.claudeSessionId,
        pending: 0,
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
