## MODIFIED Requirements

### Requirement: 错误响应使用统一的错误码

RPC 错误响应 SHALL 是 `{"code":"<错误码>","message":"<说明>","data":<可选的附加信息>}`。错误码有：`BAD_REQUEST`、`UNKNOWN_METHOD`、`AGENT_OFFLINE`、`NO_SUCH_SESSION`、`SESSION_ENDED`、`STREAM_GAP`、`EXEC_FAILED`、`INTERNAL`，以及 P1a 新增的 `NO_SUCH_CONVERSATION`（要接上的 Claude 对话没有会话记录）、`NO_SUCH_REQUEST`（审批或提问请求不存在或已经结束）、`CONTROL_FAILED`（claude 拒绝了控制指令或没有回应）。错误响应 MUST NOT 包含任何凭据。

#### Scenario: 错误响应的格式
- **WHEN** 一个 RPC 请求处理失败
- **THEN** 响应为 `{"ch":"rpc","id":"<请求 id>","error":{"code":"<上述错误码之一>","message":"<说明>"}}`，需要时带 `data`

#### Scenario: 内部错误不泄露细节
- **WHEN** 处理请求时发生未预料的异常
- **THEN** 响应错误码为 `INTERNAL`，`message` 是概括性说明，不包含堆栈、文件路径或凭据

#### Scenario: 客户端认得新增的错误码
- **WHEN** 客户端收到错误码为 `NO_SUCH_CONVERSATION`、`NO_SUCH_REQUEST` 或 `CONTROL_FAILED` 的错误响应
- **THEN** 该响应通过校验，按对应的错误码交给调用方，不被当成格式不对的响应丢弃
