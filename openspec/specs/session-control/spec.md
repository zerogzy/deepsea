# session-control Specification

## Purpose

规定使用端在会话进行中切换模型、effort、权限模式和停止后台任务的指令，claude 拒绝或不回应时的错误，以及会话休眠时这些设置怎样保留到下次接上。

## Requirements

### Requirement: 控制指令的结果和错误

中转端 SHALL 提供 `session.setModel`、`session.setEffort`、`session.setPermissionMode`、`session.stopTask` 四个 RPC。会话有 claude 进程时，中转端把指令交给 claude，claude 确认后返回 `{}`。claude 拒绝时 MUST 返回 `CONTROL_FAILED`，`data` 为 `{"reason":"rejected"}`；claude 在控制指令超时时间（默认 30 秒）内没有回应时 MUST 返回 `CONTROL_FAILED`，`data` 为 `{"reason":"timeout"}`。错误的 `message` 是固定的说明文字，不含 claude 返回的原文。会话不存在返回 `NO_SUCH_SESSION`，已结束返回 `SESSION_ENDED`。

#### Scenario: claude 拒绝
- **WHEN** 会话空闲、有 claude 进程，claude 拒绝了客户端的 `session.setModel`
- **THEN** 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `rejected`；会话仍可用，之后发消息正常回复

#### Scenario: claude 不回应
- **WHEN** 控制指令超时时间配置为 T，claude 在 T 内没有回应客户端的 `session.setEffort`
- **THEN** 不早于 T 之后返回错误码 `CONTROL_FAILED`，`data.reason` 为 `timeout`

#### Scenario: 会话已结束
- **WHEN** 客户端对一个已关闭的会话调用 `session.setModel`
- **THEN** 返回错误码 `SESSION_ENDED`

#### Scenario: 会话不存在
- **WHEN** 客户端对一个不存在的 `sid` 调用 `session.setPermissionMode`
- **THEN** 返回错误码 `NO_SUCH_SESSION`

### Requirement: 切换模型

`session.setModel` 的参数 SHALL 是 `sid` 和可选的 `model`，不带 `model` 表示恢复默认模型。

#### Scenario: 切换模型
- **WHEN** 客户端对一个空闲的会话调用 `session.setModel`，`model` 为 `sonnet`
- **THEN** 中转端请 claude 把模型切换为 `sonnet`，claude 确认后返回 `{}`

### Requirement: 切换 effort

`session.setEffort` 的参数 SHALL 是 `sid` 和 `effort`，`effort` 取 `low`、`medium`、`high`、`xhigh`、`max` 之一，或者为 `null`，表示恢复默认。中转端 MUST 只改 effort 这一项设置。

#### Scenario: 切换 effort
- **WHEN** 客户端对一个空闲的会话调用 `session.setEffort`，`effort` 为 `high`
- **THEN** 中转端请 claude 把 effort 设为 `high`，请求里只有 effort 这一项设置，claude 确认后返回 `{}`

#### Scenario: effort 取值不对
- **WHEN** 客户端调用 `session.setEffort`，`effort` 为 `extreme`
- **THEN** 返回错误码 `BAD_REQUEST`，不向 claude 发出请求

### Requirement: 切换权限模式

`session.setPermissionMode` 的参数 SHALL 是 `sid` 和 `mode`，`mode` 的取值和 `session.open` 的 `permissionMode` 相同。

#### Scenario: 切换权限模式
- **WHEN** 客户端对一个空闲的会话调用 `session.setPermissionMode`，`mode` 为 `acceptEdits`
- **THEN** 中转端请 claude 把权限模式切换为 `acceptEdits`，claude 确认后返回 `{}`

### Requirement: 停止后台任务

`session.stopTask` 的参数 SHALL 是 `sid` 和后台任务 ID `taskId`。会话已休眠时没有后台任务，MUST 返回 `CONTROL_FAILED`，`data` 为 `{"reason":"no_process"}`，不启动 claude 进程。

#### Scenario: 停止一个后台任务
- **WHEN** claude 有一个在跑的后台任务，客户端以它的任务 ID 调用 `session.stopTask`
- **THEN** 返回 `{}`；事件流随后出现这个任务的结束通知，状态为 `stopped`

#### Scenario: 任务不存在
- **WHEN** 会话有 claude 进程，客户端以一个不存在的任务 ID 调用 `session.stopTask`
- **THEN** 中转端把指令原样交给 claude；claude 不校验任务 ID、回了成功，RPC 返回 `{}`；事件流里不出现任务结束通知，会话仍可用

#### Scenario: 会话已休眠
- **WHEN** 客户端对一个已休眠的会话调用 `session.stopTask`
- **THEN** 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `no_process`；会话仍为 `dormant`，没有启动 claude 进程

### Requirement: 休眠时的设置保留到下次接上

会话已休眠时，`session.setModel`、`session.setEffort`、`session.setPermissionMode` SHALL 只记下新的设置并返回 `{}`，不启动 claude 进程。会话下次接上时，新的 claude 进程 MUST 以会话当前的模型、effort 和权限模式启动：后设置的覆盖先设置的；claude 自己报告的权限模式变化（例如批准计划时切换的模式）也算在内。

#### Scenario: 休眠时切模型
- **WHEN** 客户端对一个已休眠的会话调用 `session.setModel`，`model` 为 `sonnet`，之后向它发送一条消息
- **THEN** `session.setModel` 返回 `{}`，这时没有启动 claude 进程；发送消息后，新的 claude 进程以模型 `sonnet` 启动

#### Scenario: 接上时沿用休眠前的设置
- **WHEN** 会话以模型 `haiku` 打开，之后成功切换到 effort `low` 和权限模式 `acceptEdits`，再休眠，然后收到一条消息
- **THEN** 新的 claude 进程以模型 `haiku`、effort `low`、权限模式 `acceptEdits` 启动

#### Scenario: 批准计划切换的模式在接上时沿用
- **WHEN** 会话以 `plan` 模式打开，客户端批准计划时以 `updatedPermissions` 切换到 `acceptEdits`，claude 报告了新的权限模式，之后会话休眠，然后收到一条消息
- **THEN** 新的 claude 进程以权限模式 `acceptEdits` 启动
