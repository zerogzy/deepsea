# p1c-desktop-client 审查记录

## 场景对照

本变更三份规格的全部场景（128 个）和对应的测试。测试名按「能力 / 需求 / 场景名」或「需求 / 场景名」写；表里只写文件，到文件里按场景名搜。

- 路径前缀：
  - agent-session、session-approval：`agent/test/scenarios/`；
  - desktop-client：`client/test/scenarios/`；
  - `vm-scripts/`：`client/test/vm-scripts/`，在开发 VM 上跑。
- 一个场景对应两个文件时，`*.int.test.ts` 测主进程和中转端之间的协议，`*.ui.test.ts` 测界面。
- 中转端的端到端测试在 `packages/cli/test/e2e/p1c-agent.e2e.test.ts`，桌面应用的在 `client/test/e2e/desktop.e2e.test.ts`。它们不在下表里，覆盖面见 tasks.md 16.1。

### agent-session

| 需求 / 场景 | 测试文件 |
|---|---|
| 开会话 / 开一个新会话 | agent-session/open-send.int.test.ts |
| 开会话 / 工作目录不存在 | agent-session/open-send.int.test.ts |
| 开会话 / 带模型和 effort | agent-session/open-send.int.test.ts |
| 开会话 / 参数取值不合法 | agent-session/open-send.int.test.ts |
| 列出会话 / 列出会话 | agent-session/dormant.int.test.ts、agent-session/list-permissions.int.test.ts |
| 列出会话 / 有待回答的请求 | agent-session/approval.int.test.ts |
| 列出会话 / 列出会话的设置 | agent-session/stop-and-list.int.test.ts |
| 列出会话 / 后台任务数 | agent-session/stop-and-list.int.test.ts |
| 接上一个旧对话 / 接上一个已关闭的对话 | agent-session/resume-attach.int.test.ts |
| 接上一个旧对话 / 对话不存在 | agent-session/resume-attach.int.test.ts |
| 同一个对话同时只有一个会话 / 打开一个正在回复的对话 | agent-session/resume-attach.int.test.ts |
| 同一个对话同时只有一个会话 / 打开一个已休眠的对话 | agent-session/dormant.int.test.ts |
| 轮次的开始和结束 / 一轮进行中再发一条消息 | agent-session/turns.int.test.ts |
| 轮次的开始和结束 / claude 自己开的新一轮 | agent-session/turns.int.test.ts |
| 轮次的开始和结束 / 中断 claude 自己开的一轮 | agent-session/turns.int.test.ts |
| 默认系统提示和思考摘要 / 开新对话 | agent-session/open-options.int.test.ts |
| 默认系统提示和思考摘要 / 休眠后唤醒 | agent-session/open-options.int.test.ts |
| 默认系统提示和思考摘要 / 收到思考摘要 | agent-session/open-options.int.test.ts |
| 附加系统提示 / 带附加系统提示 | agent-session/open-options.int.test.ts |
| 附加系统提示 / 休眠后接上仍带同一份 | agent-session/open-options.int.test.ts |
| 附加系统提示 / 附加系统提示不合法 | agent-session/open-options.int.test.ts、agent-session/open-params.test.ts |
| 按对话禁用 Skill / 禁用两个 Skill | agent-session/open-options.int.test.ts |
| 按对话禁用 Skill / 休眠后接上仍禁用 | agent-session/open-options.int.test.ts |
| 按对话禁用 Skill / Skill 名不合法 | agent-session/open-options.int.test.ts、agent-session/open-params.test.ts |
| 按对话禁用 MCP 服务器 / 禁用两个 MCP 服务器 | agent-session/open-options.int.test.ts |
| 按对话禁用 MCP 服务器 / 同时禁用 Skill 和 MCP 服务器 | agent-session/open-options.int.test.ts |
| 按对话禁用 MCP 服务器 / 休眠后接上仍禁用 | agent-session/open-options.int.test.ts |
| 按对话禁用 MCP 服务器 / 服务器名不合法 | agent-session/open-options.int.test.ts、agent-session/open-params.test.ts |
| 分叉对话 / 分叉一个对话 | agent-session/fork.int.test.ts |
| 分叉对话 / 分叉正在回复的对话 | agent-session/fork.int.test.ts |
| 分叉对话 / 分叉后接上 | agent-session/fork.int.test.ts |
| 分叉对话 / 分叉后还没发消息就休眠 | agent-session/fork.int.test.ts |
| 分叉对话 / 分叉点不在对话里 | agent-session/fork.int.test.ts |
| 分叉对话 / 分叉参数不合法 | agent-session/fork.int.test.ts、agent-session/open-params.test.ts |
| 停止时一并停掉后台任务 / 回复进行中停止 | agent-session/stop-and-list.int.test.ts |
| 停止时一并停掉后台任务 / 空闲时停掉后台任务 | agent-session/stop-and-list.int.test.ts |
| 停止时一并停掉后台任务 / 停止指令被拒绝 | agent-session/stop-and-list.int.test.ts |
| 停止时一并停掉后台任务 / 休眠时停止 | agent-session/stop-and-list.int.test.ts |
| 停止时一并停掉后台任务 / stopTasks 不是布尔值 | agent-session/stop-and-list.int.test.ts、agent-session/interrupt-params.test.ts |

### session-approval

| 需求 / 场景 | 测试文件 |
|---|---|
| 列出待回答的请求 / 有一个待回答的请求 | session-approval/pending-requests.int.test.ts |
| 列出待回答的请求 / 没订阅过的使用端拿到请求并回答 | session-approval/pending-requests.int.test.ts |
| 列出待回答的请求 / 回答之后 | session-approval/pending-requests.int.test.ts |
| 列出待回答的请求 / 会话已休眠 | session-approval/pending-requests.int.test.ts |
| 列出待回答的请求 / 会话不存在 | session-approval/pending-requests.int.test.ts |

### desktop-client

| 需求 / 场景 | 测试文件 |
|---|---|
| 必须先登录 / 首次启动 | desktop-client/login.ui.test.ts |
| 必须先登录 / 登录成功 | desktop-client/login.ui.test.ts |
| 必须先登录 / token 不对 | desktop-client/login.ui.test.ts |
| 必须先登录 / 地址不对 | desktop-client/login.ui.test.ts |
| 必须先登录 / 证书校验失败 | desktop-client/login.ui.test.ts |
| 登录信息加密保存 / 保存的文件里没有 token 原文 | desktop-client/login.ui.test.ts |
| 登录信息加密保存 / 重启后自动连接 | desktop-client/login.ui.test.ts |
| 登录信息加密保存 / 退出登录 | desktop-client/login.ui.test.ts |
| 登录信息加密保存 / 保存的 token 被拒绝 | desktop-client/login.ui.test.ts |
| 登录信息加密保存 / 系统加密存储不可用 | desktop-client/login.ui.test.ts |
| 断线重连和补发 / 回复中断线后恢复 | desktop-client/chat-connection.int.test.ts、desktop-client/chat-connection.ui.test.ts |
| 断线重连和补发 / VM 离线 | desktop-client/chat-connection.ui.test.ts |
| 断线重连和补发 / 没连上时发消息 | desktop-client/chat-connection.int.test.ts、desktop-client/chat-connection.ui.test.ts |
| 新建对话 / 选好设置后发第一条消息 | desktop-client/chat-basic.int.test.ts、desktop-client/chat-basic.ui.test.ts |
| 新建对话 / 打开计划模式 | desktop-client/chat-basic.int.test.ts |
| 流式显示回复 / 单轮回复 | desktop-client/chat-basic.int.test.ts、desktop-client/chat-basic.ui.test.ts |
| 流式显示回复 / 工具调用 | desktop-client/chat-basic.int.test.ts、desktop-client/chat-basic.ui.test.ts |
| 显示思考摘要 / 思考摘要 | desktop-client/chat-basic.int.test.ts、desktop-client/chat-thinking.ui.test.ts |
| 回复中追加消息 / 中途插话 | desktop-client/chat-basic.int.test.ts、desktop-client/chat-basic.ui.test.ts |
| 一轮结束 / 回复结束 | desktop-client/chat-turn.int.test.ts、desktop-client/chat-turn.ui.test.ts |
| 一轮结束 / 有后台任务时不算结束 | desktop-client/chat-turn.int.test.ts |
| claude 自己开的新一轮 / 后台任务完成后 claude 自己回复 | desktop-client/chat-turn.int.test.ts、desktop-client/chat-turn.ui.test.ts |
| 停止 / 回复进行中停止 | desktop-client/chat-turn.int.test.ts、desktop-client/chat-turn.ui.test.ts |
| 审批、提问和计划卡片 / 允许 | desktop-client/chat-cards.int.test.ts、desktop-client/chat-cards.ui.test.ts |
| 审批、提问和计划卡片 / 拒绝 | desktop-client/chat-cards.int.test.ts |
| 审批、提问和计划卡片 / 本次对话总是允许 | desktop-client/chat-cards.int.test.ts |
| 审批、提问和计划卡片 / 回答提问 | desktop-client/chat-cards.int.test.ts、desktop-client/chat-cards.ui.test.ts |
| 审批、提问和计划卡片 / 批准计划 | desktop-client/chat-cards.int.test.ts、desktop-client/chat-cards.ui.test.ts |
| 卡片在别处结束时收起 / 另一个使用端回答了 | desktop-client/chat-cards.int.test.ts、desktop-client/chat-cards.ui.test.ts |
| 卡片在别处结束时收起 / 请求作废 | desktop-client/chat-cards.int.test.ts、desktop-client/chat-cards.ui.test.ts |
| 切换模型、effort 和权限模式 / 切换成功 | desktop-client/chat-controls.int.test.ts、desktop-client/chat-controls.ui.test.ts |
| 切换模型、effort 和权限模式 / 切换失败 | desktop-client/chat-controls.int.test.ts、desktop-client/chat-controls.ui.test.ts |
| 后台任务 / 停掉一个后台任务 | desktop-client/chat-controls.int.test.ts、desktop-client/chat-controls.ui.test.ts |
| 后台任务 / 查看任务输出 | desktop-client/chat-controls.ui.test.ts |
| 关掉应用对话不停 / 回复中退出应用 | desktop-client/resume-reattach.int.test.ts、desktop-client/resume-restart.ui.test.ts |
| 关掉应用对话不停 / 重新启动后接回 | desktop-client/resume-reattach.int.test.ts、desktop-client/resume-restart.ui.test.ts |
| 关掉应用对话不停 / 接回时有待回答的请求 | desktop-client/resume-reattach.int.test.ts、desktop-client/resume-restart.ui.test.ts |
| 事件超出保留范围时从会话记录重建 / 缺口超出保留范围 | desktop-client/resume-gap.int.test.ts、desktop-client/resume-gap.ui.test.ts |
| 历史对话 / 列出历史对话 | desktop-client/resume-conversations.ui.test.ts |
| 历史对话 / 继续一个历史对话 | desktop-client/resume-conversations.ui.test.ts |
| 分叉 / 从一条回复分叉 | desktop-client/resume-conversations.int.test.ts、desktop-client/resume-conversations.ui.test.ts |
| 删除对话 / 删除一个对话 | desktop-client/resume-conversations.int.test.ts、desktop-client/resume-conversations.ui.test.ts |
| 自动起标题 / 第一轮结束后起标题 | desktop-client/exec-cli.int.test.ts、desktop-client/exec-cli.ui.test.ts |
| 旁问 / 旁问 | desktop-client/exec-cli.int.test.ts、desktop-client/exec-cli.ui.test.ts |
| 本轮改过的文件 / 一轮里新建了文件 | desktop-client/exec-cli.int.test.ts、desktop-client/exec-cli.ui.test.ts |
| 上传文件 / 选择文件上传 | desktop-client/files.ui.test.ts |
| 上传文件 / 同名文件已存在 | desktop-client/files.ui.test.ts |
| 上传文件 / 拖放文件夹 | desktop-client/files.ui.test.ts |
| 只上传用户选中的文件 / 请求上传没选过的文件 | desktop-client/files.ui.test.ts |
| 只上传用户选中的文件 / 选过的文件可以上传 | desktop-client/files.ui.test.ts |
| 下载文件 / 下载一个文件 | desktop-client/files.ui.test.ts |
| 下载文件 / 文件名在本机不能用 | desktop-client/files.int.test.ts |
| Skill、MCP 和插件管理 / 添加一个 Skill | desktop-client/caps-cli.int.test.ts、desktop-client/caps.ui.test.ts |
| Skill、MCP 和插件管理 / 删除一个 MCP 服务器 | desktop-client/caps-cli.int.test.ts、desktop-client/caps.ui.test.ts |
| Skill、MCP 和插件管理 / 列出插件 | desktop-client/caps-cli.int.test.ts、desktop-client/caps.ui.test.ts |
| MCP 凭据不经命令行、不回传 / 添加带 env 的 MCP 服务器 | desktop-client/caps-cli.int.test.ts、desktop-client/caps.ui.test.ts |
| MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置 | desktop-client/caps-cli.int.test.ts、desktop-client/caps.ui.test.ts、vm-scripts/caps.linux.test.ts |
| 按对话禁用 Skill 和 MCP 服务器 / 禁用后开对话 | desktop-client/caps.ui.test.ts |
| 按对话禁用 Skill 和 MCP 服务器 / 对话开始后不能改 | desktop-client/caps.ui.test.ts |
| 附加说明 / 新对话带上额外说明 | desktop-client/caps.ui.test.ts |
| 附加说明 / 改了说明不影响已有对话 | desktop-client/caps.ui.test.ts |
| 附加说明 / 设置页的提示 | desktop-client/caps.ui.test.ts |
| 花费和 token 统计 / 一轮之后的统计 | desktop-client/exec-stats.ui.test.ts、desktop-client/exec-usage.int.test.ts |
| 花费和 token 统计 / 输入 /usage 或 /cost | desktop-client/exec-stats.ui.test.ts |
| 上下文用量和明细 / 上下文明细 | desktop-client/exec-cli.int.test.ts、desktop-client/exec-cli.ui.test.ts |
| 不显示 Claude 账号信息和额度 / 收到额度事件 | desktop-client/exec-cli.ui.test.ts、desktop-client/exec-usage.int.test.ts |
| 不显示 Claude 账号信息和额度 / 额度用完 | desktop-client/exec-cli.ui.test.ts、desktop-client/exec-usage.int.test.ts |
| 不显示 Claude 账号信息和额度 / 模型列表 | desktop-client/exec-cli.int.test.ts、desktop-client/exec-models.ui.test.ts、vm-scripts/models.linux.test.ts |
| 不显示 Claude 账号信息和额度 / /status | desktop-client/exec-cli.int.test.ts、desktop-client/exec-cli.ui.test.ts |
| 删掉的功能 / 设置页和菜单 | desktop-client/removed.ui.test.ts |
| 删掉的功能 / 渲染进程拿不到这些接口 | desktop-client/removed.ui.test.ts |
| 渲染进程隔离 / 渲染进程里没有 Node | desktop-client/isolation.ui.test.ts |
| 渲染进程隔离 / 窗口设置 | desktop-client/isolation.ui.test.ts |
| 渲染进程隔离 / 打开新窗口 | desktop-client/isolation.ui.test.ts |
| 外部链接和授权链接 / 点击 https 链接 | desktop-client/links.ui.test.ts |
| 外部链接和授权链接 / 点击其他协议的链接 | desktop-client/links.ui.test.ts |
| 外部链接和授权链接 / Claude 的登录链接 | desktop-client/links.ui.test.ts |
| 凭据不进日志和数据文件 / 登录并添加 MCP 后 | desktop-client/secrets.ui.test.ts（另有脱敏层的 log-redact.test.ts） |
| 便携版 / 打包产物 | desktop-client/package.ui.test.ts |
| 便携版 / 不调写注册表的接口 | desktop-client/package.ui.test.ts |
| 数据目录 / 默认的数据目录 | desktop-client/userdata.test.ts |
| 数据目录 / 改到别的目录 | desktop-client/userdata.ui.test.ts（送审前补的，见下） |
| 通知 / 窗口不在前台时一轮结束 | desktop-client/notify.ui.test.ts |
| 通知 / 系统通知发不出来 | desktop-client/notify.ui.test.ts |

送审前对照时发现缺的：
- 「数据目录 / 改到别的目录」原来没有测试。第 8 组只把「默认的数据目录」写成了单元测试，15.4 的自查也误记成两个场景都在 `userdata.test.ts`。
- 送审前由子代理补了 `userdata.ui.test.ts`。

## 第 1 轮（审查起点：中转端和协议从提案 75fe726 算，客户端从原样导入 0e696fa 算，到 4509dfd）

按模块派了 4 个审查子代理，每个都做功能审查和安全审查。下面「对应提交」一栏在返工后补上。

### 中转端和协议（A）

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| A1 | `send` 把 inTurn 置 true 后，上一轮迟到的 result 又把它清掉，到新一轮 init 之前的毫秒级窗口里显示 idle，这时的 interrupt 直接回 `{}` | 可不改（待确认） | 不采纳 | 窗口只在上一轮 result 和下一条 send 几乎同时到时出现，宽度是毫秒级，没在 VM 上复现过；出现时用户再按一次停止就能停下。修它要多加一个状态，留到出现实际问题再改。已记入 16.5 报告 |
| A2 | `stopTasks: true` 时中断失败就直接返回，后台任务不停 | 可不改 | 不采纳 | 规格没写中断失败时要不要继续停任务，属于对外可见的行为，交给用户在 16.5 决定 |
| A3 | 几个待回答的请求合起来超过 16 MiB 时，`pendingRequests` 整个换成 INTERNAL | 可不改 | 不采纳 | 要改规格（截断或逐个取），概率极低，记下留到以后 |
| A4 | `agent.ts` 文件头的 RPC 说明没跟上新参数和 pendingRequests | 可不改 | 采纳 | 04bbdbb |
| A-范围外 | interrupt 超时回 INTERNAL，其他控制指令回 CONTROL_FAILED | — | 范围外 | P1a 起就是这样，记入 16.5 报告 |

### 客户端主进程（M）

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| M1 | 中转端丢了会话（重启）后桥接不复位，之后每次发消息都 NO_SUCH_SESSION；resume 清掉的 sid 桥接也没丢 | 必须改 | 采纳 | eaf9765 |
| M2 | 重开应用时一轮已结束但有后台任务，tracker.resume 把 resultSeen 置 false，任务停掉后这一轮永不结束 | 必须改 | 采纳 | 89ba854 |
| M3 | 连上时 VM 已经离线，应用显示已连接 | 建议改 | 不采纳 | 根因是网关在使用端连上时不发当前的 agent_status（manager 的 router），不在本变更的范围；在使用端加探测超出 design 决策 3「网关报告离线 → 提示」。记入 16.5 报告，建议在管理端修 |
| M4 | `app:thumb` 读渲染层给的任意本地图片 | 建议改 | 采纳 | 先查上传白名单：d16a97a |
| M5 | 上传打开失败时本地文件句柄泄漏 | 建议改 | 采纳 | 7addf8f |
| M6 | 保存登录信息抛错时，已连上的 client 泄漏 | 建议改 | 采纳 | 1e235e9 |
| M7 | 「本轮改过的文件」只报本窗口发起的一轮 | 建议改 | 采纳 | 规格「本轮改过的文件」没有例外：0d458d0，测试 9864a4c |
| M8 | 崩溃对话框里的堆栈没脱敏 | 可不改 | 采纳 | 一行，不加分支：aad72ac |
| M9 | MCP 名、插件 id 允许 `-` 开头，会被当成命令行选项 | 可不改 | 采纳 | 改正则，不许 `-` 开头：5648398 |
| M10 | 通知连续失败时 focus 监听累积 | 可不改 | 采纳 | 090e9cf |
| M11 | 本机不能用的文件名要到保存框之后才提示 | 可不改 | 采纳 | d80306f，测试 e412d58 |
| M12 | 便携版通知可能被系统静默丢掉、不触发 failed | 待确认 | 不采纳 | 要在真机上用便携版实测，记入 16.5 报告 |
| M-范围外 | 预览缓存路径能被 VM 文件名里的 `..\` 带出缓存目录；`CR_DEVTOOLS` 在打包版也生效 | — | 范围外 | 上游原有，记入 16.5 报告 |

### 客户端渲染层（R）

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| R1 | 回退和编辑后消息仍发到旧会话，备份和原对话共用同一个会话 | 必须改 | 采纳 | 9b4a79b，测试 2c7218b。去掉「清掉 moorSid、lastSeq」那两句时测试仍通过：原会话已经关掉，主进程那边也忘了绑定，下一条照样开新会话，界面和 RPC 都看不出差别；两句保留，让本地记录和实际一致。测试中发现一轮结束后用户消息的按钮要整片重画才出现（上游原有），修在 632dcbb，回归测试 c4c5302 |
| R2 | 雾灰主题侧栏底部显示「未配置服务器」 | 建议改 | 采纳 | 9be0b39 |
| R3 | 设置页留着「测试连接」按钮，点了卡在「连接中…」 | 建议改 | 采纳 | 属于决策 11 应删的连接设置：7274144，测试 0d98be3 |
| R4 | 新对话页的模型、effort、工作目录两套控件不同步，发出的和界面显示的不一样 | 建议改 | 采纳 | fca01c4，测试 9024480 |
| R5 | 分叉、回退、从历史导入的对话没记下附加说明 | 建议改 | 采纳 | 规格「附加说明」要求记下对话开始时的那一份。回退、编辑的备份是整份复制，本来就带着；分支、/fork、/subtask、导入补上，没记的旧对话在第一次开会话时补记：abbba5c，测试 d4e5bdd |
| R6 | 没连上时发送，引用卡片丢了 | 建议改 | 采纳 | 7e1ff93，测试 1d747f0 |
| R7 | 停止没发出去时界面照样显示已停止 | 建议改 | 采纳 | 3cde2ef，测试 9730535 |
| R8 | CSP 的 connect-src 还允许 ws/wss，img-src 允许 https，回复里的远程图片能把内容带出去 | 建议改 | 不采纳，待用户决定 | 决策 12 写明「CSP 保持原样」，改它是安全设计的修改，按 CLAUDE.md 要先问用户。记入 16.5 报告 |
| R9 | 斜杠命令列表没挡 claude 返回的 login、logout、upgrade | 建议改（待确认） | 采纳 | 不管真实 claude 返回不返回，都加进 HIDDEN_CMDS 作兜底：80c31eb，测试 826a610 |
| R10 | 删功能留下的死代码和样式 | 可不改 | 采纳 | 意见里的 `.pv-frame` 还在用（preview.js 预览网页），保留；其余删掉：f17d9a8 |
| R11 | 计划在别处批准后，本窗口仍是计划模式 | 可不改 | 采纳 | settled 不带批准还是打回，改为看 ExitPlanMode 的工具结果：不是报错就是已批准：b3c46c7，测试 451b643 |
| R-范围外 | thumb 读任意路径（同 M4）；settleMerged 的判定时机 | — | — | thumb 按 M4 改；settleMerged 是上游做法，不改 |

### 测试和测试工具（T）

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| T1 | /usage、/cost、/status「不发给 claude」的断言没有同步，异步先 open 再 send 的错误实现照样通过 | 建议改 | 采纳 | 由子代理改：8771ed7 |
| T2 | 端到端「回复中退出应用」没断言关掉应用时这一轮还在进行 | 建议改 | 采纳 | 由子代理改：98e477f |
| T3 | 端到端删 VM 上目录和会话记录的清理先于停 claude 执行 | 建议改 | 采纳 | 由子代理改：98e477f |
| T4 | 多次启动应用的界面用例可能超 10 秒预算又没注释 | 建议改（待确认） | 采纳 | 实测后超出的补注释。实测都在 10 秒内，不用补，没有提交 |
| T5 | userdata.ui 只比目录存不存在，目录原本就在时查不出写入 | 可不改 | 采纳 | 改为比较文件列表：d52b32a |
| T6 | 「系统加密存储不可用」断言偏弱 | 可不改 | 采纳 | 对照规格的 THEN 补断言：170d671 |
| T7 | 端到端轮询 VM 进程数没有间隔 | 可不改 | 采纳 | 98e477f |
| T8 | 端到端从 VM 拿回的脚本路径校验太宽 | 可不改 | 采纳 | 98e477f |
| T9 | secrets.ui 用例依赖顺序 | 可不改 | 不采纳 | 一个文件只启动一次应用是有意的，文件里写明了顺序 |
| T10 | package.ui 让 electron-builder 读写 %LOCALAPPDATA% 下的缓存 | 可不改 | 采纳 | 改为用 node_modules 里的 electron（electronDist），不下载也不写缓存：56482ab |
| T11 | userdata.test.ts 测试名不带「desktop-client /」前缀 | 可不改 | 不采纳 | desktop-client 目录下的测试名都按「需求 / 场景」写，不带能力名，这个文件和它们一致 |
| T-范围外 | exec-cli.ui 注释说 /status 会留下遮挡层 | — | 采纳 | 查实：/status 是普通弹窗，有「关闭」按钮、Esc 能关，留在界面上是测试没关它，不是应用的问题。改为测试结尾关掉弹窗，去掉排序依赖（子代理改）：2631991 |

## 第 2 轮（审查起点 4509dfd，到 7d2fdf2）

派了功能审查、安全审查各一个子代理，都拿到第 1 轮的意见和处理结果。

### 功能（F）

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| F1 | 换了会话后翻译器里旧会话的待回答请求、在跑任务和 tasksHint 不清，新会话的一轮永不结束 | 必须改 | 采纳 | 三处给对话绑 sid 的地方统一走 bindSid，sid 变了就清：308d894 |
| F2 | 停止失败只覆盖了中转端很快回错误：超时时界面先收尾、后提示再点一次；会话已结束时也提示再点；中断成功只有停任务失败时提示「没发出去」 | 建议改 | 部分采纳 | 会话已没了按已停止收尾；兜底计时改为停止请求成功后才开始，已收尾的不再提示；提示文字改为「停止没有完成」，两种 CONTROL_FAILED 都说得通（再点一次停止时一轮已不在进行，会直接收尾）。区分「中断失败」和「停任务失败」要中转端在错误里带上是哪一步，属于改协议，不在本轮做，记入 16.5 报告：8714329 |
| F3 | 接回的一轮开始时间取接回那一刻，应用关着期间改的文件不报 | 建议改（待确认） | 不采纳，待用户决定 | 要报全得把开始时间从渲染层带过去并换算 VM 时钟，属于规格没写到的扩展；先在代码注释里如实写明限制：0112515。记入 16.5 报告 |
| F4 | cwdOf 夹在 sessionOf 的注释和函数之间 | 可不改 | 采纳 | 410679b |
| F5 | 没连上时不能回退（行为变化）；等确认期间开始了新的一轮仍会关会话 | 可不改（待确认） | 采纳 | 主进程关会话前不管连没连上都先忘掉绑定，回退不再因没连上被拒，恢复原来的行为，关不掉的旧会话等 VM 空闲回收；确认后再查一次是否在一轮中：13c2bbb |
| F6 | 上传流在 VM 那边打开期间本地打开失败成为未捕获异常 | 可不改 | 采纳 | 一行，不加分支：c31d3b9 |
| F7 | userdata.ui 比对真实 %APPDATA%，开着正式版应用时会误报 | 可不改（待确认） | 不采纳 | 第 1 轮 T5 要求的就是查真实目录有没有被写；开着正式版跑界面测试属于环境问题，失败信息会指出是哪个目录变了 |
| F-范围外 | claude 带着后台任务退出时 runningTasks 不清（F1 的改法一并修掉）；run 重试时 fork 可能开两次 | — | 范围外 | 前者随 F1 修了；后者概率极低，记入 16.5 报告 |

### 安全（S）

没有意见。

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| X1（范围外） | 预览缓存：下载前的 existsSync/statSync 已用指到缓存目录外的路径，大小相同时会把本机文件当成已缓存显示 | 可不改（待确认） | 范围外 | 第 1 轮 M-范围外的补充，上游原有；写文件一面已被下载时的文件名检查挡住。记入 16.5 报告 |

## 第 3 轮（审查起点 7d2fdf2，到 ccf4cd6）

派了一个子代理，功能审查和安全审查一起做，拿到前两轮的意见和处理结果。安全必查项没有意见；对第 2 轮 F3、F7、X1 的不采纳理由没有异议。

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| G1 | F2 的「兜底计时改到停止请求成功之后」没有测试守着；F5 的确认后再查也没有测试 | 建议改 | 采纳前一半 | 子代理补「停止请求一直没有回音时拨过 12 秒不收尾」的界面用例：bbdeede。F5 的再查是可不改，等确认期间恰好开始一轮的时机在界面测试里不好稳定构造，不补 |
| G2 | interrupt 用默认 30 秒期限，中转端逐条停任务时这边先超时；没连上时提示里是英文类型名 | 建议改（待确认） | 采纳 | 期限按任务数放宽（30 秒 ×（1 + 任务数）+ 10 秒）：c688b11；没连上时原因写「没连上 VM」：f18eef7 |
| G3 | forget 夹在 close 的注释和函数之间 | 可不改 | 采纳 | 不加分支：41151c7 |
| G4 | forget、close 不删主进程 turns 里这一轮的记录，回退后下一轮可能沿用旧的开始时间 | 可不改 | 采纳 | 一行、不加分支：a23a0d9 |

## 第 4 轮（审查起点 ccf4cd6，到 e16eba5）

一个子代理，功能和安全一起审。G1 到 G4 都确认解决；安全必查项没有意见；新测试没有被削弱。返工已满 3 轮，本轮仍有该采纳的意见，按 review-and-testing.md 停下来报告用户。用户决定：做 H1、H2、H4、H5（都不加判断分支），H3 不做、记进报告；做完不再开第 5 轮审查，直接进 16.3。

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| H1 | stop 的任务数取 `tasksHint ?? runningTasks.size`，tasksHint 这一支（重开应用接回、有后台任务）没有测试，改成只用 runningTasks 测试照样通过 | 建议改 | 采纳（用户决定） | 补单元测试，只用 runningTasks 的变异检查下失败：505e857 |
| H2 | stopTimeoutMs 插在 TASK_DONE_RE 的注释和定义之间（同 G3 一类） | 可不改 | 采纳（用户决定） | 只挪注释：86f41d2 |
| H3 | 停止失败的原因按「失败后当前连没连上」判断，不按错误种类：断线后很快重连仍显示 disconnected；超时显示 timeout；中转端 CONTROL_FAILED 原文是英文 | 可不改（待确认） | 不采纳（用户决定） | 要按错误种类加分支映射成中文；用户决定这次不做，记入 16.5 报告 |
| H4 | stopClaude 头上的注释还写着「连接断了界面到点会强行收尾」，与 F2 之后的行为不符 | 可不改 | 采纳（用户决定） | 只改注释：e02da7f |
| H5 | chat-turn.ui「还没有回音」用例的注释说期限至少 40 秒，实际先到点的是中转端的 30 秒 | 可不改 | 采纳（用户决定） | 只改注释（子代理改）：54c3af8 |
| H-范围外 | 停止请求在途时可重复点击，前一个失败会把 stopped 置回、提示「停止没有完成」；客户端和中转端的后台任务计数不完全一致 | — | 范围外 | 前者本轮之前就有，期限放宽后更容易碰到；后者是中转端原有行为。记入报告 |

## 16.3 全量测试失败的返工（审查起点 adbcc77，到 3aeac95）

合进 main（adbcc77）后 `pnpm test:host` 连跑 4 次分别失败 62、30、105、30 个用例，大多是 5 秒超时，连只起 `node -e 0`、bash 的 test-kit 单元测试也超时。另开 worktree 在 main（f52002f）上对照只有 5 个失败；跑的时候 CPU 平均 37%、最高 86%，没有打满。`--maxWorkers=6` 时 177 个文件、2638 个测试全部通过（90 秒）。原因是本分支把 `client` 加进测试根目录（6fb3b04）后，起进程的测试变多，按默认 19 个并发跑时起进程变慢，具体机制没有查明。修法：限制 vitest 同时跑的文件数（94855d4），记踩坑（3aeac95）。派一个只读子代理审了返工。

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| K1 | 写死的 `maxWorkers: 6` 在 2 核的开发 VM 上比默认值（1）大，`test:vm` 的并发反而变高 | 必须改 | 采纳 | 改为 `Math.min(6, max(1, CPU 数 - 1))`，小机器保持默认：0d89ab3 |
| K2 | 踩坑记录写「提交前跑 pnpm test:host」，和「开发中只跑单项测试」的规则冲突 | 必须改 | 采纳 | 删掉，改为写明这类问题只在全量测试里暴露：8ba7c52 |
| K3 | 踩坑记录和注释没提醒写死数字在小机器上变大 | 建议改 | 采纳 | 0d89ab3、8ba7c52 |
| K4 | 「起进程变慢」写成了定论，实际没有查明 | 建议改 | 采纳 | 改成推测，写明机制未查明：0d89ab3、8ba7c52 |
| K5 | 「总耗时不变」只有一次样本 | 可不改 | 采纳 | 注释写实测区间（90 到 110 秒，原来 93 到 200 秒），不加分支：0d89ab3 |

## 16.3 全量测试第二次失败的返工（审查起点 0d19c09，到 5efd361）

再跑 `pnpm test:full`：宿主机层全部通过（177 个文件，94 秒），界面层失败 1 个——notify.ui「窗口不在前台时一轮结束」："窗口放到后台之前 result 就已经吐出，延迟不够"（单独跑 3 次都通过）。原因是测试动作和 delay 故障的 3 秒计时器赛跑，负载下输了。改成先放到后台再发消息不行（子代理实测：Playwright 往页面输入后 document.hasFocus() 变成 true）。修法：test-kit 回放加 hold 故障，由测试放行（3f08e85）；notify.ui 两个用例改用 hold（7494b85，子代理）；记踩坑（5efd361）。派一个只读子代理审了返工。

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| N1 | withFaults 不检查 hold 的 until，故障脚本文件（JSON）里写的 hold 会悄悄不停 | 建议改 | 采纳 | 没有 until 就抛错，补 JSON 形态的反例，做过变异检查：9980b76 |
| N2 | chat-connection.ui 用 1.5 秒 delay 和断开动作赛跑，同一种写法；chat-turn.ui:82、exec-cli.ui:147 的 5 秒 delay 里测试动作只剩约 2 秒余量 | 建议改 | 采纳 | 子代理三处都改成 hold，断开或确认第一轮结束后才放行，各做过变异检查：72ae24f、4928edc、155bce9 |
| N3 | until 完成后同一份脚本之后的启动不再停 | 可不改 | 采纳 | 只写注释：9980b76 |
| N4 | until reject 时异常没人接 | 可不改 | 采纳 | 只写注释：9980b76 |
| N5 | 7494b85 的提交说明没写出顺手更正了文件头里过时的「最小化」 | 可不改 | 不采纳 | 改的是同一处文件头，属于本提交的范围，不重写已有提交 |

### 复审（审查起点 5efd361，到 155bce9）

一个只读子代理复审了 N1、N2 的改动。没有必须改的意见；断言、前提都没有被删或放宽，也没有死锁。

| # | 意见 | 严重度 | 采纳 | 理由 / 对应提交 |
|---|---|---|---|---|
| P1 | exec-cli.ui 放行后，自己那一轮 3 秒安静就报文件，测试要在这 3 秒内看到停止按钮、写完文件，仍是赛跑 | 建议改 | 采纳 | 在自己那一轮的 result 之前再加一个 hold（子代理），做过变异检查：d367dbb |
| P2 | chat-turn.ui 放行后 visible(stop) 也要在约 3 秒内完成 | 可不改 | 采纳 | 同上，再加一个 hold，做过变异检查：a78fb19 |
| P3 | 9980b76 修的是 3f08e85 的缺陷，没写「引入」 | 建议改 | 不采纳 | 不重写分支上已有的提交；记入 16.5 报告 |
| P4 | chat-connection.ui 耗时注释「接近 10 秒预算」已过时 | 可不改 | 采纳 | 只改注释：cc294ad（提交说明里误写成 P7） |
| P5 | exec-cli.ui 可能超过 10 秒，注释没明说 | 可不改 | 采纳 | 只改注释，和 P1 同一个提交：d367dbb |
| P6 | vitest 超时时 finally 不执行，hold 不放行 | 可不改 | 不采纳 | 超时本身已失败，收尾有 hookTimeout 兜底 |
| P7 | resume-gap.ui、resume-restart.ui 还用 1.5 秒 delay 和断开、关应用赛跑 | 建议改 | 采纳 | 改成 hold，断开、关掉应用之后才放行，各做过变异检查：c265f22、648ac9d（提交说明里误写成 P4、P5：主代理派活时编号没写清对应的意见） |
| P8 | notify.ui 留着自己的一份 holdGate | 可不改 | 采纳 | 改用 chat-helpers 的：c0dca98 |

单项测试（返工后）：第一次跑时宿主机上另一个会话（别的项目）的 node 脚本占满 CPU，agent、cli、client 各处 6 个用例 5 秒超时，resume-conversations.ui 的 beforeAll 超时；都与本次改动无关，负载下去后重跑。子代理跑 P 组时另一个项目的 vitest（约 20 个 worker）也在跑，界面用例普遍变慢（resume-gap 从 7.5 秒变成 31 秒），有 3 次 Electron 30 秒内没起来；这期间界面用例 60 秒超时后应用没被关掉，留下 5 个 `moor-test-…-uiapp` 进程，子代理按 PID 结束了。超时后不收尾记入 16.5 报告。

## 16.3 全量测试结果和后续（2bcb382 之后）

- 2bcb382：`pnpm test:full` 全部通过（18:08 开始）。typecheck 通过；宿主机 177 个文件 2639 个测试（105 秒）；界面 28 个文件 115 个测试（651 秒）；VM 26 个文件 92 个测试（72 秒）。
- 取最慢的 10 个用例：另用 json reporter 跑宿主机层和界面层（18:20 开始）。宿主机层全部通过；界面层 notify-fallback.ui 失败「expected 11 to be 12」：`expect.poll` 用默认 1 秒期限数闪烁次数。改成在主进程里按顺序发完再直接断言（2dd33ff，做过变异检查）。同一时期 Electron 偶尔卡在建窗口之前（日志里 network service 崩溃重启），launch 和 firstWindow 各 30 秒加起来等于用例期限，进程留了下来。改为共用一个 30 秒期限（39d6a9c）。两条都记了踩坑（029e67e）。这两处改动没有另派审查。
- 之后又跑了两次全量测试，宿主机层分别失败 43 和 24 个，大多是 5 秒超时，宿主机层耗时 345 秒和 229 秒（通过那次是 105 秒）：
  - 第一次和主代理留下的 `du` 扫 Temp 重叠，记了踩坑（另一个提交）。
  - 第二次时 du 已结束，但 explorer 一直占一个核，Electron 启动 5 次里约 1 次卡住，宿主机整体变慢。
  - 2bcb382 之后的改动只有上面两个测试文件和文档，不涉及失败的 agent、cli 集成测试。
  - 报告用户决定。用户处理了宿主机，要求跑之前确认宿主机空闲后在最新提交上重跑。
- 6a431bf（含 38cb3cb 合进的 main）：跑之前宿主机空闲，`pnpm test:full` 全部通过（21:34 开始）。宿主机层 2639 个测试（84 秒），界面层 115 个（479 秒），VM 92 个（73 秒）。
- 16.4 端到端测试（7fa4483 之前的 163455b）：6 个文件 35 个测试全部通过（289 秒）。

最慢的 10 个用例（json reporter 那一轮，界面层整体比通过时慢约 30%，数字偏大）：

- 宿主机层：slow-manager.int 8.3 秒；idle.int 7.0 秒；send-buffer.int 6.8 秒；cli sessions.int 6.4 秒；turns.int 6.3 秒；dormant.int 6.2 秒；fork.int 5.4 秒；controls.int、stop-and-list.int、list-permissions.int 各约 5.3 秒。都超过集成层 2 秒的预算，文件里都没有写原因的注释。其中 turns、fork、stop-and-list 是本分支新加的文件，其余在 main 上已有。
- 界面层：chat-connection.ui「VM 离线」21.3 秒（有注释）；crash-dialog.ui 20.4 秒；side-acct.ui 19.0 秒；chat-thinking.ui 18.3 秒；caps.ui「列出插件」18.2 秒；exec-models.ui 18.2 秒；chat-connection.ui「没连上时发消息」17.5 秒（有注释）；chat-turn.ui「停止没有完成」16.7 秒；userdata.ui「改到别的目录」16.7 秒；caps.ui「禁用后开对话」16.2 秒。
  - 除 chat-connection 外，文件里都没有写原因的注释。
  - 负载下单是启动应用就要十几秒，正常时这些用例在 5 到 10 秒。
  - 记入 16.5 报告，不在本变更里改。
