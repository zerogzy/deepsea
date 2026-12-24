## REMOVED Requirements

### Requirement: 必须先登录

**Reason**: P2 起使用端用子账号的用户名和密码登录，不再填客户端 token（P1c 的设计写明"P1c 先用固定 token，P2 换成子账号登录"）。"token 不对"这个场景不再适用。

**Migration**: 由本变更新增的「必须用子账号登录」取代，原来的首次启动、登录成功、地址不对、证书校验失败四个场景都保留在新需求里，"token 不对"换成"密码不对""被锁定""账号已停用"。

### Requirement: 登录信息加密保存

**Reason**: 保存的不再是客户端 token，而是记住登录的凭据；退出登录要请管理端作废它。

**Migration**: 由本变更新增的「记住登录的凭据加密保存」取代，原来的五个场景都保留，只把 token 换成记住登录的凭据和密码。

## MODIFIED Requirements

### Requirement: 停止

点停止按钮，应用 SHALL 用带 `stopTasks: true` 的 `session.interrupt` 请中转端做两件事：中断当前这一轮，并停掉这个对话所有在跑的后台任务。之后界面显示已停止，后台任务列表里这些任务标为已结束。停止没有完成时，SHALL 按原因提示：连接断了为"连接断了，停止没有完成"；等不到回应为"VM 没有回应，停止没有完成"；`CONTROL_FAILED` 的 `data.step` 为 `interrupt` 时为"这一轮没能中断"，为 `stop_task` 时为"有后台任务没能停掉"；其他为"停止没有完成"。

#### Scenario: 回复进行中停止
- **WHEN** 按录制 `stop-tasks` 回复进行中，另有后台任务在跑，点停止按钮
- **THEN** 中转端收到 `session.interrupt`，参数里 `stopTasks` 为 `true`；回复区显示已停止；后台任务列表里这些任务标为已结束；停止按钮消失

#### Scenario: 中断没成功
- **WHEN** 点停止后，`session.interrupt` 回 `CONTROL_FAILED`，`data` 为 `{"reason":"rejected","step":"interrupt"}`
- **THEN** 提示"这一轮没能中断"；这一轮照常进行，停止按钮还在

#### Scenario: 有任务没停掉
- **WHEN** 点停止后，`session.interrupt` 回 `CONTROL_FAILED`，`data` 为 `{"reason":"timeout","step":"stop_task"}`
- **THEN** 提示"有后台任务没能停掉"

#### Scenario: 停止时断线
- **WHEN** 点停止后、回应之前，应用和管理端的连接断开
- **THEN** 提示"连接断了，停止没有完成"

#### Scenario: 停止没有回应
- **WHEN** 点停止后，`session.interrupt` 一直没有回应，等满这次请求的期限
- **THEN** 提示"VM 没有回应，停止没有完成"

### Requirement: 渲染进程隔离

主窗口 SHALL 满足以下几点：
- 开启 sandbox 和 contextIsolation，关闭 nodeIntegration；
- 页面的 CSP 不允许加载远程脚本，不允许连接远程地址（`connect-src` 只有 `'self'`），不允许加载远程图片（`img-src` 不含 `http:`、`https:`）；
- 渲染进程只能经 `window.api` 和主进程通信；
- 不允许打开新窗口。

回复里的远程图片 SHALL 显示成链接，不加载。

#### Scenario: 渲染进程里没有 Node
- **WHEN** 在主窗口的渲染进程里检查 `typeof require` 和 `typeof process`
- **THEN** 两者都是 `undefined`

#### Scenario: 窗口设置
- **WHEN** 在主进程里读主窗口的 `webPreferences`
- **THEN** `sandbox` 和 `contextIsolation` 为 `true`，`nodeIntegration` 为 `false`

#### Scenario: 打开新窗口
- **WHEN** 渲染进程调用 `window.open('https://example.invalid/')`
- **THEN** 没有新建窗口

#### Scenario: 主窗口的 CSP
- **WHEN** 读主窗口页面的 CSP
- **THEN** `connect-src` 只有 `'self'`；`img-src` 里没有 `http:` 和 `https:`

#### Scenario: 回复里的远程图片
- **WHEN** 回复里有 Markdown 图片 `![图](https://example.invalid/a.png)` 和 HTML `<img src="https://example.invalid/b.png">`
- **THEN** 回复区有一个指向 `https://example.invalid/a.png` 的链接；主进程记下的网络请求里没有发往 `example.invalid` 的

### Requirement: 凭据不进日志和数据文件

应用写的日志和数据目录里的文件 MUST NOT 出现以下内容：
- 密码、记住登录的凭据和连接票据的原文；
- MCP 服务器 env 和 headers 的值。

#### Scenario: 登录并添加 MCP 后
- **WHEN** 用密码 `moor-test-pass-plain` 登录，添加 env 为 `API_KEY=moor-mcp-secret` 的 MCP 服务器，改一次密码，然后退出应用
- **THEN** 数据目录下的所有文件和应用的日志里，都找不到 `moor-test-pass-plain`、新密码、`moor-mcp-secret`，以及任何 `moor_rt_`、`moor_tk_` 开头的字符串

## ADDED Requirements

### Requirement: 每次连接换新的票据

应用每次连接或重连管理端之前，SHALL 先用记住登录的凭据换一张新票据，用它握手。换票据时网络不通，按断线处理，照常重试。

#### Scenario: 断线后重连
- **WHEN** 已连上后，测试断开应用和管理端之间的连接，之后恢复
- **THEN** 恢复后应用又调用了一次 `POST /client/api/ticket`，用新票据握手成功；断开期间的事件补上，没有重复

### Requirement: 没有分配 VM

换票据的结果里 `vm` 为 `null` 时，应用 SHALL 不连接，显示"管理员还没有给你分配 VM"和"重试"按钮，并每 60 秒自动重试一次。分到 VM 后，下一次重试就连上。

#### Scenario: 还没有 VM
- **WHEN** 没有分到 VM 的子账号登录
- **THEN** 显示"管理员还没有给你分配 VM"和"重试"按钮，不显示输入框

#### Scenario: 分到 VM 后重试
- **WHEN** 显示这句提示时，管理员给这个子账号分配了 VM，用户点重试
- **THEN** 应用连上，进入主界面，连接状态显示"已连接"

### Requirement: 改密码

应用 SHALL 提供改密码：填原密码、新密码和确认新密码。两次新密码不一致时只在本地提示，不发请求。成功后保存管理端返回的新凭据，提示"密码已修改"，照常连着用。

#### Scenario: 改密码成功
- **WHEN** 已登录的用户填对原密码、两次一样的新密码，点确定
- **THEN** 提示"密码已修改"；应用重新连上，连接状态显示"已连接"；保存的凭据是管理端返回的新凭据

#### Scenario: 原密码不对
- **WHEN** 改密码时原密码不对
- **THEN** 提示"原密码不对"，仍保持登录

#### Scenario: 两次新密码不一致
- **WHEN** 改密码时两次新密码不一样
- **THEN** 提示"两次输入的新密码不一样"；管理端没有收到改密码的请求

### Requirement: 被管理端断开

连接以以下关闭码断开时，应用 SHALL 停止自动重连，按原因处理：
- 4001：删掉保存的凭据，回到登录页，提示"账号已停用"；
- 4002：重新换一次票据；`vm` 为 `null` 时显示"VM 已被收回"和没有分配 VM 时的页面；
- 4003：重新换一次票据，换到就连上；换不到时删掉保存的凭据，回到登录页，提示"登录已失效，请重新登录"。

#### Scenario: 账号被停用
- **WHEN** 已连上时，连接以 4001 关闭
- **THEN** 回到登录页，提示"账号已停用"；保存的凭据被删掉；之后没有再发起连接

#### Scenario: VM 被收回
- **WHEN** 已连上时连接以 4002 关闭，之后换票据的结果 `vm` 为 `null`
- **THEN** 显示"VM 已被收回"和"管理员还没有给你分配 VM"

#### Scenario: 别处改了密码
- **WHEN** 已连上时连接以 4003 关闭，之后换票据返回 401
- **THEN** 回到登录页，提示"登录已失效，请重新登录"；保存的凭据被删掉

#### Scenario: 自己改了密码
- **WHEN** 这台应用刚改了密码、保存了新凭据，连接以 4003 关闭
- **THEN** 应用用新凭据换到票据，重新连上，不回登录页

### Requirement: 标题栏显示 VM 名

连上后，窗口标题 SHALL 显示"Moor - <VM 显示名>"。

#### Scenario: 标题
- **WHEN** 分到 `vm-a` 的子账号登录并连上
- **THEN** 主窗口的标题为 `Moor - vm-a`

### Requirement: 必须用子账号登录

应用启动时没有保存的登录信息，SHALL 显示登录页，要求填写：
- 网关地址，必须以 `wss://` 开头；
- 用户名和密码；
- 可选的 CA 证书文件。

登录页 SHALL 写明"会话内容会被记录"。登录成功之前，应用 MUST NOT 显示对话界面，也 MUST NOT 向网关以外的地址发起连接。

#### Scenario: 首次启动
- **WHEN** 数据目录是空的，启动应用
- **THEN** 显示登录页，页面上有"会话内容会被记录"；不显示对话列表和输入框

#### Scenario: 登录成功
- **WHEN** 在登录页填入测试管理端的地址、分到 VM 的子账号的用户名和密码、测试 CA 证书，点登录
- **THEN** 进入主界面，连接状态显示"已连接"

#### Scenario: 密码不对
- **WHEN** 在登录页填入错误的密码，点登录
- **THEN** 停在登录页，提示"用户名或密码不对"，数据目录里没有保存登录信息

#### Scenario: 被锁定
- **WHEN** 管理端对登录回 423，`retryAfterSec` 为 600
- **THEN** 停在登录页，提示"尝试次数过多，请 10 分钟后再试"

#### Scenario: 账号已停用
- **WHEN** 管理端对登录回 403，`error` 为 `disabled`
- **THEN** 停在登录页，提示"账号已停用"

#### Scenario: 地址不对
- **WHEN** 在登录页填入以 `ws://` 或 `https://` 开头的地址，点登录
- **THEN** 提示地址必须以 `wss://` 开头，不发起连接

#### Scenario: 证书校验失败
- **WHEN** 在登录页不填 CA 证书，连接用测试 CA 签发证书的管理端
- **THEN** 停在登录页，提示"证书校验失败"，数据目录里没有保存登录信息

### Requirement: 记住登录的凭据加密保存

登录成功后，应用 SHALL 把以下内容保存在数据目录：
- 网关地址、CA 证书和用户名照常保存；
- 记住登录的凭据先用系统的加密存储（Windows 上是 DPAPI）加密再保存，文件里 MUST NOT 出现它的原文；系统加密存储不可用时不保存，下次启动重新要求登录。

密码 MUST NOT 保存。下次启动时有保存的凭据，就自动连接。退出登录 SHALL 请管理端作废这个凭据，删掉保存的凭据，回到登录页，地址、CA 和用户名预先填好。

#### Scenario: 保存的文件里没有凭据和密码原文
- **WHEN** 用密码 `moor-test-pass-plain` 登录成功，然后退出应用
- **THEN** 数据目录下任何文件里都找不到 `moor-test-pass-plain`，也找不到管理端发给它的 `moor_rt_` 凭据原文

#### Scenario: 重启后自动连接
- **WHEN** 登录成功后退出应用，再启动
- **THEN** 不显示登录页，直接进入主界面，连接状态显示"已连接"

#### Scenario: 退出登录
- **WHEN** 登录成功后点退出登录
- **THEN** 管理端收到 `POST /client/api/logout`；回到登录页，地址和用户名已填好、密码为空；再启动应用仍显示登录页

#### Scenario: 保存的凭据被拒绝
- **WHEN** 保存了登录信息后，这个凭据在管理端被作废或过期，再启动应用
- **THEN** 回到登录页，提示"登录已失效，请重新登录"，保存的凭据被删掉

#### Scenario: 系统加密存储不可用
- **WHEN** 系统加密存储不可用时登录成功，然后退出应用，再启动
- **THEN** 数据目录里没有保存凭据，再启动时显示登录页
