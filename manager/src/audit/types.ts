// 审计记录的类型（p2-manager design.md 决策 10；规格 audit-log）。每条记录写成审计文件里的一行 JSON。
//
// 公共字段：v（格式版本，1）、id（和 audit_index 的 id 相同）、at（ISO 时间）、cat（类别）、kind（种类）、
// vm（这一刻的 VM，管理操作和登录可能为 null）、sub（这一刻 VM 分配给的子账号，没分配为 null）。
// 写进文件前，所有字符串值和对象的键都经 redact.ts 打码。
import type { Method } from '@deepsea/protocol';

export type AuditCategory = 'chat' | 'exec' | 'file' | 'admin' | 'login';
export const AUDIT_CATEGORIES: readonly AuditCategory[] = ['chat', 'exec', 'file', 'admin', 'login'];

export interface AuditVm {
  id: string;
  name: string;
}

export interface AuditSub {
  id: number;
  name: string;
}

/** 一条指令的结局：成功、错误码、作废（连接断开、超时、中转端离线）。 */
export type CommandOutcome = { ok: true } | { error: string } | { abandoned: true };

/** 使用端连接：身份（`sub:<ID>`）和显示名（用户名）。 */
export interface AuditConn {
  identity: string;
  label: string | null;
}

/** exec 的一路文本：前 AUDIT_CAPTURE_BYTES 字节（按 UTF-8 截在字符边界）、总字节数和完整内容的 SHA-256（hex）。 */
export interface CapturedText {
  text: string;
  bytes: number;
  sha256: string;
}

/** stdin、stdout、stderr 各存的上限。 */
export const AUDIT_CAPTURE_BYTES = 256 * 1024;

export type AuditBody =
  /** 审计订阅收到的一条完整消息（stream_event 不记）。 */
  | { cat: 'chat'; kind: 'message'; sid: string; seq: number; message: Record<string, unknown> }
  /** subscription_lost 留下的缺口：fromSeq 到 toSeq（含）的事件没有记到。 */
  | { cat: 'chat'; kind: 'gap'; sid: string; fromSeq: number; toSeq: number }
  /** 使用端发来的会话指令；session.open 成功时 sid 取结果里的。 */
  | { cat: 'chat'; kind: 'command'; method: Method; sid: string | null; params: unknown; outcome: CommandOutcome; conn: AuditConn }
  /** exec：outcome 为 ok 时有退出码等；stdin 没给时为 null。 */
  | {
      cat: 'exec';
      kind: 'exec' | 'exec_stream';
      command: string;
      cwd: string | null;
      stdin: CapturedText | null;
      stdout: CapturedText;
      stderr: CapturedText;
      exitCode: number | null;
      signal: string | null;
      timedOut: boolean | null;
      /** exec 时中转端截过输出（ExecResult.truncated）；exec_stream 为 null。 */
      truncated: boolean | null;
      outcome: CommandOutcome;
      conn: AuditConn;
    }
  /** fs.rename、fs.remove、fs.mkdir。 */
  | { cat: 'file'; kind: 'fs_op'; method: 'fs.rename' | 'fs.remove' | 'fs.mkdir'; params: unknown; outcome: CommandOutcome; conn: AuditConn }
  /** fs.upload、fs.download：字节数和 SHA-256 按管理端转发的 DATA 帧算；不存内容。 */
  | {
      cat: 'file';
      kind: 'transfer';
      method: 'fs.upload' | 'fs.download';
      path: string;
      bytes: number;
      sha256: string;
      outcome: 'completed' | 'cancelled' | 'error';
      conn: AuditConn;
    }
  /** 管理操作：操作者、动作、对象和结果。detail 里不放密码、code、链接。 */
  | { cat: 'admin'; kind: 'admin'; actor: { id: number; username: string } | null; action: AdminAction; target: AuditTarget | null; detail: Record<string, unknown> | null; outcome: string }
  /** 登录：管理员和子账号的登录、登出、失败、锁定。 */
  | {
      cat: 'login';
      kind: 'login';
      who: 'admin' | 'sub';
      action: 'login' | 'logout' | 'login_failed' | 'locked' | 'rate_limited';
      /** rate_limited 时为 null。 */
      username: string | null;
      accountId: number | null;
      error: string | null;
      remote: string | null;
      clientVersion: string | null;
    };

/** 管理操作的动作（规格 audit-log「记录管理操作和登录」）。 */
export type AdminAction =
  /**
   * 生成使用端安装包（p3b-vm-access 决策 11）：target 是 {type: 'infra', id: 'client-package'}。拒绝时（busy、no_address、
   * client_build_unavailable）outcome 是这个代码；跑完时 ok 或 failed。detail 有 url（取不到时 null），成功时还有 fileName、
   * clientVersion、caFingerprint，失败时有 exitCode；没有 CA 证书的内容和构建的输出。
   */
  | 'client_package.build'
  /**
   * 备份（p3b-vm-access 决策 12）：actor 为 null 表示到点自动跑的；outcome 是 ok、busy（正在备份时手动点）或失败的类别；
   * detail 是 {name, sizeBytes, removed}（成功）或 {step}（失败），没有文件内容。
   */
  | 'backup.run'
  /**
   * 中转端升级（p3b-vm-access 决策 9）：开始和结果各一条。actor 为 null 是自动的（system）。detail 是 {target, phase: 'start' | 'result',
   * reason}；outcome 开始时是 started，结果是 ok 或失败的原因。
   */
  | 'vm.upgrade'
  | 'sub_account.create'
  | 'sub_account.delete'
  | 'sub_account.disable'
  | 'sub_account.enable'
  | 'sub_account.reset_password'
  | 'admin.create'
  | 'admin.delete'
  | 'admin.change_password'
  | 'vm.create'
  | 'vm.assign'
  | 'vm.restart'
  /** 收回和删除：detail 是 {kind: 'reclaim'（分给了子账号）| 'delete'（没分配）, subAccountId}，按销毁前的分配关系。 */
  | 'vm.destroy'
  | 'vm.destroy_step'
  | 'sign_in.start'
  | 'sign_in.succeeded'
  | 'sign_in.failed'
  | 'sign_in.cancel'
  | 'settings.update'
  | 'alert.resolve'
  /** 重新构建镜像（p3b-vm-access 决策 3）：target 是 {type: 'infra', id: 'image'}。 */
  | 'infra.image_rebuild'
  /** 重新安装网络（决策 3）、因宿主机公网地址变化重建路由 VM（决策 5，actor 为 null 表示系统，detail 是 {from, to}）。 */
  | 'infra.network_reinstall'
  | 'infra.router_rebuilt'
  /** 已分配的 VM 被关机后自动开机（决策 4），actor 为 null 表示系统。 */
  | 'vm.auto_start'
  /** 保存公网入口的配置（p3b-vm-access 决策 7）：detail 是改了的字段和新值，token 只记 tokenChanged: true。target 是 {type: 'infra', id: 'public-entry'}。 */
  | 'public_entry.update';

export interface AuditTarget {
  type: 'sub_account' | 'admin' | 'vm' | 'settings' | 'alert' | 'infra';
  id: string | number | null;
  name: string | null;
}

export type AuditRecord = AuditBody & {
  v: 1;
  id: number;
  at: string;
  vm: AuditVm | null;
  sub: AuditSub | null;
};

/** 交给写入的一条：时间（毫秒）、VM 和正文；sub 由写入方按这一刻的分配关系填。 */
export interface AuditEntry {
  at: number;
  vmId: string | null;
  body: AuditBody;
  /** 不按 VM 的分配关系、直接指定的子账号（子账号的登录、管理员对子账号的操作）。 */
  sub?: AuditSub | null;
}
