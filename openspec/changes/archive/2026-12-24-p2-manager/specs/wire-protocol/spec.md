## ADDED Requirements

### Requirement: P2 新增的错误码

在「错误响应使用统一的错误码」列出的错误码之外，P2 SHALL 新增 `SIGN_IN_FAILED`：Claude 授权失败，`data.reason` 为 `no_link`、`code_rejected`、`incomplete_code`、`timeout`、`not_started`、`cancelled` 之一（见 claude-sign-in）。格式和其余错误码相同，MUST NOT 含凭据和授权的 code。

#### Scenario: 管理端认得 SIGN_IN_FAILED
- **WHEN** 管理端收到中转端回的错误码为 `SIGN_IN_FAILED`、`data` 为 `{"reason":"code_rejected"}` 的响应
- **THEN** 该响应通过校验，调用方拿到错误码 `SIGN_IN_FAILED` 和原因 `code_rejected`

#### Scenario: 原因不在列表里
- **WHEN** 管理端收到错误码为 `SIGN_IN_FAILED`、`data.reason` 为 `whatever` 的响应
- **THEN** 调用方拿到错误码 `SIGN_IN_FAILED`，原因按未知处理，后台显示"授权失败"

### Requirement: 管理端专用的方法和保留的 cid

以下方法 SHALL 只由管理端发给中转端，请求的 cid 固定为保留值 `mgr`：`agent.signIn.start`、`agent.signIn.submit`、`agent.signIn.cancel`、`agent.logout`、`agent.health`、`agent.usage`、`agent.setReclaim`。管理端分配给使用端连接的 cid MUST NOT 是 `mgr`。中转端收到 cid 不是 `mgr` 的这类请求，SHALL 回 `UNKNOWN_METHOD`，不执行。

#### Scenario: cid 不对的管理端方法
- **WHEN** 中转端收到 `{"ch":"rpc","id":"m1","method":"agent.logout","params":{},"cid":"c3"}`
- **THEN** 回 `id` 为 `m1`、错误码为 `UNKNOWN_METHOD` 的响应；没有执行退出登录

#### Scenario: 管理端发来的方法
- **WHEN** 中转端收到 cid 为 `mgr` 的 `agent.health` 请求
- **THEN** 照常执行并回结果

#### Scenario: 使用端连接的 cid
- **WHEN** 管理端接受了 100 条使用端连接
- **THEN** 这些连接的 cid 都不是 `mgr`
