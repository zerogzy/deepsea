# wire-protocol Specification

## Purpose

定义中转端、管理端和客户端之间传输的帧格式、校验规则和错误码，让三端按同一份契约收发消息，并在边界上拒绝格式不对的输入。

## Requirements

### Requirement: 帧是带通道字段的 JSON 文本

除流帧以外，每一帧 SHALL 是一个 UTF-8 编码的 JSON 对象，以 WebSocket 文本消息发送，`ch` 字段标明通道。通道有三种：
- `session`：会话事件，只由中转端发出，经管理端送到客户端；
- `rpc`：请求和响应；
- `ctl`：连接层通知，种类见「连接层通知的种类」。

流帧以 WebSocket 二进制消息发送，格式见 stream-channel。

#### Scenario: 合法的会话事件帧
- **WHEN** 客户端收到 `{"ch":"session","sid":"<会话 ID>","seq":3,"msg":{...}}`
- **THEN** 该帧通过校验，按会话事件处理

#### Scenario: 合法的 RPC 请求和响应
- **WHEN** 一端发出 `{"ch":"rpc","id":"r1","method":"exec","params":{...}}`
- **THEN** 对端回复的帧带相同的 `id`，并且只带 `result` 或 `error` 两者之一

#### Scenario: 合法的流帧
- **WHEN** 客户端收到一条符合流帧格式的二进制消息，流 ID 是一个已打开的流
- **THEN** 该消息按流帧处理，不按 JSON 解析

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
- **WHEN** 一端收到一条不符合流帧格式的 WebSocket 二进制消息（例如把一个 JSON 请求原样作为二进制消息发送）
- **THEN** 该消息被丢弃，不执行任何动作，连接保持

### Requirement: 帧大小有上限

单帧大小 SHALL 有上限，默认 16 MiB。超过上限的帧 MUST 被拒绝，不得因为一条超大消息耗尽内存。

#### Scenario: 超过上限的帧
- **WHEN** 一端收到超过上限的帧
- **THEN** 该帧被拒绝，发送方的连接被关闭，接收方继续正常服务其他连接

### Requirement: 错误响应使用统一的错误码

RPC 错误响应 SHALL 是 `{"code":"<错误码>","message":"<说明>","data":<可选的附加信息>}`，流的 ERROR 帧载荷用同样的格式。错误码有：
- P0：`BAD_REQUEST`、`UNKNOWN_METHOD`、`AGENT_OFFLINE`、`NO_SUCH_SESSION`、`SESSION_ENDED`、`STREAM_GAP`、`EXEC_FAILED`、`INTERNAL`；
- P1a 新增：`NO_SUCH_CONVERSATION`（要接上的 Claude 对话没有会话记录）、`NO_SUCH_REQUEST`（审批或提问请求不存在或已经结束）、`CONTROL_FAILED`（claude 拒绝了控制指令或没有回应）；
- P1b 新增：`FS_FAILED`（文件操作因文件系统原因失败，`data.reason` 说明原因，取值见 agent-files）、`CANCELLED`（流被使用端取消）。

错误响应 MUST NOT 包含任何凭据。

#### Scenario: 错误响应的格式
- **WHEN** 一个 RPC 请求处理失败
- **THEN** 响应为 `{"ch":"rpc","id":"<请求 id>","error":{"code":"<上述错误码之一>","message":"<说明>"}}`，需要时带 `data`

#### Scenario: 内部错误不泄露细节
- **WHEN** 处理请求时发生未预料的异常
- **THEN** 响应错误码为 `INTERNAL`，`message` 是概括性说明，不包含堆栈、文件路径或凭据

#### Scenario: 客户端认得新增的错误码
- **WHEN** 客户端收到错误码为 `NO_SUCH_CONVERSATION`、`NO_SUCH_REQUEST`、`CONTROL_FAILED`、`FS_FAILED` 或 `CANCELLED` 的错误响应
- **THEN** 该响应通过校验，按对应的错误码交给调用方，不被当成格式不对的响应丢弃

#### Scenario: FS_FAILED 带原因
- **WHEN** 客户端收到错误码为 `FS_FAILED`、`data` 为 `{"reason":"exists"}` 的错误响应
- **THEN** 调用方拿到的错误带错误码 `FS_FAILED` 和原因 `exists`

### Requirement: 连接层通知的种类

`ctl` 帧 SHALL 只有以下几种，按方向区分。收到的 `ctl` 种类不认识或不该出现在这个方向，MUST 被丢弃，连接保持。
- 管理端发给使用端：
  - `{"ch":"ctl","type":"agent_status","online":<布尔>}`；
  - `{"ch":"ctl","type":"subscription_lost","sid":<会话 ID>,"oldestSeq":<整数>}`。
- 管理端发给中转端：
  - `{"ch":"ctl","type":"client_gone","cid":<cid>}`；
  - `{"ch":"ctl","type":"client_flow","cid":<cid>,"paused":<布尔>}`。
- 中转端发给管理端：`{"ch":"ctl","type":"subscription_lost","cid":<cid>,"sid":<会话 ID>,"oldestSeq":<整数>}`。

#### Scenario: 中转端认得 client_flow
- **WHEN** 中转端收到 `{"ch":"ctl","type":"client_flow","cid":"c1","paused":true}`
- **THEN** 该帧通过校验，按暂停 `c1` 的通知处理

#### Scenario: 使用端认得 subscription_lost
- **WHEN** 使用端收到 `{"ch":"ctl","type":"subscription_lost","sid":"s1","oldestSeq":120}`
- **THEN** 该帧通过校验，按 `s1` 有事件丢失处理

#### Scenario: 方向不对的通知
- **WHEN** 管理端从使用端连接收到 `{"ch":"ctl","type":"client_flow","cid":"c1","paused":true}`
- **THEN** 该帧被丢弃，中转端收不到，连接保持

### Requirement: P2 新增的错误码

在「错误响应使用统一的错误码」列出的错误码之外，P2 SHALL 新增 `SIGN_IN_FAILED`：Claude 授权失败，`data.reason` 为 `no_link`、`code_rejected`、`incomplete_code`、`timeout`、`not_started`、`cancelled` 之一（见 claude-sign-in）。格式和其余错误码相同，MUST NOT 含凭据和授权的 code。

#### Scenario: 管理端认得 SIGN_IN_FAILED
- **WHEN** 管理端收到中转端回的错误码为 `SIGN_IN_FAILED`、`data` 为 `{"reason":"code_rejected"}` 的响应
- **THEN** 该响应通过校验，调用方拿到错误码 `SIGN_IN_FAILED` 和原因 `code_rejected`

#### Scenario: 原因不在列表里
- **WHEN** 管理端收到错误码为 `SIGN_IN_FAILED`、`data.reason` 为 `whatever` 的响应
- **THEN** 调用方拿到错误码 `SIGN_IN_FAILED`，原因按未知处理，后台显示"授权失败"

### Requirement: 管理端专用的方法和保留的 cid

以下方法 SHALL 只由管理端发给中转端，请求的 cid 固定为保留值 `mgr`：`agent.signIn.start`、`agent.signIn.submit`、`agent.signIn.cancel`、`agent.logout`、`agent.health`、`agent.usage`、`agent.setReclaim`、`agent.upgrade.begin`、`agent.upgrade.chunk`、`agent.upgrade.commit`、`agent.upgrade.abort`。管理端分配给使用端连接的 cid MUST NOT 是 `mgr`。中转端收到 cid 不是 `mgr` 的这类请求，SHALL 回 `UNKNOWN_METHOD`，不执行。

#### Scenario: cid 不对的管理端方法
- **WHEN** 中转端收到 `{"ch":"rpc","id":"m1","method":"agent.logout","params":{},"cid":"c3"}`
- **THEN** 回 `id` 为 `m1`、错误码为 `UNKNOWN_METHOD` 的响应；没有执行退出登录

#### Scenario: 管理端发来的方法
- **WHEN** 中转端收到 cid 为 `mgr` 的 `agent.health` 请求
- **THEN** 照常执行并回结果

#### Scenario: 使用端连接的 cid
- **WHEN** 管理端接受了 100 条使用端连接
- **THEN** 这些连接的 cid 都不是 `mgr`

#### Scenario: 使用端调不到升级的方法
- **WHEN** 中转端收到 cid 为 `c3` 的 `agent.upgrade.begin`、`agent.upgrade.chunk`、`agent.upgrade.commit` 或 `agent.upgrade.abort` 请求
- **THEN** 每一个都回 `UNKNOWN_METHOD`；暂存目录里没有建任何文件，升级脚本没有被调用

#### Scenario: 管理端不转发使用端发来的升级方法
- **WHEN** 一个使用端向管理端发 `agent.upgrade.begin` 请求
- **THEN** 管理端回 `UNKNOWN_METHOD`，没有转发给中转端

### Requirement: P3b 新增的错误码

在已有的错误码之外，P3b SHALL 新增 `UPGRADE_FAILED`：中转端升级失败，`data.reason` 为 `unsupported`、`busy`、`bad_offset`、`too_large`、`bad_package`、`not_started`、`script_failed` 之一（见 agent-upgrade）。格式和其余错误码相同，MUST NOT 含升级包的内容。

#### Scenario: 管理端认得 UPGRADE_FAILED
- **WHEN** 管理端收到中转端回的错误码为 `UPGRADE_FAILED`、`data` 为 `{"reason":"bad_package"}` 的响应
- **THEN** 该响应通过校验，调用方拿到错误码 `UPGRADE_FAILED` 和原因 `bad_package`

#### Scenario: 原因不在列表里
- **WHEN** 管理端收到错误码为 `UPGRADE_FAILED`、`data.reason` 为 `whatever` 的响应
- **THEN** 调用方拿到错误码 `UPGRADE_FAILED`，原因按未知处理，这次升级记为失败

### Requirement: 升级方法的参数

`agent.upgrade.begin` 的参数 SHALL 是 `{version, size, sha256}`：`version` 是 16 个小写十六进制字符，`size` 是 1 到 67108864 的整数，`sha256` 是 64 个小写十六进制字符。`agent.upgrade.chunk` 的参数是 `{offset, data}`：`offset` 是非负整数，`data` 是 base64 字符串，解出来 1 到 1048576 字节，结果是 `{received}`。`agent.upgrade.commit`、`agent.upgrade.abort` 的参数和结果都是 `{}`。不合规的参数回 `BAD_REQUEST`。

#### Scenario: chunk 太大
- **WHEN** 中转端收到 `data` 解出来超过 1048576 字节的 `agent.upgrade.chunk`
- **THEN** 回 `BAD_REQUEST`，已收到的字节数不变

#### Scenario: data 不是 base64
- **WHEN** 中转端收到 `data` 为 `***` 的 `agent.upgrade.chunk`
- **THEN** 回 `BAD_REQUEST`

#### Scenario: 合规的 chunk
- **WHEN** `begin` 之后中转端收到 `offset` 为 0、`data` 解出来 262144 字节的 `agent.upgrade.chunk`
- **THEN** 回 `{"received":262144}`
