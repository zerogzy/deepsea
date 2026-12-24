// 后台网页里界面测试要找的元素的 data-testid（p2-manager design.md 决策 7「网页」、决策 18「界面测试」）。
// 页面（manager/src/admin/ui/）里写同样的字符串；manager/test/ui/ids.test.ts 检查这里的每个值都在页面文件里出现。
//
// 页面结构（hash 路由）：
//   没登录时只有登录表单。登录后有导航和各页：
//   #/          首页：VM 列表和子账号列表
//   #/vms       VM：新建 VM、列表；每行能分配、重启、收回、开始授权；授权面板
//   #/subs      子账号：新建、列表；每行能停用、启用、重置密码、删除
//   #/audit     审计：筛选、列表；对话记录的一行能打开这个会话的对话视图
//   #/usage     用量：筛选、表格（管理端统计和 VM 上报两栏）
//   #/alerts    告警
//   #/settings  设置
//   #/admins    管理员、改自己的密码
// 列表的每一行带 data-id（VM ID、子账号 ID、审计记录 ID、告警 ID），测试按它找行。
export const IDS = {
  // 登录
  loginForm: 'login-form',
  loginUsername: 'login-username',
  loginPassword: 'login-password',
  loginSubmit: 'login-submit',
  loginError: 'login-error',

  // 登录后的框架
  app: 'app',
  currentAdmin: 'current-admin',
  logout: 'logout',
  /** 操作失败时的提示（错误码对应的中文）。 */
  errorBanner: 'error-banner',
  navHome: 'nav-home',
  navVms: 'nav-vms',
  navSubs: 'nav-subs',
  navAudit: 'nav-audit',
  navUsage: 'nav-usage',
  navAlerts: 'nav-alerts',
  navSettings: 'nav-settings',
  navAdmins: 'nav-admins',

  // VM 列表（首页和 #/vms 都有）
  vmList: 'vm-list',
  /** 一行，带 data-id = VM ID。 */
  vmRow: 'vm-row',
  vmName: 'vm-name',
  /** 状态的中文：创建中、等待授权、就绪、已分配、已销毁；另有创建失败、销毁中。 */
  vmState: 'vm-state',
  /** 分配给的子账号的用户名；没分配为空。 */
  vmAssignee: 'vm-assignee',
  vmOnline: 'vm-online',
  /** 健康信息和标记的提示（登录失效、重复账号、claude.ai 连接器）。 */
  vmHealth: 'vm-health',
  vmCreateForm: 'vm-create-form',
  vmCreateName: 'vm-create-name',
  vmCreateCpu: 'vm-create-cpu',
  vmCreateMemory: 'vm-create-memory',
  vmCreateDisk: 'vm-create-disk',
  vmCreateSubmit: 'vm-create-submit',
  /** 行内：选子账号的下拉框（选项的 value 是子账号 ID）和"分配"按钮。 */
  vmAssignSelect: 'vm-assign-select',
  vmAssignSubmit: 'vm-assign-submit',
  vmRestart: 'vm-restart',
  /** 行内"收回"：要再输入一次 VM 名才执行。 */
  vmDestroy: 'vm-destroy',
  vmDestroyConfirm: 'vm-destroy-confirm',
  vmDestroySubmit: 'vm-destroy-submit',
  vmSignInStart: 'vm-sign-in-start',

  // 授权面板（开始授权后出现）
  signInPanel: 'sign-in-panel',
  /** 授权链接：校验通过时是带 href 的 <a>，不通过时只有文字。 */
  signInLink: 'sign-in-link',
  /** 已分配的 VM 授权时链接旁的提示。 */
  signInWarning: 'sign-in-warning',
  signInCode: 'sign-in-code',
  signInSubmit: 'sign-in-submit',
  signInCancel: 'sign-in-cancel',
  /** 进行中、成功、失败（错误码的中文）、已超时、已取消。 */
  signInStatus: 'sign-in-status',

  // 子账号列表（首页和 #/subs 都有）
  subList: 'sub-list',
  /** 一行，带 data-id = 子账号 ID。 */
  subRow: 'sub-row',
  subUsername: 'sub-username',
  /** 启用 / 已停用。 */
  subStatus: 'sub-status',
  /** 分到的 VM 名；没有为空。 */
  subVm: 'sub-vm',
  subCreateForm: 'sub-create-form',
  subCreateUsername: 'sub-create-username',
  subCreatePassword: 'sub-create-password',
  subCreateSubmit: 'sub-create-submit',
  subDisable: 'sub-disable',
  subEnable: 'sub-enable',
  subResetPassword: 'sub-reset-password',
  subDelete: 'sub-delete',

  // 审计
  auditFilterForm: 'audit-filter-form',
  auditFilterCategory: 'audit-filter-category',
  auditFilterVm: 'audit-filter-vm',
  auditFilterSub: 'audit-filter-sub',
  auditFilterSubmit: 'audit-filter-submit',
  auditList: 'audit-list',
  /** 一行，带 data-id = 审计记录 ID。 */
  auditRow: 'audit-row',
  /** 行的摘要文字（种类、动作、指令名、命令等）。 */
  auditSummary: 'audit-summary',
  /** 对话类的行（带 sid）上的"查看对话"按钮。 */
  auditOpenSession: 'audit-open-session',
  auditMore: 'audit-more',
  /** 一个会话的对话视图。 */
  auditSession: 'audit-session',
  /** 对话视图里的一条（消息、缺口或指令）。 */
  auditSessionItem: 'audit-session-item',
  /** 这一条的正文（纯文本）。 */
  auditSessionText: 'audit-session-text',

  // 用量
  usageFilterForm: 'usage-filter-form',
  usageFilterFrom: 'usage-filter-from',
  usageFilterTo: 'usage-filter-to',
  usageFilterSubmit: 'usage-filter-submit',
  usageTable: 'usage-table',
  /** 表头里两栏的标题：管理端统计、VM 上报（接口给的文字）。 */
  usageColManager: 'usage-col-manager',
  usageColReported: 'usage-col-reported',
  usageRow: 'usage-row',

  // 告警
  alertList: 'alert-list',
  /** 一行，带 data-id = 告警 ID。 */
  alertRow: 'alert-row',
  alertMessage: 'alert-message',
  alertResolve: 'alert-resolve',

  // 设置
  settingsForm: 'settings-form',
  settingsSave: 'settings-save',
  settingsRestartRequired: 'settings-restart-required',
  caDownload: 'ca-download',

  // 管理员
  adminList: 'admin-list',
  adminRow: 'admin-row',
  adminCreateForm: 'admin-create-form',
  adminCreateUsername: 'admin-create-username',
  adminCreatePassword: 'admin-create-password',
  adminCreateSubmit: 'admin-create-submit',
  adminDelete: 'admin-delete',
  passwordForm: 'password-form',
  passwordOld: 'password-old',
  passwordNew: 'password-new',
  passwordSubmit: 'password-submit',
} as const;

export type TestId = (typeof IDS)[keyof typeof IDS];

/** Playwright 的选择器：`[data-testid="..."]`。 */
export const tid = (id: TestId): string => `[data-testid="${id}"]`;
