# agent-session Specification

## Purpose

规定中转端怎样驱动 claude：每个会话对应一个常驻的 claude 进程，多轮对话复用它；客户端可以开会话、发消息、中断、关会话，claude 进程出问题时会话有明确的结束状态。

## Requirements

### Requirement: 开会话

中转端 SHALL 提供 `session.open` RPC，参数可带工作目录 `cwd`、模型 `model`、权限模式 `permissionMode`、effort `effort`，以及要接上的 Claude 对话 ID `resume`。成功时返回 `{"sid":<会话 ID>,"claudeSessionId":<Claude 对话 ID>,"attached":<是否接上了已有会话>}`。会话 ID 由中转端生成，全局唯一。不带 `resume` 时，中转端新生成一个 UUID 作为 Claude 对话 ID，并启动一个以它为对话 ID 的常驻 claude 进程。

#### Scenario: 开一个新会话
- **WHEN** 客户端调用 `session.open`，不带参数
- **THEN** 返回的 `sid` 是新会话 ID，`claudeSessionId` 是 UUID，`attached` 为 `false`；该会话处于空闲状态，可以接收消息；发出第一条消息后，事件流里 claude 的初始化消息（`type` 为 `system`、`subtype` 为 `init`）的 `session_id` 等于 `claudeSessionId`

#### Scenario: 工作目录不存在
- **WHEN** 客户端调用 `session.open`，`cwd` 指向一个不存在的目录
- **THEN** 返回错误码 `BAD_REQUEST`，不启动 claude 进程

#### Scenario: 带模型和 effort
- **WHEN** 客户端调用 `session.open`，带 `model` 为 `haiku`、`effort` 为 `low`
- **THEN** claude 进程以模型 `haiku`、effort `low` 启动

#### Scenario: 参数取值不合法
- **WHEN** 客户端调用 `session.open`，`permissionMode` 不在允许的取值里，或者 `effort` 不在允许的取值里，或者 `resume` 不是 UUID
- **THEN** 返回错误码 `BAD_REQUEST`，不启动 claude 进程

### Requirement: 多轮对话复用同一个 claude 进程

同一个会话在两次空闲回收之间的所有轮次 SHALL 由同一个 claude 进程处理。中转端 MUST NOT 为每一轮启动新的 claude 进程，只有会话休眠后的下一条消息才会启动新的 claude 进程（见 session-idle-reclaim）。

#### Scenario: 连续两轮对话
- **WHEN** 客户端在同一个会话里先后发送两条消息，两轮都正常结束，期间会话没有被回收
- **THEN** 两轮由同一个 claude 进程处理，会话期间只启动过一次 claude 进程

### Requirement: 发送消息

中转端 SHALL 提供 `session.send` RPC，参数是 `sid` 和一条用户消息 `message`（格式与 claude stream-json 输入中的 `user` 消息相同）。消息进入该会话的输入队列后返回成功；这一轮的输出通过会话事件流送出。

#### Scenario: 发一条消息并收到回复
- **WHEN** 客户端向空闲会话发送一条用户消息
- **THEN** RPC 返回成功；该会话的事件流随后依次出现这一轮的 claude 输出，并以这一轮的 `result` 消息结束

#### Scenario: 会话不存在
- **WHEN** 客户端向不存在的 `sid` 发送消息
- **THEN** 返回错误码 `NO_SUCH_SESSION`

#### Scenario: 消息格式不对
- **WHEN** `message` 不是合法的用户消息
- **THEN** 返回错误码 `BAD_REQUEST`，消息不进入队列

### Requirement: 中断当前轮次

中转端 SHALL 提供 `session.interrupt` RPC，中断该会话正在进行的轮次。中断后会话保持可用，可以继续发送消息。

#### Scenario: 回复进行中中断
- **WHEN** claude 正在输出回复时，客户端调用 `session.interrupt`
- **THEN** RPC 返回成功，这一轮停止并结束；之后客户端再发一条消息，能正常得到回复

#### Scenario: 空闲时中断
- **WHEN** 会话没有进行中的轮次，客户端调用 `session.interrupt`
- **THEN** RPC 返回成功，会话状态不变

#### Scenario: 休眠时中断
- **WHEN** 会话已休眠，客户端调用 `session.interrupt`
- **THEN** RPC 返回成功，会话仍为 `dormant`，不启动 claude 进程

### Requirement: 关闭会话

中转端 SHALL 提供 `session.close` RPC，结束该会话的 claude 进程（会话已休眠时没有进程要结束）。关闭后，事件流追加一条结束事件，再对该会话发消息或中断都返回 `SESSION_ENDED`（会话被释放之后除外，见「已结束的会话最多保留 16 个」）。

#### Scenario: 关闭后再发消息
- **WHEN** 客户端关闭一个会话后，又向它发送消息
- **THEN** 返回错误码 `SESSION_ENDED`；该会话的 claude 进程已经退出

#### Scenario: 关闭休眠的会话
- **WHEN** 客户端关闭一个已休眠的会话
- **THEN** RPC 返回成功，事件流追加 `{"type":"moor_session_state","state":"ended","reason":"closed"}`，会话状态为 `ended`，期间不启动 claude 进程

### Requirement: claude 进程意外退出时会话结束

claude 进程意外退出时，中转端 SHALL 把该会话标为已结束，在事件流里追加一条结束事件并写明原因。中转端本身和其他会话 MUST 不受影响。

#### Scenario: claude 进程崩溃
- **WHEN** 一个会话的 claude 进程在回复过程中意外退出
- **THEN** 该会话的事件流出现 `{"type":"moor_session_state","state":"ended","reason":"<原因>"}`；再向它发消息返回 `SESSION_ENDED`；同一中转端上的其他会话照常工作

### Requirement: 已结束的会话最多保留 16 个

中转端 SHALL 最多保留 16 个已结束的会话（连同它们的事件缓冲）。再有会话结束、已结束的超过 16 个时，中转端 MUST 释放结束得最早的那个：释放后它不再出现在 `session.list` 里，对它的任何方法都返回 `NO_SUCH_SESSION`，它的订阅随之取消。进行中的会话 MUST 不受影响。

#### Scenario: 第 17 个会话结束
- **WHEN** 中转端上已有 16 个已结束的会话和 2 个空闲会话，客户端关闭其中一个空闲会话
- **THEN** 最早结束的那个会话不再出现在 `session.list` 里，对它调用 `session.subscribe`、`session.send`、`session.interrupt`、`session.close` 都返回 `NO_SUCH_SESSION`；其余 16 个已结束的会话（含刚关闭的这个）仍在列表里、能订阅补发；另一个空闲会话仍为 `idle`

### Requirement: 列出会话

中转端 SHALL 提供 `session.list` RPC，返回当前所有会话的 `sid`、状态（`idle`、`running`、`dormant`、`ended`）、最新事件序号、Claude 对话 ID `claudeSessionId` 和待回答的请求数 `pending`（已释放的会话不在其中）。

#### Scenario: 列出会话
- **WHEN** 中转端上有一个空闲会话、一个正在回复的会话和一个已休眠的会话，客户端调用 `session.list`
- **THEN** 返回三个会话，状态分别为 `idle`、`running` 和 `dormant`，各带最新事件序号、`claudeSessionId` 和 `pending`

#### Scenario: 有待回答的请求
- **WHEN** 一个会话里 claude 正在等待一次工具调用的批准，客户端调用 `session.list`
- **THEN** 这个会话的状态为 `running`，`pending` 为 1

### Requirement: 接上一个旧对话

`session.open` 带 `resume` 时，中转端 SHALL 先确认这个工作目录下有该 Claude 对话的会话记录，再启动一个接续这个对话的 claude 进程；返回的 `claudeSessionId` 是 `resume` 的小写形式（`resume` 按小写比较）。找不到会话记录时 MUST 返回 `NO_SUCH_CONVERSATION`，不启动 claude 进程，错误信息里不出现路径。

#### Scenario: 接上一个已关闭的对话
- **WHEN** 会话 A 关闭以后，客户端用相同的 `cwd`、以 A 的 `claudeSessionId` 作为 `resume` 调用 `session.open`
- **THEN** 返回一个不同于 A 的新 `sid`，`claudeSessionId` 等于 `resume`，`attached` 为 `false`；claude 以接续该对话的方式启动；发一条消息后正常得到回复，初始化消息的 `session_id` 等于 `resume`

#### Scenario: 对话不存在
- **WHEN** 客户端以一个在该工作目录下没有会话记录的 UUID 作为 `resume` 调用 `session.open`
- **THEN** 返回错误码 `NO_SUCH_CONVERSATION`，不启动 claude 进程，错误的 `message` 里不含工作目录的路径

### Requirement: 同一个对话同时只有一个会话

同一个 Claude 对话 SHALL 同时最多对应一个未结束的会话。`session.open` 带的 `resume` 等于某个未结束（`idle`、`running` 或 `dormant`）会话的 `claudeSessionId` 时，中转端 MUST 返回那个会话的 `sid`，`attached` 为 `true`，不启动新的 claude 进程，忽略这次带的其他参数。

#### Scenario: 打开一个正在回复的对话
- **WHEN** 会话 A 正在回复时，客户端以 A 的 `claudeSessionId` 作为 `resume` 调用 `session.open`
- **THEN** 返回 A 的 `sid`，`attached` 为 `true`；中转端没有再启动 claude 进程，A 的这一轮照常结束

#### Scenario: 打开一个已休眠的对话
- **WHEN** 会话 A 已休眠，客户端以 A 的 `claudeSessionId` 作为 `resume`、带另一个模型调用 `session.open`
- **THEN** 返回 A 的 `sid`，`attached` 为 `true`；A 仍为 `dormant`，没有启动 claude 进程；A 下次接上时用的仍是原来的模型

### Requirement: 按会话选择权限模式

`session.open` 的 `permissionMode` SHALL 取 `default`、`acceptEdits`、`bypassPermissions`、`plan`、`dontAsk`、`auto` 之一，不带时为 `auto`。claude 按这个模式决定哪些工具调用要先请求批准，需要批准时按 session-approval 发出请求。

#### Scenario: 默认模式下执行命令要先批准
- **WHEN** 会话以 `default` 模式打开，一轮对话中 claude 要调用执行命令的工具
- **THEN** 事件流出现这次工具调用的审批请求；回答之前，事件流里不出现这次工具调用的结果

#### Scenario: 跳过审批模式
- **WHEN** 会话以 `bypassPermissions` 模式打开，一轮对话中 claude 调用执行命令的工具
- **THEN** 事件流里不出现审批请求，直接出现工具调用的结果，这一轮正常结束

#### Scenario: 不带权限模式
- **WHEN** 客户端调用 `session.open`，不带 `permissionMode`
- **THEN** 中转端显式以 `auto` 权限模式启动 claude（启动参数里带这个模式）
