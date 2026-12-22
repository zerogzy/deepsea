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
