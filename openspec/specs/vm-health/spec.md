# vm-health Specification

## Purpose

规定中转端向管理端报告哪些健康信息（claude 版本、Claude 登录状态和账号信息、磁盘和内存、额度、claude.ai 连接器），管理端怎样取、怎样提示，以及这些信息只给管理员看、子账号看不到。

## Requirements

### Requirement: 健康信息

中转端 SHALL 提供 `agent.health`，返回：claude 版本；`claude auth status --json` 里的 `loggedIn`、`authMethod`、`email`、`orgId`、`orgName`、`subscriptionType`、`planTier`、`loginExpiresAt`；家目录所在磁盘的总量和剩余；内存的总量和可用；claude.ai 连接器的名字列表；5 小时和每周额度。某一项取不到时这一项为 `null`，其余照常返回。管理端对在线的 VM 每 60 秒取一次。

#### Scenario: 取健康信息
- **WHEN** 管理端对一台在线的 VM 调用 `agent.health`，VM 里的 claude（按录制回放）给出版本和登录状态
- **THEN** 返回的 `claudeVersion` 是录制里的版本；`auth.loggedIn` 为 `true`，`auth.email` 是录制脱敏后的地址；`disk.totalBytes`、`memory.totalBytes` 是正整数，`disk.freeBytes`、`memory.availableBytes` 是不大于总量的非负整数

#### Scenario: claude 命令失败
- **WHEN** `claude auth status --json` 以非 0 退出，且输出不是 `loggedIn` 为 `false` 的合法 JSON
- **THEN** `auth` 为 `null`，`claudeVersion`、`disk`、`memory` 照常返回

#### Scenario: 没登录时 auth status 以非 0 退出
- **WHEN** `claude auth status --json`（按录制 `auth-status-logged-out` 回放）输出 `loggedIn` 为 `false` 的合法 JSON 并以 1 退出
- **THEN** `auth` 不为 `null`，`auth.loggedIn` 为 `false`；`claudeVersion`、`disk`、`memory` 照常返回

#### Scenario: 每 60 秒取一次
- **WHEN** 一台 VM 在线 3 分钟（测试用可注入的时钟）
- **THEN** 管理端调用了 3 次 `agent.health`；后台 `GET /admin/api/vms/<ID>` 里的健康信息是最后一次的结果

### Requirement: 登录失效时提示

`ready` 或 `assigned` 的 VM 的健康信息里 `auth.loggedIn` 为 `false` 时，管理端 SHALL 给这台 VM 标 `loginInvalid`，在告警页记一条，提示管理员重新授权。重新授权成功后去掉这个标记。

#### Scenario: 登录失效
- **WHEN** 一台 `assigned` 的 VM 的健康信息变成 `loggedIn` 为 `false`
- **THEN** 这台 VM 的 `loginInvalid` 为 `true`，告警页多一条登录失效的告警；状态仍为 `assigned`

#### Scenario: 重新授权后
- **WHEN** 标了 `loginInvalid` 的 VM 重新授权成功
- **THEN** `loginInvalid` 为 `false`

### Requirement: 额度

中转端 SHALL 每 10 分钟用 VM 里的 Claude 登录查一次 5 小时额度和每周额度（各自的已用百分比和重置时间），结果缓存起来随健康信息返回。查询失败时额度为 `null`，带失败原因，不影响其他项。

#### Scenario: 查到额度
- **WHEN** 额度接口（按录制回放）返回 5 小时已用 42%、每周已用 10%
- **THEN** 健康信息里 `quota.fiveHour.percent` 为 42，`quota.sevenDay.percent` 为 10，各带重置时间

#### Scenario: 额度接口失败
- **WHEN** 额度接口返回 401
- **THEN** 健康信息里 `quota` 为 `null`，`quotaError` 为 `unauthorized`；其余项照常

### Requirement: 关掉 claude.ai 连接器

中转端 SHALL 在自己的环境里设 `ENABLE_CLAUDEAI_MCP_SERVERS=false`，它起的 claude 会话和 exec 都继承这个值。

#### Scenario: 会话和 exec 的环境
- **WHEN** 中转端开一个会话，再执行 exec `printenv ENABLE_CLAUDEAI_MCP_SERVERS`
- **THEN** 会话的 claude 进程环境里 `ENABLE_CLAUDEAI_MCP_SERVERS` 为 `false`；exec 输出 `false`

### Requirement: 检测 claude.ai 连接器

中转端 SHALL 每 10 分钟在去掉 `ENABLE_CLAUDEAI_MCP_SERVERS` 的环境里跑一次 `claude mcp list`（最多 60 秒），把以 `claude.ai ` 开头的条目名作为连接器列表。列表不为空时，管理端在这台 VM 上标 `connectors`，告警页记一条，提示"这个订阅账号接了 claude.ai 连接器，子账号能用到，请到 claude.ai 断开"。

#### Scenario: 接了一个连接器
- **WHEN** `claude mcp list`（按录制回放）列出 `claude.ai DeepSea Test Docs: ... - ✔ Connected` 和一个 `plugin:` 开头的条目
- **THEN** 健康信息里连接器列表只有 `claude.ai DeepSea Test Docs`；后台这台 VM 显示这句提示，告警页多一条

#### Scenario: 检测时不带关闭的变量
- **WHEN** 中转端跑检测用的 `claude mcp list`
- **THEN** 这个进程的环境里没有 `ENABLE_CLAUDEAI_MCP_SERVERS`

#### Scenario: 检测超时
- **WHEN** `claude mcp list` 60 秒没有结束
- **THEN** 这个进程被结束；健康信息里连接器列表为 `null`，其余项照常

### Requirement: 健康信息只给管理员看

健康信息、Claude 账号信息和额度 SHALL 只出现在后台。管理端 MUST NOT 把它们转给使用端；使用端发来的 `agent.` 方法按 wire-protocol 拒绝。

#### Scenario: 使用端收不到健康信息
- **WHEN** 一台 VM 有使用端连着，管理端对它取了一次健康信息
- **THEN** 使用端连接这期间收到的帧里，找不到健康信息里的 `email`、`orgName` 和额度百分比

#### Scenario: 换票据的响应
- **WHEN** 子账号换票据
- **THEN** 响应里只有 `ticket`、`expiresInMs` 和 `vm.name`，没有 Claude 账号信息和额度
