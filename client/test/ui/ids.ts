// 界面测试的接口定义（p1c design.md 决策 14）：第 8–15 组场景测试要断言的元素的 data-testid。
//
// - 实现时在 DOM 上加这些属性；写场景测试的子代理只按这张表找元素（Playwright 的 getByTestId）；
// - 同一类有多个的元素（对话列表项、卡片、后台任务……）共用一个 testid，用 ATTRS 里的 data-* 属性区分；
// - 状态文字（"已连接""已在别处回答"……）按规格原文断言元素的文本，不另设 testid；
// - 表里的名字改了，场景测试和实现要一起改。
//
// 后面注的是用到它的规格需求（specs/desktop-client/spec.md）。

/** 区分同类元素的 data-* 属性。 */
export const ATTRS = {
  /** 对话列表项、消息区：会话的 sid（还没开会话时为空）。 */
  sid: 'data-sid',
  /** 对话列表项：本机的对话 ID。 */
  conversationId: 'data-conversation-id',
  /** 卡片：control_request 的 request_id。 */
  requestId: 'data-request-id',
  /** 工具卡片：工具名（Bash、Read……）。 */
  tool: 'data-tool',
  /** 后台任务列表项：任务 ID。 */
  taskId: 'data-task-id',
  /** 后台任务列表项：running | done。 */
  taskState: 'data-task-state',
  /** 卡片：pending | answered | answered-elsewhere | cancelled。 */
  cardState: 'data-card-state',
  /** assistant 消息：消息的 uuid（分叉点）。 */
  messageUuid: 'data-message-uuid',
  /** 提问卡片的选项、勾选框列表项、MCP/Skill/插件列表项：名字或选项文字。 */
  name: 'data-name',
  /** 统计页的行：day | model | conversation。 */
  statsGroup: 'data-stats-group',
  /** 统计页的行：这一行的键（日期 YYYY-MM-DD、模型名、对话 ID）。 */
  statsKey: 'data-stats-key',
} as const;

export const ids = {
  /** 主窗口根元素（冒烟测试、渲染进程隔离）。 */
  app: 'deepsea-app',

  /** 必须用子账号登录、记住登录的凭据加密保存（p2-manager）。 */
  login: {
    page: 'login-page',
    url: 'login-url',
    username: 'login-username',
    password: 'login-password',
    /** 页面上"会话内容会被记录"的说明。 */
    recordNotice: 'login-record-notice',
    /** 选 CA 证书文件的按钮（文件选择框，stubs.openDialog）。 */
    caPick: 'login-ca-pick',
    /** 选中的 CA 文件路径。 */
    caPath: 'login-ca-path',
    /** 清掉选中的 CA。 */
    caClear: 'login-ca-clear',
    submit: 'login-submit',
    /** 错误提示："用户名或密码不对""尝试次数过多……""账号已停用""证书校验失败""登录已失效，请重新登录"、地址必须以 wss:// 开头。 */
    error: 'login-error',
  },

  /**
   * 安装包里的连接信息损坏（p3b-vm-access）：连接文件在但不合规时整页显示，不显示登录表单（login.page 不存在）。
   * 带合规的连接文件时，登录页上的 login.url、login.caPick、login.caPath、login.caClear 都不存在（count 为 0）。
   */
  bundleBroken: {
    page: 'bundle-broken-page',
    /** 提示原文"安装包里的连接信息损坏，请向管理员重新要一份安装包"。 */
    message: 'bundle-broken-message',
  },

  /** 没有分配 VM（p2-manager）：登录后换票据的结果 vm 为 null 时显示，不显示主界面。 */
  noVm: {
    page: 'no-vm-page',
    /** "管理员还没有给你分配 VM"。 */
    message: 'no-vm-message',
    /** "VM 已被收回"（上一次连接以 4002 关闭时才有）。 */
    reclaimed: 'no-vm-reclaimed',
    retry: 'no-vm-retry',
    /** 这一页上的退出登录。 */
    logout: 'no-vm-logout',
  },

  /** 改密码（p2-manager）：设置里的入口和对话框。 */
  password: {
    /** 设置里"改密码"的入口。 */
    open: 'password-open',
    dialog: 'password-dialog',
    old: 'password-old',
    new: 'password-new',
    confirm: 'password-confirm',
    submit: 'password-submit',
    cancel: 'password-cancel',
    /** 失败的提示："原密码不对""两次输入的新密码不一样""新密码至少 8 位"。成功的"密码已修改"走 main.toast。 */
    error: 'password-error',
  },

  /** 主界面：断线重连和补发、退出登录、通知。 */
  main: {
    /** 登录后的主界面容器；登录页时不存在。 */
    shell: 'main-shell',
    /** 连接状态："已连接""连接断开，正在重连""VM 离线"。 */
    connectionStatus: 'connection-status',
    logout: 'logout',
    openSettings: 'open-settings',
    /** 主菜单按钮和菜单本身（删掉的功能）。 */
    menuButton: 'main-menu-button',
    menu: 'main-menu',
    /** 应用内的提示条：没连上、切换失败、要改名、"有一个请求在等你回答"等。 */
    toast: 'toast',
  },

  /** 对话列表：新建对话、自动起标题、删除对话。 */
  conversations: {
    list: 'conversation-list',
    /** 列表项，带 ATTRS.conversationId、ATTRS.sid。 */
    item: 'conversation-item',
    /** 列表项里的标题。 */
    title: 'conversation-title',
    newButton: 'new-conversation',
    /** 列表项上的删除，以及确认框的确定。 */
    delete: 'conversation-delete',
    deleteConfirm: 'conversation-delete-confirm',
  },

  /** 新建对话的设置：新建对话、按对话禁用 Skill 和 MCP 服务器。 */
  newChat: {
    cwd: 'new-chat-cwd',
    model: 'new-chat-model',
    effort: 'new-chat-effort',
    /** 权限模式：auto | default | bypassPermissions。 */
    permissionMode: 'new-chat-permission-mode',
    planMode: 'new-chat-plan-mode',
    /** 打开这个对话的 Skill 和 MCP 选择。 */
    capsToggle: 'chat-caps-toggle',
    /** 勾选框，带 ATTRS.name；勾掉表示这个对话不用。 */
    skillCheckbox: 'chat-skill-checkbox',
    mcpCheckbox: 'chat-mcp-checkbox',
  },

  /** 输入框：中途插话、没连上时发消息、斜杠命令、上传文件。 */
  composer: {
    input: 'composer-input',
    send: 'composer-send',
    /** 停止按钮：只在一轮进行中显示。 */
    stop: 'composer-stop',
    /** "运行中"的状态显示。 */
    running: 'composer-running',
    /** 选文件上传（stubs.openDialog）。 */
    attach: 'composer-attach',
    /** 点 attach 后弹出的菜单里的"上传文件"：弹文件选择框，选文件（不是文件夹）（上传文件）。 */
    attachFile: 'composer-attach-file',
    /** 待发消息里附上的文件，带 ATTRS.name。 */
    attachment: 'composer-attachment',
    /** 斜杠命令列表（删掉的功能），列表项带 ATTRS.name（如 /usage）。 */
    slashMenu: 'slash-menu',
    slashItem: 'slash-item',
  },

  /** 回复区：流式显示回复、显示思考摘要、一轮结束、停止、重建、分叉、本轮改过的文件、额度用完。 */
  messages: {
    list: 'message-list',
    user: 'message-user',
    /** assistant 回复文本，带 ATTRS.messageUuid。 */
    assistant: 'message-assistant',
    /** 工具调用卡片，带 ATTRS.tool；里面的命令原文和工具结果。 */
    toolCall: 'tool-call',
    toolInput: 'tool-input',
    toolResult: 'tool-result',
    /** 思考块：折叠按钮和内容。 */
    thinking: 'thinking-block',
    thinkingToggle: 'thinking-toggle',
    thinkingBody: 'thinking-body',
    /** 一轮结束后的花费（美元）。 */
    turnCost: 'turn-cost',
    /** "已停止"。 */
    stopped: 'turn-stopped',
    /** "有一段输出没收到"。 */
    gapNotice: 'gap-notice',
    /** "Claude 的使用额度已用完，请稍后再试或联系管理员"。 */
    quotaNotice: 'quota-notice',
    /** assistant 消息上的"从这里分叉"。 */
    fork: 'message-fork',
    /** 一轮结束后"改过的文件"列表和其中的一项（带 ATTRS.name）。 */
    changedFiles: 'changed-files',
    changedFile: 'changed-file',
    /** 回复里的链接（外部链接和授权链接）。 */
    link: 'message-link',
    /** 授权链接卡片。 */
    authLinkCard: 'auth-link-card',
  },

  /** 卡片：审批、提问和计划卡片、卡片在别处结束时收起、接回时有待回答的请求。 */
  cards: {
    /** 其他工具的审批卡片，带 ATTRS.requestId、ATTRS.tool、ATTRS.cardState。 */
    permission: 'permission-card',
    allow: 'permission-allow',
    deny: 'permission-deny',
    alwaysAllow: 'permission-always-allow',
    /** 卡片上的状态文字："已在别处回答""已作废"。 */
    status: 'card-status',
    /** AskUserQuestion 卡片和选项（带 ATTRS.name）、提交、跳过。 */
    question: 'question-card',
    questionOption: 'question-option',
    questionSubmit: 'question-submit',
    questionSkip: 'question-skip',
    /** ExitPlanMode 卡片：计划正文、批准、打回（意见输入框和提交）。 */
    plan: 'plan-card',
    planBody: 'plan-body',
    planApprove: 'plan-approve',
    planReject: 'plan-reject',
    planFeedback: 'plan-feedback',
    planRejectSubmit: 'plan-reject-submit',
  },

  /** 对话进行中的切换：切换模型、effort 和权限模式。 */
  controls: {
    model: 'chat-model',
    effort: 'chat-effort',
    permissionMode: 'chat-permission-mode',
    /** 模型选择里的一项，带 ATTRS.name（模型列表）。 */
    modelOption: 'model-option',
    /** 模型选择里填自定义模型 ID 的输入框，回车提交（切换失败的场景要选 claude 不认的模型）。 */
    modelCustom: 'model-custom',
  },

  /** 后台任务。 */
  tasks: {
    list: 'task-list',
    /** 列表项，带 ATTRS.taskId、ATTRS.taskState；里面有任务说明。 */
    item: 'task-item',
    description: 'task-description',
    stop: 'task-stop',
    viewOutput: 'task-view-output',
    outputPanel: 'task-output-panel',
  },

  /** 历史对话。 */
  history: {
    open: 'history-open',
    list: 'history-list',
    /** 列表项，带 ATTRS.conversationId；标题和最后修改时间。 */
    item: 'history-item',
    title: 'history-title',
    mtime: 'history-mtime',
    resume: 'history-resume',
  },

  /** 旁问面板（/btw）。 */
  btw: {
    panel: 'btw-panel',
    answer: 'btw-answer',
  },

  /** 上下文用量和明细（/context）。 */
  context: {
    /** 输入框旁的上下文用量：已用 token / 窗口大小。 */
    usage: 'context-usage',
    panel: 'context-panel',
    /** 明细里的一项，带 ATTRS.name（类别）。 */
    category: 'context-category',
  },

  /** 统计页（/usage、/cost）：花费和 token 统计。 */
  stats: {
    page: 'stats-page',
    /** 一行，带 ATTRS.statsGroup、ATTRS.statsKey；下面是这一行的各个数字。 */
    row: 'stats-row',
    rowModel: 'stats-row-model',
    input: 'stats-input',
    output: 'stats-output',
    cacheWrite: 'stats-cache-write',
    cacheRead: 'stats-cache-read',
    total: 'stats-total',
    cost: 'stats-cost',
  },

  /** /status 面板：只有 claude 的版本和连接状态。 */
  status: {
    panel: 'status-panel',
    claudeVersion: 'status-claude-version',
    connection: 'status-connection',
  },

  /** 设置页：附加说明、Skill、MCP 和插件管理、删掉的功能。 */
  settings: {
    page: 'settings-page',
    close: 'settings-close',
    /** 设置页的分页按钮，带 ATTRS.name（general | skills | mcp | plugins）。 */
    tab: 'settings-tab',
    /** "给 Claude 的额外说明"输入框和旁边的"只对新对话生效"。 */
    appendSystemPrompt: 'settings-append-system-prompt',
    appendSystemPromptHint: 'settings-append-system-prompt-hint',
    /** 列表项都带 ATTRS.name。 */
    skillList: 'skill-list',
    skillItem: 'skill-item',
    skillAdd: 'skill-add',
    skillRemove: 'skill-remove',
    mcpList: 'mcp-list',
    /** MCP 列表项；里面的 env 名、header 名。 */
    mcpItem: 'mcp-item',
    mcpEnvName: 'mcp-env-name',
    mcpHeaderName: 'mcp-header-name',
    mcpRemove: 'mcp-remove',
    /** 删除 Skill、MCP 服务器前的确认框里的"删除"（Skill、MCP 和插件管理）。 */
    removeConfirm: 'caps-remove-confirm',
    /** 点 MCP 列表项打开的详情：命令或地址、env 名、header 名，不含值（MCP 凭据不经命令行、不回传）。按 Esc 关闭。 */
    mcpDetail: 'mcp-detail',
    /** 添加 MCP 的表单：名字、命令、env（每行 KEY=VALUE）、headers（每行 Name: value）、提交。 */
    mcpAdd: 'mcp-add',
    mcpAddName: 'mcp-add-name',
    mcpAddCommand: 'mcp-add-command',
    mcpAddEnv: 'mcp-add-env',
    mcpAddHeaders: 'mcp-add-headers',
    mcpAddSubmit: 'mcp-add-submit',
    pluginList: 'plugin-list',
    pluginItem: 'plugin-item',
  },

  /** 文件面板：下载文件。 */
  files: {
    panelOpen: 'files-open',
    panel: 'files-panel',
    /** 列表项，带 ATTRS.name。 */
    item: 'file-item',
    download: 'file-download',
  },
} as const;

type Leaves<T> = T extends string ? T : { [K in keyof T]: Leaves<T[K]> }[keyof T];

/** 表里所有的 testid。 */
export type TestId = Leaves<typeof ids>;

/** 列出表里所有的 testid（检查有没有重复）。 */
export function allTestIds(): TestId[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') out.push(v);
    else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) walk(x);
  };
  walk(ids);
  return out as TestId[];
}
