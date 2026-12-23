// 管理端关闭 WebSocket 连接时用的关闭码（p2-manager design.md 决策 5），使用端按关闭码区分原因
// （见 desktop-client 规格）；4004 照普通断线按退避重连。

export const WS_CLOSE_CODES = {
  /** 同一台中转端有新连接接入，旧连接被取代。 */
  replaced: 4000,
  /** 子账号已停用或删除。 */
  accountDisabled: 4001,
  /** VM 已收回或删除，或这个子账号不再拥有它绑定的 VM。 */
  vmReclaimed: 4002,
  /** 登录已失效：子账号改了密码或被重置密码。 */
  loginInvalid: 4003,
  /** 心跳超时（原来用 4001，和"账号已停用"冲突，改成 4004）。 */
  heartbeatTimeout: 4004,
} as const;

export type CloseCode = (typeof WS_CLOSE_CODES)[keyof typeof WS_CLOSE_CODES];
