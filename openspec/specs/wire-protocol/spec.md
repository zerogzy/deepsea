# wire-protocol Specification

## Purpose

定义中转端、管理端和客户端之间传输的帧格式、校验规则和错误码，让三端按同一份契约收发消息，并在边界上拒绝格式不对的输入。

## Requirements

### Requirement: 帧是带通道字段的 JSON 文本

每一帧 SHALL 是一个 UTF-8 编码的 JSON 对象，以 WebSocket 文本消息发送，`ch` 字段标明通道。P0 有三种通道：`session`（会话事件，只由中转端发出，经管理端送到客户端）、`rpc`（请求和响应）、`ctl`（连接层通知，由管理端发出）。

#### Scenario: 合法的会话事件帧
- **WHEN** 客户端收到 `{"ch":"session","sid":"<会话 ID>","seq":3,"msg":{...}}`
- **THEN** 该帧通过校验，按会话事件处理

#### Scenario: 合法的 RPC 请求和响应
- **WHEN** 一端发出 `{"ch":"rpc","id":"r1","method":"exec","params":{...}}`
- **THEN** 对端回复的帧带相同的 `id`，并且只带 `result` 或 `error` 两者之一

### Requirement: 收到的帧必须先校验再处理

各端 SHALL 对收到的每一帧做运行时校验：不是 JSON、不是对象、缺少必需字段、字段类型不对、通道或方法未知，都判为非法帧。非法帧 MUST NOT 被执行或转发。

#### Scenario: 不是 JSON 的消息
- **WHEN** 一端收到一条无法解析为 JSON 的文本消息
- **THEN** 该消息被丢弃，不执行任何动作，连接保持

#### Scenario: 带 id 的非法 RPC 请求
- **WHEN** 一端收到 `ch` 为 `rpc`、带 `id`、但 `params` 不符合该方法要求的请求
- **THEN** 回复该 `id` 的错误响应，错误码为 `BAD_REQUEST`，请求不被执行

#### Scenario: 未知的 RPC 方法
- **WHEN** 一端收到方法名不在已知列表里的 RPC 请求
- **THEN** 回复错误码 `UNKNOWN_METHOD`

#### Scenario: 嵌套过深的帧
- **WHEN** 一端收到 JSON 嵌套（对象和数组）超过 64 层的帧，即使它是带 `id` 的 RPC 请求
- **THEN** 该帧被丢弃，不回复、不执行，连接保持（为了不让解析和重新编码耗尽 CPU，这种帧不做完整解析，拿不到可信的 `id`）

#### Scenario: id 含不允许的字符
- **WHEN** 一端收到的 RPC 请求的 `id` 不是由允许的字符组成（只允许字母、数字和 `.`、`_`、`-`，首字符必须是字母或数字，最长 128 个字符）
- **THEN** 该请求被丢弃，不回复、不执行，连接保持

#### Scenario: 二进制消息
- **WHEN** 一端收到 WebSocket 二进制消息
- **THEN** 该消息被丢弃，不执行任何动作

### Requirement: 帧大小有上限

单帧大小 SHALL 有上限，默认 16 MiB。超过上限的帧 MUST 被拒绝，不得因为一条超大消息耗尽内存。

#### Scenario: 超过上限的帧
- **WHEN** 一端收到超过上限的帧
- **THEN** 该帧被拒绝，发送方的连接被关闭，接收方继续正常服务其他连接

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
