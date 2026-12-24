// 审计的总入口（p2-manager design.md 决策 10、11）：把写入、外泄告警、转发记录、审计订阅、清理和查询接在一起。
//
// app.ts 的用法：
//   const audit = createAudit({...});
//   await audit.start();                         // 恢复索引、清理一次、排每日清理
//   startGateway({..., observer: audit.observer});
//   audit.subscriber.attach(gw.requestAgent, gw.sendMgrFlow);
//   中转端上线、下线时调 audit.subscriber.connected / disconnected；
//   管理操作、登录在各自的处理函数里调 audit.admin(...) / audit.login(...)。
import path from 'node:path';
import { isValidUsername } from '../accounts/password.ts';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { RouterObserver } from '../router.ts';
import type { Store } from '../store/index.ts';
import { LeakAlerter } from './leak-detect.ts';
import { createAuditQuery } from './query.ts';
import type { AuditQuery } from './query.ts';
import { AuditRecorder } from './recorder.ts';
import { AuditRetention } from './retention.ts';
import { AuditSubscriber } from './subscriber.ts';
import type { AdminAction, AuditBody, AuditSub, AuditTarget } from './types.ts';
import { AUDIT_DIR, AuditWriter } from './writer.ts';

export const DEFAULT_AUDIT_RETENTION_DAYS = 180;
/** 登录记录里用户名留的长度（合规的用户名最长 32）。 */
export const LOGIN_USERNAME_MAX = 64;
/** 登录记录里不合用户名格式的用户名换成这个。 */
export const INVALID_USERNAME_MARK = '[不合格式的用户名，已省略]';

export interface AuditDeps {
  /** 数据目录；审计文件在它下面的 audit/。 */
  dataDir: string;
  store: Store;
  clock: Clock;
  logger: Logger;
  /** 保留天数（设置 audit.retentionDays），每次清理时现取。 */
  retentionDays?: () => number;
  /** 收到 result 消息（用量统计）：会话 sid 里序号为 seq 的一条。 */
  onResult?: (vmId: string, sid: string, seq: number, msg: Record<string, unknown>) => void;
}

/** 一条管理操作。actor 为 null 表示系统自己做的（例如收回的后续步骤）。 */
export interface AdminAuditInput {
  actor: { id: number; username: string } | null;
  action: AdminAction;
  target?: AuditTarget | null;
  /** 涉及的 VM（记录的 vm 字段和 sub 由它得出）。 */
  vmId?: string | null;
  /** 直接指定的子账号（对子账号的操作）。 */
  sub?: AuditSub | null;
  /** 不放密码、code、链接。 */
  detail?: Record<string, unknown> | null;
  /** ok，或失败的错误码。 */
  outcome?: string;
}

export interface LoginAuditInput {
  who: 'admin' | 'sub';
  /** rate_limited：按来源地址被限制的子账号登录、改密码（p3b-vm-access 决策 8），没有用户名。 */
  action: 'login' | 'logout' | 'login_failed' | 'locked' | 'rate_limited';
  username: string | null;
  accountId?: number | null;
  error?: string | null;
  remote?: string | null;
  clientVersion?: string | null;
}

/** 处理函数里写管理操作和登录审计用的接口（各模块的可选依赖，默认 noAudit）。 */
export interface AuditSink {
  admin(input: AdminAuditInput): unknown;
  login(input: LoginAuditInput): unknown;
}

/** 不写审计（没接审计的单元测试用）。 */
export const noAudit: AuditSink = { admin: () => undefined, login: () => undefined };

export interface Audit extends AuditSink {
  readonly dir: string;
  readonly writer: AuditWriter;
  readonly leak: LeakAlerter;
  readonly recorder: AuditRecorder;
  readonly subscriber: AuditSubscriber;
  readonly query: AuditQuery;
  /** 交给网关的 observer。 */
  readonly observer: RouterObserver;
  start(): Promise<void>;
  admin(input: AdminAuditInput): number;
  login(input: LoginAuditInput): number;
  close(): Promise<void>;
}

export function createAudit(deps: AuditDeps): Audit {
  const { store, clock, logger } = deps;
  const dir = path.join(deps.dataDir, AUDIT_DIR);
  let subscriber: AuditSubscriber | undefined;
  const writer = new AuditWriter({ dir, store, clock, logger, onPending: (n) => subscriber?.onPending(n) });
  const leak = new LeakAlerter({ store, clock, logger });
  subscriber = new AuditSubscriber({ store, clock, logger, writer, leak, onResult: deps.onResult });
  const sub = subscriber;
  const recorder = new AuditRecorder({
    store,
    clock,
    logger,
    writer,
    leak,
    onSessionOpened: (vmId, sid) => sub.sessionOpened(vmId, sid),
    onMgrFrame: (vmId, frame) => sub.onMgrFrame(vmId, frame),
  });
  const retention = new AuditRetention({ dir, store, clock, logger, retentionDays: deps.retentionDays ?? (() => DEFAULT_AUDIT_RETENTION_DAYS) });
  const query = createAuditQuery({ dir, store });
  const write = (vmId: string | null, body: AuditBody, s?: AuditSub | null): number =>
    writer.append({ at: clock.now(), vmId, body, ...(s === undefined ? {} : { sub: s }) });
  return {
    dir,
    writer,
    leak,
    recorder,
    subscriber: sub,
    query,
    observer: recorder,
    async start() {
      await writer.recover();
      retention.start();
    },
    admin: (i) =>
      write(
        i.vmId ?? null,
        { cat: 'admin', kind: 'admin', actor: i.actor, action: i.action, target: i.target ?? null, detail: i.detail ?? null, outcome: i.outcome ?? 'ok' },
        i.sub,
      ),
    login: (i) =>
      write(
        null,
        {
          cat: 'login',
          kind: 'login',
          who: i.who,
          action: i.action,
          // 登录失败时用户名是对方随便填的：不合用户名格式的不可能是账号，记原文只会把误填进用户名框的密码记进去，
          // 换成占位文字（第 1 轮审查 B8）；合格式的照记（再截到 LOGIN_USERNAME_MAX 个字符兜底）
          username: i.username === null ? null : isValidUsername(i.username) ? i.username.slice(0, LOGIN_USERNAME_MAX) : INVALID_USERNAME_MARK,
          accountId: i.accountId ?? null,
          error: i.error ?? null,
          remote: i.remote ?? null,
          clientVersion: i.clientVersion ?? null,
        },
        i.who === 'sub' && i.accountId != null && i.username !== null ? { id: i.accountId, name: i.username } : undefined,
      ),
    async close() {
      retention.close();
      await writer.close();
    },
  };
}
