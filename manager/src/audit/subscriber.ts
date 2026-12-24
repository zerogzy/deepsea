// 审计订阅（p2-manager design.md 决策 10「订阅」；规格 audit-log「审计订阅」「记录完整消息」）。
//
// - 中转端连上时（含同一台中转端的连接被替换、没有先断开的情况）：清掉这台 VM 的已订阅条目，以 mgr 调 session.list；对每个会话，afterSeq 取 audit_cursors 里的值（没有取 0），调 session.subscribe。
//   audit_cursors 里有、列表里没有的会话，删掉它的游标。
// - 转发的 session.open 成功、拿到 sid 时（recorder 调 sessionOpened），还没订阅就订阅。
// - 收到事件：seq 不大于游标的跳过；stream_event 不记，照样推进游标；其余写一条消息记录（查外泄，来源 chat），
//   是 result 的同时交给 onResult（用量统计，决策 14）。游标在内存里立即推进（判重用），数据库里的游标等这条记录
//   （和它之前排队的记录）写完后再存（writer.afterQueued），中途停掉时宁可重记几条，不会跳过没写下的。
// - subscription_lost {sid, oldestSeq}：oldestSeq − 1 大于游标时写一条缺口记录（游标 + 1 到 oldestSeq − 1），游标设为
//   oldestSeq − 1，再以它为 afterSeq 重新订阅。
// - 背压：写入队列待写超过 PAUSE_BYTES 时，对每台在线的中转端以 mgr 发 client_flow 暂停，降到 RESUME_BYTES 以下恢复。
//   新连上的中转端在暂停期间也先暂停。
// - 订阅、列表失败只记日志（vmId、方法、结果类别），下次连上再来。
import type { Clock } from '../clock.ts';
import type { Gateway } from '../gateway.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import { hasLeakDeep } from './leak-detect.ts';
import type { LeakAlerter } from './leak-detect.ts';
import type { AuditWriter } from './writer.ts';

export const PAUSE_BYTES = 8 * 1024 * 1024;
export const RESUME_BYTES = 2 * 1024 * 1024;
/** 以 mgr 发 session.list、session.subscribe 的期限。 */
export const AUDIT_REQUEST_TIMEOUT_MS = 30_000;

export interface AuditSubscriberDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  writer: Pick<AuditWriter, 'append' | 'afterQueued'>;
  leak: Pick<LeakAlerter, 'report'>;
  /** 收到一条 result 消息（用量统计，第 14 组接）：会话 sid 里序号为 seq 的一条。 */
  onResult?: (vmId: string, sid: string, seq: number, msg: Record<string, unknown>) => void;
}

type Request = Gateway['requestAgent'];

const key = (vmId: string, sid: string): string => `${vmId}\n${sid}`;

export class AuditSubscriber {
  readonly #d: AuditSubscriberDeps;
  #request: Request | undefined;
  #sendFlow: ((vmId: string, paused: boolean) => boolean) | undefined;
  /** 已订阅或正在订阅的 `<vmId>\n<sid>`。断开时清掉这台 VM 的。 */
  readonly #subscribed = new Set<string>();
  readonly #online = new Set<string>();
  /** 内存里的游标 `<vmId>\n<sid>` → 已处理的最大 seq；数据库里的可能落后（见文件头）。 */
  readonly #cursors = new Map<string, number>();
  #paused = false;

  constructor(deps: AuditSubscriberDeps) {
    this.#d = deps;
  }

  attach(request: Request, sendFlow: (vmId: string, paused: boolean) => boolean): void {
    this.#request = request;
    this.#sendFlow = sendFlow;
  }

  /**
   * 中转端连上。网关替换同一台中转端的连接时只对新连接调这里、旧的不调 disconnected，所以先清掉这台 VM 的
   * 已订阅条目，当作新连接重新订阅（第 1 轮审查 B1）。
   */
  async connected(vmId: string): Promise<void> {
    const request = this.#request;
    if (request === undefined) return;
    this.#forgetSubscriptions(vmId);
    this.#online.add(vmId);
    if (this.#paused) this.#sendFlow?.(vmId, true);
    const { store, logger } = this.#d;
    const r = await request(vmId, 'session.list', {}, { timeoutMs: AUDIT_REQUEST_TIMEOUT_MS });
    if (!r.ok) {
      logger.warn('audit_list_failed', { vmId, error: r.error === 'rpc' ? r.rpc.code : r.error });
      return;
    }
    const live = new Set(r.result.sessions.map((s) => s.sid));
    for (const c of store.auditCursors.listForVm(vmId)) if (!live.has(c.sid)) store.auditCursors.delete(vmId, c.sid);
    for (const k of [...this.#cursors.keys()]) if (k.startsWith(`${vmId}\n`) && !live.has(k.slice(vmId.length + 1))) this.#cursors.delete(k);
    await Promise.all([...live].map((sid) => this.#subscribe(vmId, sid)));
  }

  /** 中转端断开。 */
  disconnected(vmId: string): void {
    this.#online.delete(vmId);
    this.#forgetSubscriptions(vmId);
  }

  #forgetSubscriptions(vmId: string): void {
    for (const k of [...this.#subscribed]) if (k.startsWith(`${vmId}\n`)) this.#subscribed.delete(k);
  }

  /** 转发的 session.open 成功（recorder 调）。 */
  sessionOpened(vmId: string, sid: string): void {
    void this.#subscribe(vmId, sid);
  }

  async #subscribe(vmId: string, sid: string, force = false): Promise<void> {
    const request = this.#request;
    if (request === undefined) return;
    const k = key(vmId, sid);
    if (this.#subscribed.has(k) && !force) return;
    this.#subscribed.add(k);
    const afterSeq = this.#cursor(vmId, sid);
    const r = await request(vmId, 'session.subscribe', { sid, afterSeq }, { timeoutMs: AUDIT_REQUEST_TIMEOUT_MS });
    if (!r.ok) {
      this.#subscribed.delete(k);
      this.#d.logger.warn('audit_subscribe_failed', { vmId, error: r.error === 'rpc' ? r.rpc.code : r.error });
    }
  }

  /** 中转端发来 cid 为 mgr 的帧（router 的 observer.mgr）。 */
  onMgrFrame(vmId: string, frame: unknown): void {
    if (typeof frame !== 'object' || frame === null) return;
    const f = frame as { ch?: unknown; type?: unknown; sid?: unknown; seq?: unknown; msg?: unknown; oldestSeq?: unknown };
    if (typeof f.sid !== 'string') return;
    if (f.ch === 'session' && typeof f.seq === 'number' && typeof f.msg === 'object' && f.msg !== null) {
      this.#onEvent(vmId, f.sid, f.seq, f.msg as Record<string, unknown>);
    } else if (f.ch === 'ctl' && f.type === 'subscription_lost' && typeof f.oldestSeq === 'number') {
      this.#onLost(vmId, f.sid, f.oldestSeq);
    }
  }

  #onEvent(vmId: string, sid: string, seq: number, msg: Record<string, unknown>): void {
    const { clock, writer, leak } = this.#d;
    if (seq <= this.#cursor(vmId, sid)) return;
    if (msg.type !== 'stream_event') {
      const id = writer.append({ at: clock.now(), vmId, body: { cat: 'chat', kind: 'message', sid, seq, message: msg } });
      if (hasLeakDeep(msg)) leak.report({ vmId, subAccountId: this.#subOf(vmId), source: 'chat', auditId: id });
      if (msg.type === 'result') {
        try {
          this.#d.onResult?.(vmId, sid, seq, msg);
        } catch (err) {
          this.#d.logger.error('internal_error', { what: 'audit.onResult', errorName: err instanceof Error ? err.name : typeof err });
        }
      }
    }
    this.#advance(vmId, sid, seq);
  }

  #onLost(vmId: string, sid: string, oldestSeq: number): void {
    const { clock, writer, logger } = this.#d;
    const cursor = this.#cursor(vmId, sid);
    if (oldestSeq - 1 > cursor) {
      writer.append({ at: clock.now(), vmId, body: { cat: 'chat', kind: 'gap', sid, fromSeq: cursor + 1, toSeq: oldestSeq - 1 } });
      this.#advance(vmId, sid, oldestSeq - 1);
      logger.warn('audit_gap', { vmId, fromSeq: cursor + 1, toSeq: oldestSeq - 1 });
    }
    void this.#subscribe(vmId, sid, true);
  }

  #cursor(vmId: string, sid: string): number {
    return this.#cursors.get(key(vmId, sid)) ?? this.#d.store.auditCursors.get(vmId, sid) ?? 0;
  }

  #advance(vmId: string, sid: string, seq: number): void {
    this.#cursors.set(key(vmId, sid), seq);
    this.#d.writer.afterQueued(() => {
      // 之后又推进过的，由后面那次存
      if (this.#cursors.get(key(vmId, sid)) === seq) this.#d.store.auditCursors.set(vmId, sid, seq);
    });
  }

  #subOf(vmId: string): number | null {
    const vm = this.#d.store.vms.get(vmId);
    return vm === undefined || vm.state === 'destroyed' ? null : vm.assignedTo;
  }

  /** 写入队列的待写字节数变了（writer 的 onPending）。 */
  onPending(bytes: number): void {
    if (!this.#paused && bytes > PAUSE_BYTES) {
      this.#paused = true;
      for (const vmId of this.#online) this.#sendFlow?.(vmId, true);
      this.#d.logger.warn('audit_backpressure', { paused: true, bytes });
    } else if (this.#paused && bytes < RESUME_BYTES) {
      this.#paused = false;
      for (const vmId of this.#online) this.#sendFlow?.(vmId, false);
      this.#d.logger.info('audit_backpressure', { paused: false, bytes });
    }
  }

  get paused(): boolean {
    return this.#paused;
  }
}
