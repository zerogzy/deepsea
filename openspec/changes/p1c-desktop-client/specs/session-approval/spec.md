## ADDED Requirements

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
- **THEN** B 拿到的这一项和 A 收到的 `control_request` 相同；B 的回答返回 `{}`，A 收到这个请求 `outcome` 为 `answered` 的 `moor_request_settled`

#### Scenario: 回答之后
- **WHEN** 一个审批请求被回答之后，客户端调用 `session.pendingRequests`
- **THEN** 返回的 `requests` 为空数组

#### Scenario: 会话已休眠
- **WHEN** 客户端对一个已休眠的会话调用 `session.pendingRequests`
- **THEN** 返回 `{"requests":[]}`，没有启动 claude 进程

#### Scenario: 会话不存在
- **WHEN** 客户端对一个不存在的 `sid` 调用 `session.pendingRequests`
- **THEN** 返回错误码 `NO_SUCH_SESSION`
