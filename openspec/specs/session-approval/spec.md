# session-approval Specification

## Purpose

规定 claude 要用户批准工具调用、回答提问或确认计划时，中转端怎样把请求送到使用端、怎样收回答交给 claude，以及多个使用端同时在线、请求被撤回时怎样保证每个请求只结束一次。

## Requirements

### Requirement: 审批和提问请求合成为事件

claude 请求批准一次工具调用时（包括提问工具 `AskUserQuestion` 和确认计划工具 `ExitPlanMode`），中转端 SHALL 生成一个请求 ID，在该会话的事件流里追加 `{"type":"control_request","request_id":<请求 ID>,"request":{"subtype":"can_use_tool","tool_name":<工具名>,"input":<工具参数>,"tool_use_id":<工具调用 ID>}}`，格式和 claude stream-json 线上的审批请求一致。claude 给出了权限建议、触发原因或被拦的路径时，分别以 `permission_suggestions`、`decision_reason`、`blocked_path` 带上。请求在被回答或作废之前一直待回答。

#### Scenario: 执行命令请求批准
- **WHEN** 会话以 `default` 模式运行，claude 要调用 `Bash` 执行一条命令
- **THEN** 事件流出现一条 `control_request`：`request.subtype` 为 `can_use_tool`，`request.tool_name` 为 `Bash`，`request.input.command` 是这条命令；`request_id` 只由字母、数字和 `.`、`_`、`-` 组成，首字符为字母或数字

#### Scenario: 提问
- **WHEN** claude 调用 `AskUserQuestion` 向用户提问
- **THEN** 事件流出现一条 `control_request`，`request.tool_name` 为 `AskUserQuestion`，`request.input.questions` 是题目数组

#### Scenario: 确认计划
- **WHEN** 会话以 `plan` 模式运行，claude 写完计划后调用 `ExitPlanMode`
- **THEN** 事件流出现一条 `control_request`，`request.tool_name` 为 `ExitPlanMode`，`request.input.plan` 是计划正文

#### Scenario: 同一会话的请求 ID 不重复
- **WHEN** 一个会话先后出现两个审批请求，其间会话休眠又被接上过一次
- **THEN** 两个请求的 `request_id` 不同

### Requirement: 回答请求

中转端 SHALL 提供 `session.answer` RPC，参数是 `sid`、`requestId` 和回答 `response`，回答的格式和 claude stream-json 线上的审批回答相同：允许为 `{"behavior":"allow","updatedInput":<可选，工具参数>,"updatedPermissions":<可选，权限更新列表>}`，拒绝为 `{"behavior":"deny","message":<给 claude 的说明>,"interrupt":<可选，是否同时中断这一轮>}`。允许时没给 `updatedInput` 的，中转端 MUST 按原来的工具参数交给 claude。回答交给 claude 后返回 `{}`。

#### Scenario: 允许
- **WHEN** 客户端以 `{"behavior":"allow"}` 回答一个 `Bash` 的审批请求
- **THEN** RPC 返回 `{}`；交给 claude 的回答是允许，`updatedInput` 等于请求里的 `input`；事件流随后出现这次工具调用的结果，这一轮以 `result` 结束；`session.list` 里这个会话的 `pending` 为 0

#### Scenario: 拒绝
- **WHEN** 客户端以 `{"behavior":"deny","message":"denied by user"}` 回答一个 `Bash` 的审批请求
- **THEN** RPC 返回 `{}`；交给 claude 的回答是拒绝，`message` 为 `denied by user`；这一轮正常结束，以 `result` 结束

#### Scenario: 回答提问
- **WHEN** 客户端以 `{"behavior":"allow","updatedInput":{"questions":<原题目>,"answers":{"<题目>":"<所选的选项>"}}}` 回答一个 `AskUserQuestion` 请求
- **THEN** RPC 返回 `{}`；交给 claude 的回答里 `updatedInput.answers` 和客户端给的相同；这一轮以 `result` 结束

#### Scenario: 批准计划并切换模式
- **WHEN** 客户端以 `{"behavior":"allow","updatedPermissions":[{"type":"setMode","mode":"acceptEdits","destination":"session"}]}` 回答一个 `ExitPlanMode` 请求
- **THEN** RPC 返回 `{}`；交给 claude 的回答带着这条 `updatedPermissions`；这一轮以 `result` 结束

#### Scenario: 回答格式不对
- **WHEN** 客户端回答时 `behavior` 不是 `allow` 或 `deny`，或者拒绝时没带 `message`，或者 `updatedPermissions` 不是数组
- **THEN** 返回错误码 `BAD_REQUEST`，请求仍待回答，没有任何回答交给 claude

#### Scenario: 请求不存在
- **WHEN** 客户端用一个这个会话里从来没有出现过的 `requestId` 调用 `session.answer`
- **THEN** 返回错误码 `NO_SUCH_REQUEST`

#### Scenario: 会话不存在
- **WHEN** 客户端用一个不存在的 `sid` 调用 `session.answer`
- **THEN** 返回错误码 `NO_SUCH_SESSION`

### Requirement: 每个请求只结束一次

一个请求 SHALL 只被回答一次。请求已经被回答或已经作废以后，再回答它 MUST 返回 `NO_SUCH_REQUEST`，不再把回答交给 claude。

#### Scenario: 两个使用端先后回答
- **WHEN** 两个使用端订阅同一个会话，先后回答同一个审批请求
- **THEN** 先到的回答返回 `{}`，后到的返回 `NO_SUCH_REQUEST`；claude 只收到一次回答，即先到的那个

### Requirement: 请求结束时通知所有订阅者

请求被回答或作废时，中转端 SHALL 在事件流里追加 `{"type":"deepsea_request_settled","request_id":<请求 ID>,"outcome":"answered"}` 或 `"outcome":"cancelled"`，每个请求恰好一条。作废的情况有：claude 撤回了请求（例如这一轮被中断）、会话被关闭、claude 进程退出、会话因无人值守被回收（见 session-idle-reclaim）、合成的请求事件超过事件的深度或大小上限而被换成 `deepsea_event_omitted`（使用端拿不到请求 ID，没法回答）。除 claude 撤回之外，作废时中转端 SHALL 让 claude 立即停下这一轮。会话关闭中或回收中（待回答的请求已经作废、正在等 claude 进程退出）claude 又发来的审批请求，中转端 SHALL 直接拒绝并让这一轮停下，不登记、不发事件。

#### Scenario: 回答后通知
- **WHEN** 两个使用端订阅同一个会话，其中一个回答了审批请求
- **THEN** 两个使用端都收到这个请求的 `deepsea_request_settled`，`outcome` 为 `answered`

#### Scenario: 中断时作废
- **WHEN** 会话有一个待回答的审批请求时，客户端调用 `session.interrupt`
- **THEN** 事件流出现这个请求的 `deepsea_request_settled`，`outcome` 为 `cancelled`；这一轮以 `result` 结束；之后回答这个请求返回 `NO_SUCH_REQUEST`

#### Scenario: 关闭时作废
- **WHEN** 会话有一个待回答的审批请求时，客户端调用 `session.close`
- **THEN** 事件流先出现这个请求的 `deepsea_request_settled`（`outcome` 为 `cancelled`），再出现 `{"type":"deepsea_session_state","state":"ended","reason":"closed"}`

#### Scenario: claude 进程退出时作废
- **WHEN** 会话有一个待回答的审批请求时，claude 进程意外退出
- **THEN** 事件流先出现这个请求的 `deepsea_request_settled`（`outcome` 为 `cancelled`），再出现 `reason` 为 `claude_exited` 的结束事件

#### Scenario: 请求事件超过上限时作废
- **WHEN** claude 请求批准一次调用，参数嵌套得超过事件的深度上限
- **THEN** 事件流里出现 `deepsea_event_omitted` 而没有这个请求的 `control_request`，接着出现 `outcome` 为 `cancelled` 的 `deepsea_request_settled`；`session.list` 里这个会话的 `pending` 为 0；claude 收到拒绝，这一轮停下

#### Scenario: 关闭途中的新请求直接拒绝
- **WHEN** 会话有一个待回答的审批请求时客户端调用 `session.close`，在 claude 进程退出之前 claude 又请求批准一次调用
- **THEN** 第一个请求以 `cancelled` 作废；事件流里没有第二个请求的 `control_request`；claude 收到的两次回答都是拒绝，这一轮停下

### Requirement: 日志不记录请求的内容

中转端的日志里，审批和提问相关的记录 SHALL 只包含会话 ID、请求 ID、工具名和结果（回答、作废），MUST NOT 包含工具参数和回答的内容。

#### Scenario: 审批请求的日志
- **WHEN** claude 请求批准一次 `Bash` 调用，客户端用一个 `message` 含有字符串 `deepsea-secret-marker` 的拒绝来回答
- **THEN** 中转端这期间写出的日志里既不含这条命令的原文，也不含 `deepsea-secret-marker`；日志里有这个请求的请求 ID 和工具名 `Bash`

### Requirement: 列出待回答的请求

中转端 SHALL 提供 `session.pendingRequests` RPC，参数是 `sid`，返回 `{"requests":[...]}`：
- 列表里是该会话当前每个待回答的请求，按请求出现的先后排列；
- 每一项和事件流里这个请求的 `control_request` 事件相同；
- 已回答、已作废的请求不在其中；
- 会话已休眠或已结束时返回空数组；
- 会话不存在时返回 `NO_SUCH_SESSION`。

这个 RPC 只读，MUST NOT 改变请求的状态。

#### Scenario: 有一个待回答的请求
- **WHEN** 会话里 claude 正在等一次 `Bash` 调用的批准，客户端调用 `session.pendingRequests`
- **THEN** 返回的 `requests` 只有一项，和事件流里这个请求的 `control_request` 事件逐字段相同；之后这个请求仍待回答，`session.list` 里这个会话的 `pending` 仍为 1

#### Scenario: 没订阅过的使用端拿到请求并回答
- **WHEN** 使用端 A 订阅着会话时出现了一个审批请求；使用端 B 之后才连上，没有订阅这个会话就调用 `session.pendingRequests`，再用返回的 `request_id` 调用 `session.answer`
- **THEN** B 拿到的这一项和 A 收到的 `control_request` 相同；B 的回答返回 `{}`，A 收到这个请求 `outcome` 为 `answered` 的 `deepsea_request_settled`

#### Scenario: 回答之后
- **WHEN** 一个审批请求被回答之后，客户端调用 `session.pendingRequests`
- **THEN** 返回的 `requests` 为空数组

#### Scenario: 会话已休眠
- **WHEN** 客户端对一个已休眠的会话调用 `session.pendingRequests`
- **THEN** 返回 `{"requests":[]}`，没有启动 claude 进程

#### Scenario: 会话不存在
- **WHEN** 客户端对一个不存在的 `sid` 调用 `session.pendingRequests`
- **THEN** 返回错误码 `NO_SUCH_SESSION`
