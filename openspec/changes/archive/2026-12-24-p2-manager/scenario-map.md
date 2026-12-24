# p2-manager 场景对照表

任务 19.2 送审前的场景对照：本变更十二份规格的全部场景，逐个对应到测试文件和测试名。测试名里的 `…/` 是省掉的「规格 / 需求 /」前缀；只写了 describe 的，括号里是其中的 test 数。标「待 e2e（19.1）」的场景另由 `manager/test/e2e/p2.e2e.test.ts` 在真实 VM 上覆盖。

| 规格 | 需求 | 场景 | 测试文件 | 测试名 |
|---|---|---|---|---|
| **admin-console** | | | | |
| admin-console | 初始化数据目录 | 初始化一个空目录 | manager/test/scenarios/admin-console/init.int.test.ts | …/ 初始化一个空目录 |
| admin-console | 初始化数据目录 | 目录已经初始化过 | manager/test/scenarios/admin-console/init.int.test.ts | …/ 目录已经初始化过 |
| admin-console | 初始化数据目录 | 密码太短 | manager/test/scenarios/admin-console/init.int.test.ts | …/ 密码太短 |
| admin-console | 中转端入口的证书 | 中转端按 moor-manager 校验证书 | manager/test/scenarios/admin-console/certs.int.test.ts | …/ 中转端按 moor-manager 校验证书 |
| admin-console | 中转端入口的证书 | 改了使用端入口的主机名 | manager/test/scenarios/admin-console/settings.int.test.ts | …/ 改了使用端入口的主机名<br>…/ 改了使用端入口的主机名（不合规的主机名回 400） |
| admin-console | 后台只监听本机 | 后台的监听地址 | manager/test/scenarios/admin-console/listen.int.test.ts | …/ 后台的监听地址<br>…/ 后台的监听地址（设置里的 admin.host 被手改成 0.0.0.0 也只监听 127.0.0.1） |
| admin-console | 后台只监听本机 | 设置里改后台的地址 | manager/test/scenarios/admin-console/settings.int.test.ts | …/ 设置里改后台的地址 |
| admin-console | 后台只监听本机 | 在使用端入口上访问后台路径 | manager/test/scenarios/admin-console/listen.int.test.ts | …/ 在使用端入口上访问后台路径<br>…/ 在使用端入口上访问后台路径（对照：同一入口上 /client/api/login 能用） |
| admin-console | 校验 Host 头 | DNS 重绑定 | manager/test/scenarios/admin-console/host-origin.int.test.ts | …/ DNS 重绑定 |
| admin-console | 改数据的请求校验来源 | 别的网站发来的请求 | manager/test/scenarios/admin-console/host-origin.int.test.ts | …/ 别的网站发来的请求 |
| admin-console | 改数据的请求校验来源 | 缺自定义请求头 | manager/test/scenarios/admin-console/host-origin.int.test.ts | …/ 缺自定义请求头 |
| admin-console | 改数据的请求校验来源 | cookie 的属性 | manager/test/scenarios/admin-console/host-origin.int.test.ts | …/ cookie 的属性 |
| admin-console | 管理员登录和会话 | 没登录 | manager/test/scenarios/admin-console/admin-login.int.test.ts | …/ 没登录<br>…/ 没登录（cookie 不对也回 401） |
| admin-console | 管理员登录和会话 | 空闲过期 | manager/test/scenarios/admin-console/admin-login.int.test.ts | …/ 空闲过期 |
| admin-console | 管理员登录和会话 | 最长 12 小时 | manager/test/scenarios/admin-console/admin-login.int.test.ts | …/ 最长 12 小时 |
| admin-console | 管理员登录和会话 | 输错 5 次 | manager/test/scenarios/admin-console/admin-login.int.test.ts | …/ 输错 5 次<br>…/ 输错 5 次（用户名不存在也计数）<br>…/ 输错 5 次（中间成功一次就清零） |
| admin-console | 管理员登录和会话 | 退出 | manager/test/scenarios/admin-console/admin-login.int.test.ts | …/ 退出<br>…/ 退出（没登录时退出回 401） |
| admin-console | 管理员账号 | 加管理员 | manager/test/scenarios/admin-console/admins.int.test.ts | …/ 加管理员<br>…/ 加管理员（用户名不分大小写不能重复，和子账号同名不算冲突）<br>…/ 加管理员（用户名和密码不合规回 400，不建账号） |
| admin-console | 管理员账号 | 删除自己 | manager/test/scenarios/admin-console/admins.int.test.ts | …/ 删除自己<br>…/ 删除自己（有别的管理员时也不能删自己；删别人后他的会话作废；没有的 ID 回 404） |
| admin-console | 管理员账号 | 改自己的密码 | manager/test/scenarios/admin-console/admins.int.test.ts | …/ 改自己的密码<br>…/ 改自己的密码（旧密码不对：401，不改密码，其他会话不作废）<br>…/ 改自己的密码（新密码不合规回 400）<br>…/ 改自己的密码（旧密码不对计入锁定） |
| admin-console | 设置项 | 保留天数不合规 | manager/test/scenarios/admin-console/settings.int.test.ts | …/ 保留天数不合规<br>…/ 保留天数不合规（边界、类型不对、和合规的项一起给时一项都不改） |
| admin-console | 设置项 | 改了监听地址 | manager/test/scenarios/admin-console/settings.int.test.ts | …/ 改了监听地址 |
| admin-console | 下载 CA 证书 | 下载 CA 证书 | manager/test/scenarios/admin-console/ca-download.int.test.ts | …/ 下载 CA 证书 |
| admin-console | 后台网页 | 用浏览器登录后台 | manager/test/scenarios/admin-console/web.ui.test.ts | describe「…/ 用浏览器登录后台」（1 个 test） |
| admin-console | 后台网页 | 在网页上建子账号并分配 VM | manager/test/scenarios/admin-console/web.ui.test.ts | describe「…/ 在网页上建子账号并分配 VM」（1 个 test） |
| admin-console | 后台网页 | 审计里的 HTML 按原文显示 | manager/test/scenarios/admin-console/web.ui.test.ts | describe「…/ 审计里的 HTML 按原文显示」（1 个 test） |
| admin-console | 后台凭据不进日志 | 初始化和登录后的日志 | manager/test/scenarios/admin-console/admin-logs.int.test.ts | …/ 初始化和登录后的日志 |
| **agent-session** | | | | |
| agent-session | 停止时一并停掉后台任务 | 回复进行中停止 | agent/test/scenarios/agent-session/stop-and-list.int.test.ts | describe「…/ 回复进行中停止」（1 个 test） |
| agent-session | 停止时一并停掉后台任务 | 空闲时停掉后台任务 | agent/test/scenarios/agent-session/stop-and-list.int.test.ts | describe「…/ 空闲时停掉后台任务」（1 个 test） |
| agent-session | 停止时一并停掉后台任务 | 停止指令被拒绝 | agent/test/scenarios/agent-session/stop-and-list.int.test.ts<br>agent/test/scenarios/agent-session/stop-steps.int.test.ts | describe「…/ 停止指令被拒绝」（1 个 test）<br>describe「…/ 停止指令被拒绝」（1 个 test） |
| agent-session | 停止时一并停掉后台任务 | 中断被拒绝 | agent/test/scenarios/agent-session/stop-steps.int.test.ts | describe「…/ 中断被拒绝」（1 个 test） |
| agent-session | 停止时一并停掉后台任务 | 中断超时 | agent/test/scenarios/agent-session/stop-steps.int.test.ts | describe「…/ 中断超时」（1 个 test） |
| agent-session | 停止时一并停掉后台任务 | 不带 stopTasks 时中断失败 | agent/test/scenarios/agent-session/stop-steps.int.test.ts | describe「…/ 不带 stopTasks 时中断失败」（1 个 test） |
| agent-session | 停止时一并停掉后台任务 | 休眠时停止 | agent/test/scenarios/agent-session/stop-and-list.int.test.ts | describe「…/ 休眠时停止」（1 个 test） |
| agent-session | 停止时一并停掉后台任务 | stopTasks 不是布尔值 | agent/test/scenarios/agent-session/stop-and-list.int.test.ts<br>packages/protocol/test/scenarios/agent-session/interrupt-params.test.ts | describe「…/ stopTasks 不是布尔值」（1 个 test）<br>describe「…/ stopTasks 不是布尔值」（5 个 test） |
| **audit-log** | | | | |
| audit-log | 审计订阅 | 使用端断开后的回复也记下 | manager/test/scenarios/audit-log/subscription.int.test.ts | describe「…/ 使用端断开后的回复也记下」（1 个 test） |
| audit-log | 审计订阅 | 中转端重连后接着记 | manager/test/scenarios/audit-log/subscription.int.test.ts | describe「…/ 中转端重连后接着记」（2 个 test） |
| audit-log | 审计订阅 | 事件被挤出缓冲 | manager/test/scenarios/audit-log/subscription.int.test.ts | describe「…/ 事件被挤出缓冲」（1 个 test） |
| audit-log | 记录会话指令 | 批准计划时带的参数 | manager/test/scenarios/audit-log/commands.int.test.ts | describe「…/ 批准计划时带的参数」（1 个 test） |
| audit-log | 记录会话指令 | 开会话的新参数 | manager/test/scenarios/audit-log/commands.int.test.ts | describe「…/ 开会话的新参数」（1 个 test） |
| audit-log | 记录会话指令 | 停止和切换 | manager/test/scenarios/audit-log/commands.int.test.ts | describe「…/ 停止和切换」（2 个 test） |
| audit-log | 记录会话指令 | 只读的不记 | manager/test/scenarios/audit-log/commands.int.test.ts | describe「…/ 只读的不记」（1 个 test） |
| audit-log | 记录完整消息 | 一轮对话 | manager/test/scenarios/audit-log/messages.int.test.ts | describe「…/ 一轮对话」（2 个 test）<br>另：待 e2e（19.1） |
| audit-log | 记录完整消息 | 审批请求 | manager/test/scenarios/audit-log/messages.int.test.ts | describe「…/ 审批请求」（1 个 test） |
| audit-log | 记录 exec | 大输出截断 | manager/test/scenarios/audit-log/exec.int.test.ts | describe「…/ 大输出截断」（1 个 test） |
| audit-log | 记录 exec | 流式执行 | manager/test/scenarios/audit-log/exec.int.test.ts | describe「…/ 流式执行」（1 个 test） |
| audit-log | 记录 exec | 添加 MCP 时的 stdin | manager/test/scenarios/audit-log/exec.int.test.ts | describe「…/ 添加 MCP 时的 stdin」（1 个 test） |
| audit-log | 记录文件操作 | 下载的哈希 | manager/test/scenarios/audit-log/files.int.test.ts | describe「…/ 下载的哈希」（1 个 test） |
| audit-log | 记录文件操作 | 取消的上传 | manager/test/scenarios/audit-log/files.int.test.ts | describe「…/ 取消的上传」（1 个 test） |
| audit-log | 记录管理操作和登录 | 收回 VM | manager/test/scenarios/audit-log/admin-login.int.test.ts | describe「…/ 收回 VM」（1 个 test） |
| audit-log | 记录管理操作和登录 | 子账号登录失败 | manager/test/scenarios/audit-log/admin-login.int.test.ts | describe「…/ 子账号登录失败」（2 个 test） |
| audit-log | 凭据打码 | 对话里出现凭据 | manager/test/scenarios/audit-log/redact.int.test.ts | describe「…/ 对话里出现凭据」（2 个 test） |
| audit-log | 凭据打码 | 形似但不是凭据 | manager/test/scenarios/audit-log/redact.int.test.ts | describe「…/ 形似但不是凭据」（1 个 test） |
| audit-log | 订阅凭据外泄告警 | exec 读凭据文件 | manager/test/scenarios/audit-log/leak.int.test.ts | describe「…/ exec 读凭据文件」（1 个 test） |
| audit-log | 订阅凭据外泄告警 | 下载时跨分片 | manager/test/scenarios/audit-log/leak.int.test.ts | describe「…/ 下载时跨分片」（1 个 test） |
| audit-log | 订阅凭据外泄告警 | 下载凭据文件 | manager/test/scenarios/audit-log/leak.int.test.ts | describe「…/ 下载凭据文件」（1 个 test） |
| audit-log | 审计的存储和保留 | 只追加 | manager/test/scenarios/audit-log/storage.int.test.ts | describe「…/ 只追加」（1 个 test） |
| audit-log | 审计的存储和保留 | 过期清理 | manager/test/scenarios/audit-log/storage.int.test.ts | describe「…/ 过期清理」（2 个 test） |
| audit-log | 查看审计 | 按子账号查对话 | manager/test/scenarios/audit-log/query.int.test.ts | describe「…/ 按子账号查对话」（2 个 test） |
| audit-log | 查看审计 | 子账号查不到审计 | manager/test/scenarios/audit-log/query.int.test.ts | describe「…/ 子账号查不到审计」（2 个 test） |
| audit-log | 审计里没有凭据 | 走一遍全部流程后 | manager/test/scenarios/audit-log/no-secrets.int.test.ts | describe「…/ 走一遍全部流程后」（1 个 test） |
| **claude-sign-in** | | | | |
| claude-sign-in | 开始授权 | 拿到授权链接 | manager/test/scenarios/claude-sign-in/start.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts | describe「…/ 拿到授权链接」（1 个 test）<br>describe「…/ 拿到授权链接」（1 个 test）<br>另：待 e2e（19.1） |
| claude-sign-in | 开始授权 | VM 不在线 | manager/test/scenarios/claude-sign-in/start.int.test.ts | describe「…/ VM 不在线」（2 个 test） |
| claude-sign-in | 开始授权 | 再点一次开始授权 | manager/test/scenarios/claude-sign-in/start.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts<br>agent/test/sign-in.linux.test.ts | describe「…/ 再点一次开始授权」（2 个 test）<br>describe「…/ 再点一次开始授权」（1 个 test）<br>…/ 再点一次开始授权：第一次的 claude 进程和它的子进程都结束 |
| claude-sign-in | 识别授权链接 | 先打出别的链接 | agent/test/scenarios/claude-sign-in/sign-in.int.test.ts | describe「…/ 先打出别的链接」（1 个 test） |
| claude-sign-in | 识别授权链接 | 回调地址是本机 | agent/test/scenarios/claude-sign-in/sign-in.int.test.ts | describe「…/ 回调地址是本机」（1 个 test） |
| claude-sign-in | 识别授权链接 | 中转端交回不合格的链接 | manager/test/scenarios/claude-sign-in/start.int.test.ts | describe「…/ 中转端交回不合格的链接」（2 个 test） |
| claude-sign-in | 提交 code | 授权成功 | manager/test/scenarios/claude-sign-in/submit.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts | describe「…/ 授权成功」（3 个 test）<br>describe「…/ 授权成功」（1 个 test） |
| claude-sign-in | 提交 code | code 不含 # | manager/test/scenarios/claude-sign-in/submit.int.test.ts | describe「…/ code 不含 #」（1 个 test）<br>另：待 e2e（19.1） |
| claude-sign-in | 提交 code | code 被拒绝 | manager/test/scenarios/claude-sign-in/submit.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts | describe「…/ code 被拒绝」（1 个 test）<br>describe「…/ code 被拒绝」（1 个 test）<br>另：待 e2e（19.1） |
| claude-sign-in | 提交 code | claude 说 code 不完整 | manager/test/scenarios/claude-sign-in/submit.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts | describe「…/ claude 说 code 不完整」（1 个 test）<br>describe「…/ claude 说 code 不完整」（2 个 test） |
| claude-sign-in | 授权的超时和取消 | 10 分钟超时 | manager/test/scenarios/claude-sign-in/submit.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts<br>agent/test/sign-in.linux.test.ts | describe「…/ 10 分钟超时」（1 个 test）<br>describe「…/ 10 分钟超时」（1 个 test）<br>…/ 10 分钟超时（短时长配置）：claude 进程和它起的后台子进程都结束<br>另：待 e2e（19.1） |
| claude-sign-in | 授权的超时和取消 | 取消 | manager/test/scenarios/claude-sign-in/submit.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts<br>agent/test/sign-in.linux.test.ts | describe「…/ 取消」（1 个 test）<br>describe「…/ 取消」（1 个 test）<br>…/ 取消：claude 进程和它起的后台子进程都结束<br>另：待 e2e（19.1） |
| claude-sign-in | code 和链接不落地 | 授权一次后的记录 | manager/test/scenarios/claude-sign-in/submit.int.test.ts<br>agent/test/scenarios/claude-sign-in/sign-in.int.test.ts | describe「…/ 授权一次后的记录」（1 个 test）<br>describe「…/ 授权一次后的记录」（1 个 test） |
| claude-sign-in | 重新授权时的提醒 | 已分配的 VM 重新授权 | manager/test/scenarios/admin-console/web.ui.test.ts<br>manager/test/scenarios/claude-sign-in/start.int.test.ts | describe「…/ 已分配的 VM 重新授权（网页部分）」（2 个 test）<br>describe「…/ 已分配的 VM 重新授权」（2 个 test） |
| claude-sign-in | 重复账号的警告 | 同一个账号授权到第二台 | manager/test/scenarios/claude-sign-in/duplicate.int.test.ts | describe「…/ 同一个账号授权到第二台」（2 个 test） |
| **desktop-client** | | | | |
| desktop-client | 必须先登录（REMOVED） | — | — | REMOVED，无需测试 |
| desktop-client | 登录信息加密保存（REMOVED） | — | — | REMOVED，无需测试 |
| desktop-client | 停止 | 回复进行中停止 | client/test/scenarios/desktop-client/chat-turn.int.test.ts<br>client/test/scenarios/desktop-client/chat-turn.ui.test.ts | 停止 / 回复进行中停止<br>停止 / 回复进行中停止 |
| desktop-client | 停止 | 中断没成功 | client/test/scenarios/desktop-client/chat-turn.ui.test.ts<br>client/test/scenarios/desktop-client/stop-prompts.int.test.ts | 停止 / 中断没成功（P1c 停止没有完成）<br>停止 / 中断没成功：CONTROL_FAILED、step 为 interrupt → "这一轮没能中断"，这一轮照常进行，不发 stopped |
| desktop-client | 停止 | 有任务没停掉 | client/test/scenarios/desktop-client/stop-prompts.int.test.ts | 停止 / 有任务没停掉：CONTROL_FAILED、step 为 stop_task → "有后台任务没能停掉"，中断已成，按已停止收尾（发 stopped） |
| desktop-client | 停止 | 停止时断线 | client/test/scenarios/desktop-client/chat-turn.ui.test.ts<br>client/test/scenarios/desktop-client/stop-prompts.int.test.ts | 停止 / 停止时断线（P1c 没连上时停止）<br>停止 / 停止时断线：回应之前应用和管理端的连接断开 → "连接断了，停止没有完成"，不发 stopped |
| desktop-client | 停止 | 停止没有回应 | client/test/scenarios/desktop-client/stop-prompts.int.test.ts | 停止 / 停止没有回应：session.interrupt 等满这次请求的期限 → "VM 没有回应，停止没有完成"，不发 stopped |
| desktop-client | 渲染进程隔离 | 渲染进程里没有 Node | client/test/scenarios/desktop-client/isolation.ui.test.ts | 渲染进程隔离 / 渲染进程里没有 Node |
| desktop-client | 渲染进程隔离 | 窗口设置 | client/test/scenarios/desktop-client/isolation.ui.test.ts | 渲染进程隔离 / 窗口设置 |
| desktop-client | 渲染进程隔离 | 打开新窗口 | client/test/scenarios/desktop-client/isolation.ui.test.ts | 渲染进程隔离 / 打开新窗口 |
| desktop-client | 渲染进程隔离 | 主窗口的 CSP | client/test/scenarios/desktop-client/isolation.ui.test.ts | 渲染进程隔离 / 主窗口的 CSP |
| desktop-client | 渲染进程隔离 | 回复里的远程图片 | client/test/scenarios/desktop-client/isolation.ui.test.ts | 渲染进程隔离 / 回复里的远程图片 |
| desktop-client | 凭据不进日志和数据文件 | 登录并添加 MCP 后 | client/test/scenarios/desktop-client/secrets.ui.test.ts | 凭据不进日志和数据文件 / 登录并添加 MCP 后 |
| desktop-client | 每次连接换新的票据 | 断线后重连 | client/test/scenarios/desktop-client/ticket-reconnect.int.test.ts | 每次连接换新的票据 / 断线后重连：恢复后又调用了一次 POST /client/api/ticket，用新票据握手成功；断开期间的事件补上，没有重复 |
| desktop-client | 没有分配 VM | 还没有 VM | client/test/scenarios/desktop-client/no-vm.ui.test.ts | 没有分配 VM / 还没有 VM |
| desktop-client | 没有分配 VM | 分到 VM 后重试 | client/test/scenarios/desktop-client/no-vm.ui.test.ts | 没有分配 VM / 分到 VM 后重试 |
| desktop-client | 改密码 | 改密码成功 | client/test/connection.int.test.ts<br>client/test/scenarios/desktop-client/password.ui.test.ts | 改密码成功：保存管理端返回的新凭据，随后 4003 断开后用新凭据重新连上，不回登录页<br>改密码 / 改密码成功 |
| desktop-client | 改密码 | 原密码不对 | client/test/scenarios/desktop-client/password.ui.test.ts | 改密码 / 原密码不对 |
| desktop-client | 改密码 | 两次新密码不一致 | client/test/scenarios/desktop-client/password.ui.test.ts | 改密码 / 两次新密码不一致 |
| desktop-client | 被管理端断开 | 账号被停用 | client/test/scenarios/desktop-client/closed-by-manager.int.test.ts<br>client/test/scenarios/desktop-client/closed-by-manager.ui.test.ts | 被管理端断开 / 账号被停用：4001 → 回到登录页，提示"账号已停用"；保存的凭据被删掉；之后没有再发起连接<br>被管理端断开 / 账号被停用（4001）：回到登录页，提示"账号已停用"，保存的凭据被删掉 |
| desktop-client | 被管理端断开 | VM 被收回 | client/test/scenarios/desktop-client/closed-by-manager.int.test.ts<br>client/test/scenarios/desktop-client/closed-by-manager.ui.test.ts | 被管理端断开 / VM 被收回：4002，之后换票据 vm 为 null → 显示没有分配 VM 的页面，标明"VM 已被收回"<br>被管理端断开 / VM 被收回（4002）：显示"VM 已被收回"和"管理员还没有给你分配 VM" |
| desktop-client | 被管理端断开 | 别处改了密码 | client/test/scenarios/desktop-client/closed-by-manager.int.test.ts<br>client/test/scenarios/desktop-client/closed-by-manager.ui.test.ts | 被管理端断开 / 别处改了密码：4003，之后换票据回 401 → 回到登录页，提示"登录已失效，请重新登录"；保存的凭据被删掉<br>被管理端断开 / 别处改了密码（4003）：回到登录页，提示"登录已失效，请重新登录"，保存的凭据被删掉 |
| desktop-client | 被管理端断开 | 自己改了密码 | client/test/scenarios/desktop-client/closed-by-manager.int.test.ts | 被管理端断开 / 自己改了密码：保存新凭据后 4003 → 用新凭据换到票据，重新连上，不回登录页 |
| desktop-client | 标题栏显示 VM 名 | 标题 | client/test/scenarios/desktop-client/title.ui.test.ts | 标题栏显示 VM 名 / 标题 |
| desktop-client | 必须用子账号登录 | 首次启动 | client/test/scenarios/desktop-client/login.ui.test.ts | 必须用子账号登录 / 首次启动 |
| desktop-client | 必须用子账号登录 | 登录成功 | client/test/scenarios/desktop-client/login.ui.test.ts | 必须用子账号登录 / 登录成功 |
| desktop-client | 必须用子账号登录 | 密码不对 | client/test/scenarios/desktop-client/login.ui.test.ts | 必须用子账号登录 / 密码不对 |
| desktop-client | 必须用子账号登录 | 被锁定 | client/test/scenarios/desktop-client/login.ui.test.ts | 必须用子账号登录 / 被锁定 |
| desktop-client | 必须用子账号登录 | 账号已停用 | client/test/scenarios/desktop-client/login.ui.test.ts | 必须用子账号登录 / 账号已停用 |
| desktop-client | 必须用子账号登录 | 地址不对 | client/test/scenarios/desktop-client/login.ui.test.ts | 必须用子账号登录 / 地址不对 |
| desktop-client | 必须用子账号登录 | 证书校验失败 | client/test/scenarios/desktop-client/login.ui.test.ts | 必须用子账号登录 / 证书校验失败 |
| desktop-client | 记住登录的凭据加密保存 | 保存的文件里没有凭据和密码原文 | client/test/scenarios/desktop-client/login.ui.test.ts | 记住登录的凭据加密保存 / 保存的文件里没有凭据和密码原文 |
| desktop-client | 记住登录的凭据加密保存 | 重启后自动连接 | client/test/scenarios/desktop-client/login.ui.test.ts | 记住登录的凭据加密保存 / 重启后自动连接 |
| desktop-client | 记住登录的凭据加密保存 | 退出登录 | client/test/scenarios/desktop-client/login.ui.test.ts | 记住登录的凭据加密保存 / 退出登录 |
| desktop-client | 记住登录的凭据加密保存 | 保存的凭据被拒绝 | client/test/scenarios/desktop-client/login.ui.test.ts | 记住登录的凭据加密保存 / 保存的凭据被拒绝 |
| desktop-client | 记住登录的凭据加密保存 | 系统加密存储不可用 | client/test/scenarios/desktop-client/login.ui.test.ts | 记住登录的凭据加密保存 / 系统加密存储不可用 |
| **gateway-routing** | | | | |
| gateway-routing | 中转端连接鉴权 | token 错误 | manager/test/scenarios/gateway-routing/auth.int.test.ts<br>manager/test/scenarios/gateway-routing/p2-auth.int.test.ts | describe「…/ token 错误」（4 个 test）<br>describe「…/ token 错误（数据库模式）」（2 个 test） |
| gateway-routing | 中转端连接鉴权 | 同一台中转端重复连接 | manager/test/scenarios/gateway-routing/auth.int.test.ts<br>manager/test/scenarios/gateway-routing/p2-auth.int.test.ts | describe「…/ 同一台中转端重复连接」（1 个 test）<br>describe「…/ 同一台中转端重复连接（数据库模式）」（1 个 test） |
| gateway-routing | 中转端连接鉴权 | 已销毁的 VM 的凭据 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | vm-lifecycle / 每台 VM 的接入凭据 / 用销毁了的 VM 的凭据连接（gateway-routing / 中转端连接鉴权 / 已销毁的 VM 的凭据） |
| gateway-routing | 客户端连接鉴权和绑定 | token 错误 | manager/test/scenarios/gateway-routing/auth.int.test.ts<br>manager/test/scenarios/gateway-routing/p2-auth.int.test.ts | describe「…/ token 错误」（3 个 test）<br>describe「…/ token 错误（数据库模式）」（1 个 test） |
| gateway-routing | 客户端连接鉴权和绑定 | 拿中转端 token 连客户端接入地址 | manager/test/scenarios/gateway-routing/auth.int.test.ts<br>manager/test/scenarios/gateway-routing/p2-auth.int.test.ts | describe「…/ 拿中转端 token 连客户端接入地址」（1 个 test）<br>describe「…/ 拿中转端 token 连客户端接入地址（数据库模式）」（1 个 test） |
| gateway-routing | 客户端连接鉴权和绑定 | 用票据连接 | manager/test/scenarios/gateway-routing/p2-auth.int.test.ts | describe「…/ 用票据连接」（1 个 test） |
| gateway-routing | 客户端连接鉴权和绑定 | 没有 VM 时握手 | manager/test/scenarios/gateway-routing/p2-auth.int.test.ts | describe「…/ 没有 VM 时握手」（1 个 test） |
| gateway-routing | 客户端连接鉴权和绑定 | 停用前换到的票据 | manager/test/scenarios/gateway-routing/p2-auth.int.test.ts | describe「…/ 停用前换到的票据」（1 个 test） |
| gateway-routing | 客户端只能访问绑定的中转端 | 两台中转端各绑一个客户端 | manager/test/scenarios/gateway-routing/routing.int.test.ts | describe「…/ 两台中转端各绑一个客户端」（1 个 test） |
| gateway-routing | 客户端只能访问绑定的中转端 | 客户端在帧里伪造路由字段 | manager/test/scenarios/gateway-routing/routing.int.test.ts | describe「…/ 客户端在帧里伪造路由字段」（1 个 test） |
| gateway-routing | 客户端只能访问绑定的中转端 | 子账号 A 连不上 B 的 VM | manager/test/scenarios/gateway-routing/p2-ownership.int.test.ts | describe「…/ 子账号 A 连不上 B 的 VM」（1 个 test） |
| gateway-routing | 客户端只能访问绑定的中转端 | 转发前发现分配关系不在了 | manager/test/scenarios/gateway-routing/p2-ownership.int.test.ts | describe「…/ 转发前发现分配关系不在了」（1 个 test） |
| gateway-routing | 每条连接的接收速率有上限 | 使用端发帧过快 | manager/test/scenarios/gateway-routing/rate-limit.int.test.ts | describe「…/ 使用端发帧过快」（5 个 test） |
| gateway-routing | 每条连接的接收速率有上限 | 一条最大的帧不触发限速 | manager/test/scenarios/gateway-routing/rate-limit.int.test.ts | describe「…/ 一条最大的帧不触发限速」（1 个 test） |
| gateway-routing | 每条连接的接收速率有上限 | 中转端发帧过快 | manager/test/scenarios/gateway-routing/rate-limit.int.test.ts | describe「…/ 中转端发帧过快」（4 个 test） |
| gateway-routing | 每条连接的接收速率有上限 | 同一子账号开两条连接 | manager/test/scenarios/gateway-routing/p2-limits.int.test.ts | describe「…/ 同一子账号开两条连接」（2 个 test） |
| gateway-routing | 每条连接的接收速率有上限 | 超限时的日志 | manager/test/scenarios/gateway-routing/p2-limits.int.test.ts | describe「…/ 超限时的日志」（1 个 test） |
| gateway-routing | 每个使用端的并发连接数有上限 | 超过并发连接上限 | manager/test/scenarios/gateway-routing/connection-limit.int.test.ts | describe「…/ 超过并发连接上限」（3 个 test） |
| gateway-routing | 每个使用端的并发连接数有上限 | 断开一条后可以再连 | manager/test/scenarios/gateway-routing/connection-limit.int.test.ts | describe「…/ 断开一条后可以再连」（2 个 test） |
| gateway-routing | 每个使用端的并发连接数有上限 | 被 429 拒绝的票据 | manager/test/scenarios/gateway-routing/p2-limits.int.test.ts | describe「…/ 被 429 拒绝的票据」（1 个 test） |
| gateway-routing | 日志不记录凭据 | 鉴权失败的日志 | manager/test/scenarios/gateway-routing/auth-log.int.test.ts<br>manager/test/gateway-directory.int.test.ts | …/ 鉴权失败的日志<br>（未点名，数据库/目录模式的 auth_failed 日志断言） |
| gateway-routing | 日志不记录凭据 | 用票据连接的日志 | manager/test/scenarios/gateway-routing/p2-logs.int.test.ts | describe「…/ 用票据连接的日志」（1 个 test） |
| gateway-routing | 分配关系变化时断开 | 停用时 | manager/test/scenarios/gateway-routing/p2-disconnect.int.test.ts | describe「…/ 停用时」（2 个 test） |
| gateway-routing | 分配关系变化时断开 | 收回时 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 收回时」（2 个 test） |
| gateway-routing | 分配关系变化时断开 | 改密码时 | manager/test/scenarios/gateway-routing/p2-disconnect.int.test.ts | describe「…/ 改密码时」（1 个 test） |
| gateway-routing | 使用端不能调管理端专用的方法 | 使用端调开始授权 | manager/test/scenarios/gateway-routing/p2-mgr-methods.int.test.ts | describe「…/ 使用端调开始授权」（1 个 test） |
| gateway-routing | 使用端不能调管理端专用的方法 | 使用端调取健康信息 | manager/test/scenarios/gateway-routing/p2-mgr-methods.int.test.ts | describe「…/ 使用端调取健康信息」（2 个 test） |
| gateway-routing | 管理端自己的请求和订阅不投递给使用端 | 审计订阅的事件 | manager/test/scenarios/gateway-routing/p2-mgr-isolation.int.test.ts | describe「…/ 审计订阅的事件」（5 个 test） |
| **session-idle-reclaim** | | | | |
| session-idle-reclaim | 只在等回答时的等待上限 | 有人订阅时一直等 | agent/test/scenarios/session-idle-reclaim/unattended.int.test.ts | describe「…/ 有人订阅时一直等」（1 个 test） |
| session-idle-reclaim | 只在等回答时的等待上限 | 没人订阅满上限后休眠 | agent/test/scenarios/session-idle-reclaim/unattended.int.test.ts | describe「…/ 没人订阅满上限后休眠」（1 个 test） |
| session-idle-reclaim | 只在等回答时的等待上限 | 订阅者回来后不再计时 | agent/test/scenarios/session-idle-reclaim/unattended.int.test.ts | describe「…/ 订阅者回来后不再计时」（1 个 test） |
| session-idle-reclaim | 只在等回答时的等待上限 | 离开时还没有请求 | agent/test/scenarios/session-idle-reclaim/unattended.int.test.ts | describe「…/ 离开时还没有请求」（1 个 test） |
| session-idle-reclaim | 只在等回答时的等待上限 | 只有审计订阅时照样计时 | agent/test/scenarios/session-idle-reclaim/mgr-subscriber.int.test.ts | describe「…/ 只有审计订阅时照样计时」（2 个 test） |
| session-idle-reclaim | 回收时长可以配置 | 空闲时长为 0 | agent/test/scenarios/session-idle-reclaim/idle.int.test.ts | describe「…/ 空闲时长为 0」（1 个 test） |
| session-idle-reclaim | 回收时长可以配置 | 等待上限为 0 | agent/test/scenarios/session-idle-reclaim/unattended.int.test.ts | describe「…/ 等待上限为 0」（1 个 test） |
| session-idle-reclaim | 回收时长可以配置 | 配置的值不合法 | agent/test/scenarios/session-idle-reclaim/config.test.ts | describe「…/ 配置的值不合法」（3 个 test） |
| session-idle-reclaim | 回收时长可以配置 | 下发更短的空闲时长 | agent/test/scenarios/session-idle-reclaim/set-reclaim.int.test.ts | describe「…/ 下发更短的空闲时长」（3 个 test） |
| session-idle-reclaim | 回收时长可以配置 | 下发的值不合法 | agent/test/scenarios/session-idle-reclaim/set-reclaim.int.test.ts | describe「…/ 下发的值不合法」（3 个 test） |
| session-idle-reclaim | 回收时长可以配置 | 连上时下发 | manager/test/scenarios/session-idle-reclaim/push.int.test.ts | describe「…/ 连上时下发」（3 个 test） |
| **sub-accounts** | | | | |
| sub-accounts | 子账号的用户名和密码 | 建子账号 | manager/test/scenarios/sub-accounts/accounts.int.test.ts | …/ 建子账号<br>…/ 建子账号（和管理员同名也能建）<br>…/ 建子账号（列表的形状） |
| sub-accounts | 子账号的用户名和密码 | 用户名只差大小写 | manager/test/scenarios/sub-accounts/accounts.int.test.ts | …/ 用户名只差大小写 |
| sub-accounts | 子账号的用户名和密码 | 密码太短 | manager/test/scenarios/sub-accounts/accounts.int.test.ts | …/ 密码太短 |
| sub-accounts | 子账号的用户名和密码 | 用户名不合规 | manager/test/scenarios/sub-accounts/accounts.int.test.ts | …/ 用户名不合规<br>…/ 用户名不合规（3、32 个字符能建，33 个字符不能） |
| sub-accounts | 子账号登录 | 登录成功 | manager/test/scenarios/sub-accounts/login.int.test.ts | …/ 登录成功<br>…/ 登录成功（用户名不分大小写，响应带 Cache-Control: no-store） |
| sub-accounts | 子账号登录 | 密码不对 | manager/test/scenarios/sub-accounts/login.int.test.ts | …/ 密码不对 |
| sub-accounts | 子账号登录 | 用户名不存在 | manager/test/scenarios/sub-accounts/login.int.test.ts | …/ 用户名不存在 |
| sub-accounts | 子账号登录 | 子账号已停用 | manager/test/scenarios/sub-accounts/login.int.test.ts | …/ 子账号已停用<br>…/ 子账号已停用（密码不对时仍回 401，不暴露已停用） |
| sub-accounts | 子账号登录 | 请求体不对 | manager/test/scenarios/sub-accounts/login.int.test.ts | …/ 请求体不对<br>…/ 请求体不对（正好 16 KiB 的请求体能登录）<br>…/ 请求体不对（字段不对回 400） |
| sub-accounts | 连续输错后锁定 | 第 5 次输错后锁定 | manager/test/scenarios/sub-accounts/lockout.int.test.ts | …/ 第 5 次输错后锁定<br>…/ 第 5 次输错后锁定（子账号 admin 被锁不影响管理员 admin 登录后台）<br>…/ 第 5 次输错后锁定（管理员 admin 被锁不影响子账号 admin 登录） |
| sub-accounts | 连续输错后锁定 | 锁定期满后可以登录 | manager/test/scenarios/sub-accounts/lockout.int.test.ts | …/ 锁定期满后可以登录 |
| sub-accounts | 连续输错后锁定 | 成功后清零 | manager/test/scenarios/sub-accounts/lockout.int.test.ts | …/ 成功后清零 |
| sub-accounts | 连续输错后锁定 | 不存在的用户名同样锁定 | manager/test/scenarios/sub-accounts/lockout.int.test.ts | …/ 不存在的用户名同样锁定 |
| sub-accounts | 记住登录的凭据 | 数据库里没有凭据原文 | manager/test/scenarios/sub-accounts/refresh.int.test.ts | …/ 数据库里没有凭据原文 |
| sub-accounts | 记住登录的凭据 | 过期后换不到票据 | manager/test/scenarios/sub-accounts/refresh.int.test.ts | …/ 过期后换不到票据<br>…/ 过期后换不到票据（已作废又过期的回 revoked）<br>…/ 过期后换不到票据（格式不对或查不到的凭据回 bad_credentials）<br>…/ 过期后换不到票据（Bearer 缺失、方案不对、为空回 401 bad_credentials） |
| sub-accounts | 记住登录的凭据 | 使用不延长有效期 | manager/test/scenarios/sub-accounts/refresh.int.test.ts | …/ 使用不延长有效期 |
| sub-accounts | 连接票据 | 换到票据 | manager/test/scenarios/sub-accounts/ticket-api.int.test.ts | …/ 换到票据<br>…/ 换到票据（没有分到 VM 的子账号拿不到别人那台） |
| sub-accounts | 连接票据 | 还没有 VM | manager/test/scenarios/sub-accounts/ticket-api.int.test.ts | …/ 还没有 VM<br>…/ 还没有 VM（请求体可以为空，也可以是 JSON 对象） |
| sub-accounts | 连接票据 | 票据只能用一次 | manager/test/scenarios/sub-accounts/handshake.int.test.ts | …/ 票据只能用一次 |
| sub-accounts | 连接票据 | 票据过期 | manager/test/scenarios/sub-accounts/handshake.int.test.ts | …/ 票据过期<br>…/ 票据过期（对照：60 秒之内握手能连上） |
| sub-accounts | 连接票据 | 管理端重启后旧票据作废 | manager/test/scenarios/sub-accounts/handshake.int.test.ts | …/ 管理端重启后旧票据作废 |
| sub-accounts | 退出登录 | 退出后凭据作废 | manager/test/scenarios/sub-accounts/logout.int.test.ts | …/ 退出后凭据作废<br>…/ 退出后凭据作废（已退出的凭据再退出回 204）<br>…/ 退出后凭据作废（查不到的凭据回 401 bad_credentials，不影响已有的） |
| sub-accounts | 子账号改密码 | 改密码成功 | manager/test/scenarios/sub-accounts/handshake.int.test.ts<br>manager/test/scenarios/sub-accounts/password.int.test.ts | …/ 改密码成功（连接的部分：两台的连接都以 4003 关闭，第一台用新凭据能重新连上）<br>…/ 改密码成功（改密码前换到、还没用的票据作废）<br>…/ 改密码成功（不含连接断开的部分） |
| sub-accounts | 子账号改密码 | 旧密码不对 | manager/test/scenarios/sub-accounts/handshake.int.test.ts<br>manager/test/scenarios/sub-accounts/password.int.test.ts | …/ 旧密码不对（已有的连接不受影响）<br>…/ 旧密码不对<br>…/ 旧密码不对（计入连续失败次数，第 5 次起锁定） |
| sub-accounts | 子账号改密码 | 新密码太短 | manager/test/scenarios/sub-accounts/password.int.test.ts | …/ 新密码太短 |
| sub-accounts | 管理员停用、启用、重置密码和删除子账号 | 停用 | manager/test/scenarios/sub-accounts/admin-actions.int.test.ts<br>manager/test/scenarios/sub-accounts/handshake.int.test.ts | …/ 停用（不含连接和 VM 的部分）<br>…/ 停用（不存在的 ID 回 404）<br>…/ 停用（连接和 VM 的部分）<br>…/ 停用（停用前换到、还没用的票据作废） |
| sub-accounts | 管理员停用、启用、重置密码和删除子账号 | 重新启用 | manager/test/scenarios/sub-accounts/admin-actions.int.test.ts<br>manager/test/scenarios/sub-accounts/handshake.int.test.ts | …/ 重新启用（还没有 VM 时 vm 为 null）<br>…/ 重新启用 |
| sub-accounts | 管理员停用、启用、重置密码和删除子账号 | 重置密码 | manager/test/scenarios/sub-accounts/admin-actions.int.test.ts<br>manager/test/scenarios/sub-accounts/handshake.int.test.ts | …/ 重置密码（不含连接的部分）<br>…/ 重置密码（新密码太短回 400 weak_password）<br>…/ 重置密码（连接的部分） |
| sub-accounts | 管理员停用、启用、重置密码和删除子账号 | 删除 | manager/test/scenarios/sub-accounts/delete.int.test.ts | describe「…/ 删除」（5 个 test） |
| sub-accounts | 登录凭据不进日志 | 走一遍登录流程后的日志 | manager/test/scenarios/sub-accounts/handshake.int.test.ts | …/ 走一遍登录流程后的日志（含连接、断开） |
| **usage-report** | | | | |
| usage-report | 管理端自己统计用量 | 一轮用了两个模型 | manager/test/scenarios/usage-report/manager-usage.int.test.ts | describe「…/ 一轮用了两个模型」（1 个 test）<br>另：待 e2e（19.1） |
| usage-report | 管理端自己统计用量 | 重新订阅不重复统计 | manager/test/scenarios/usage-report/manager-usage.int.test.ts | describe「…/ 重新订阅不重复统计」（1 个 test） |
| usage-report | 管理端自己统计用量 | 没有 modelUsage | manager/test/scenarios/usage-report/manager-usage.int.test.ts | describe「…/ 没有 modelUsage」（1 个 test） |
| usage-report | 中转端上报的用量 | 扫到 exec 里跑的 claude | manager/test/scenarios/usage-report/report.int.test.ts<br>agent/test/scenarios/usage-report/agent-usage.int.test.ts | describe「…/ 扫到 exec 里跑的 claude（管理端这一侧）」（1 个 test）<br>describe「…/ 扫到 exec 里跑的 claude」（2 个 test） |
| usage-report | 中转端上报的用量 | 同一条记录出现两次 | agent/test/scenarios/usage-report/agent-usage.int.test.ts | describe「…/ 同一条记录出现两次」（2 个 test） |
| usage-report | 用量报表 | 两份数字并列 | manager/test/scenarios/usage-report/report.int.test.ts | describe「…/ 两份数字并列」（1 个 test） |
| usage-report | 用量报表 | 按子账号筛选 | manager/test/scenarios/usage-report/report.int.test.ts | describe「…/ 按子账号筛选」（1 个 test） |
| **vm-health** | | | | |
| vm-health | 健康信息 | 取健康信息 | agent/test/health.linux.test.ts<br>agent/test/scenarios/vm-health/health.int.test.ts | describe「…/ 取健康信息（Linux 的真实数字）」（1 个 test）<br>describe「…/ 取健康信息」（2 个 test）<br>另：待 e2e（19.1） |
| vm-health | 健康信息 | claude 命令失败 | agent/test/scenarios/vm-health/health.int.test.ts | describe「…/ claude 命令失败」（4 个 test） |
| vm-health | 健康信息 | 每 60 秒取一次 | manager/test/scenarios/vm-health/poll.int.test.ts | describe「…/ 每 60 秒取一次」（2 个 test） |
| vm-health | 登录失效时提示 | 登录失效 | manager/test/scenarios/vm-health/poll.int.test.ts | describe「…/ 登录失效」（2 个 test） |
| vm-health | 登录失效时提示 | 重新授权后 | manager/test/scenarios/vm-health/poll.int.test.ts | describe「…/ 重新授权后」（1 个 test） |
| vm-health | 额度 | 查到额度 | agent/test/scenarios/vm-health/quota.int.test.ts | describe「…/ 查到额度」（2 个 test） |
| vm-health | 额度 | 额度接口失败 | agent/test/scenarios/vm-health/quota.int.test.ts | describe「…/ 额度接口失败」（1 个 test） |
| vm-health | 关掉 claude.ai 连接器 | 会话和 exec 的环境 | agent/test/scenarios/vm-health/connectors.int.test.ts | describe「…/ 会话和 exec 的环境」（2 个 test）<br>另：待 e2e（19.1） |
| vm-health | 检测 claude.ai 连接器 | 接了一个连接器 | manager/test/scenarios/vm-health/connectors.int.test.ts<br>agent/test/scenarios/vm-health/connectors.int.test.ts | describe「…/ 接了一个连接器（管理端）」（3 个 test）<br>describe「…/ 接了一个连接器」（2 个 test）<br>另：待 e2e（19.1） |
| vm-health | 检测 claude.ai 连接器 | 检测时不带关闭的变量 | agent/test/scenarios/vm-health/connectors.int.test.ts | describe「…/ 检测时不带关闭的变量」（1 个 test） |
| vm-health | 检测 claude.ai 连接器 | 检测超时 | agent/test/scenarios/vm-health/connectors.int.test.ts | describe「…/ 检测超时」（1 个 test） |
| vm-health | 健康信息只给管理员看 | 使用端收不到健康信息 | manager/test/scenarios/vm-health/admin-only.int.test.ts | describe「…/ 使用端收不到健康信息」（2 个 test） |
| vm-health | 健康信息只给管理员看 | 换票据的响应 | manager/test/scenarios/vm-health/admin-only.int.test.ts | describe「…/ 换票据的响应」（2 个 test） |
| **vm-lifecycle** | | | | |
| vm-lifecycle | VM 的状态 | 状态一路前进 | manager/test/scenarios/vm-lifecycle/sign-in-states.int.test.ts | describe「…/ 状态一路前进」（1 个 test） |
| vm-lifecycle | VM 的状态 | 不能分配还没就绪的 VM | manager/test/scenarios/vm-lifecycle/assign.int.test.ts | …/ 不能分配还没就绪的 VM<br>…/ 不能分配还没就绪的 VM（creating 的也不能分配） |
| vm-lifecycle | VM 的状态 | 已销毁的 VM 不能再操作 | manager/test/scenarios/vm-lifecycle/sign-in-states.int.test.ts | describe「…/ 已销毁的 VM 不能再操作」（1 个 test） |
| vm-lifecycle | 新建 VM | 新建成功 | manager/test/scenarios/vm-lifecycle/create.int.test.ts | …/ 新建成功<br>…/ 新建成功（建 VM 的接口不可用时回 503 no_provider，不建记录）<br>…/ 新建成功（列表和详情的形状）<br>…/ 新建成功（没有的 ID 和格式不对的 ID 回 404） |
| vm-lifecycle | 新建 VM | 参数不合规 | manager/test/scenarios/vm-lifecycle/create.int.test.ts | …/ 参数不合规<br>…/ 参数不合规（每个字段的边界）<br>…/ 参数不合规（field 是第一个不合规的字段） |
| vm-lifecycle | 新建 VM | 名字重复 | manager/test/scenarios/vm-lifecycle/create.int.test.ts | …/ 名字重复<br>…/ 名字重复（只和已销毁的 VM 重复时可以建） |
| vm-lifecycle | 新建 VM | 建 VM 失败 | manager/test/scenarios/vm-lifecycle/sign-in-states.int.test.ts | describe「…/ 建 VM 失败」（1 个 test） |
| vm-lifecycle | 每台 VM 的接入凭据 | 凭据不落盘 | manager/test/scenarios/vm-lifecycle/agent-token.int.test.ts | …/ 凭据不落盘<br>…/ 凭据不落盘（两台 VM 的凭据不同）<br>…/ 凭据不落盘（create 失败时日志只记错误的类别） |
| vm-lifecycle | 每台 VM 的接入凭据 | 用销毁了的 VM 的凭据连接 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 用销毁了的 VM 的凭据连接（gateway-routing / 中转端连接鉴权 / 已销毁的 VM 的凭据）」（2 个 test）<br>另：待 e2e（19.1） |
| vm-lifecycle | 中转端第一次连上 | 连上后弹出 seed | manager/test/scenarios/vm-lifecycle/connect.int.test.ts | describe「…/ 连上后弹出 seed」（1 个 test） |
| vm-lifecycle | 中转端第一次连上 | 弹出失败 | manager/test/scenarios/vm-lifecycle/connect.int.test.ts | describe「…/ 弹出失败」（1 个 test） |
| vm-lifecycle | 创建超时 | 15 分钟没连上 | manager/test/scenarios/vm-lifecycle/sign-in-states.int.test.ts | describe「…/ 15 分钟没连上」（1 个 test） |
| vm-lifecycle | 分配 | 分配成功 | manager/test/scenarios/vm-lifecycle/assign.int.test.ts | …/ 分配成功<br>…/ 分配成功（别的子账号换票据看不到这台）<br>…/ 分配成功（没有的 VM 和格式不对的 ID 回 404） |
| vm-lifecycle | 分配 | 子账号已经有一台 | manager/test/scenarios/vm-lifecycle/assign.int.test.ts | …/ 子账号已经有一台<br>…/ 子账号已经有一台（同一个子账号的两个分配请求同时到达，只有一个成功） |
| vm-lifecycle | 分配 | 不能改给别人 | manager/test/scenarios/vm-lifecycle/assign.int.test.ts | …/ 不能改给别人<br>…/ 不能改给别人（把分给 alice 的那台再分给 alice 也是 409） |
| vm-lifecycle | 分配 | 旧的销毁后再分一台 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 旧的销毁后再分一台」（2 个 test） |
| vm-lifecycle | 分配 | 停用的子账号 | manager/test/scenarios/vm-lifecycle/assign.int.test.ts | …/ 停用的子账号<br>…/ 停用的子账号（不存在的子账号回 404 no_such_sub_account）<br>…/ 停用的子账号（subAccountId 不是正整数回 400 bad_request） |
| vm-lifecycle | 重启 VM | 重启 | manager/test/scenarios/vm-lifecycle/restart.int.test.ts | …/ 重启<br>…/ 重启（重启的接口报错回 502 restart_failed，状态不变）<br>…/ 重启（建 VM 失败的回 409 create_failed）<br>…/ 重启（已销毁的回 409 destroyed）<br>…/ 重启（没有的 VM 和格式不对的 ID 回 404） |
| vm-lifecycle | 收回和删除 | 收回 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 收回」（2 个 test）<br>另：待 e2e（19.1） |
| vm-lifecycle | 收回和删除 | 确认名不对 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 确认名不对」（2 个 test） |
| vm-lifecycle | 收回和删除 | 中转端不在线 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 中转端不在线」（1 个 test） |
| vm-lifecycle | 收回和删除 | 退出登录超时 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 退出登录超时」（3 个 test） |
| vm-lifecycle | 收回和删除 | 销毁失败后重试 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 销毁失败后重试」（2 个 test） |
| vm-lifecycle | 收回和删除 | 审计不随 VM 删除 | manager/test/scenarios/vm-lifecycle/destroy.int.test.ts | describe「…/ 审计不随 VM 删除」（1 个 test） |
| vm-lifecycle | 在线状态 | 中转端断开 | manager/test/scenarios/vm-lifecycle/connect.int.test.ts | describe「…/ 中转端断开」（1 个 test） |
| **wire-protocol** | | | | |
| wire-protocol | P2 新增的错误码 | 管理端认得 SIGN_IN_FAILED | packages/protocol/test/scenarios/wire-protocol/p2.test.ts | describe「wire-protocol / P2 新增的错误码」> it「管理端认得 SIGN_IN_FAILED：响应通过校验，拿到错误码 SIGN_IN_FAILED 和原因 code_rejected」 |
| wire-protocol | P2 新增的错误码 | 原因不在列表里 | manager/test/scenarios/claude-sign-in/unknown-reason.int.test.ts<br>packages/protocol/test/scenarios/wire-protocol/p2.test.ts | describe「…/ 原因不在列表里」（1 个 test）<br>describe「wire-protocol / P2 新增的错误码」> describe「原因不在列表里（解码那一半）：错误码仍是 SIGN_IN_FAILED，原因按未知处理」（it.each） |
| wire-protocol | 管理端专用的方法和保留的 cid | cid 不对的管理端方法 | agent/test/scenarios/agent-connection/mgr-methods.int.test.ts | describe「…/ cid 不对的管理端方法」（3 个 test） |
| wire-protocol | 管理端专用的方法和保留的 cid | 管理端发来的方法 | agent/test/scenarios/agent-connection/mgr-methods.int.test.ts<br>agent/test/scenarios/vm-health/health.int.test.ts | describe「…/ 管理端发来的方法」（1 个 test）<br>（未点名）describe「vm-health / 健康信息 / 取健康信息」：helpers 以 cid mgr 调 agent.health 并断言成功 |
| wire-protocol | 管理端专用的方法和保留的 cid | 使用端连接的 cid | manager/test/scenarios/gateway-routing/p2-mgr-methods.int.test.ts | describe「…/ 使用端连接的 cid」（1 个 test） |
