# agent-session Specification

## Purpose

规定中转端怎样驱动 claude：每个会话对应一个常驻的 claude 进程，多轮对话复用它；客户端可以开会话、发消息、中断、关会话，claude 进程出问题时会话有明确的结束状态。

## Requirements

### Requirement: 开会话

中转端 SHALL 提供 `session.open` RPC，参数可带工作目录 `cwd` 和模型 `model`。成功时启动一个常驻的 claude 进程，返回新会话的 ID `sid`。会话 ID 由中转端生成，全局唯一。

#### Scenario: 开一个新会话
- **WHEN** 客户端调用 `session.open`，不带参数
- **THEN** 返回 `{"sid":"<新会话 ID>"}`，该会话处于空闲状态，可以接收消息

#### Scenario: 工作目录不存在
- **WHEN** 客户端调用 `session.open`，`cwd` 指向一个不存在的目录
- **THEN** 返回错误码 `BAD_REQUEST`，不启动 claude 进程

### Requirement: 多轮对话复用同一个 claude 进程

同一个会话的所有轮次 SHALL 由同一个 claude 进程处理。中转端 MUST NOT 为每一轮启动新的 claude 进程。

#### Scenario: 连续两轮对话
- **WHEN** 客户端在同一个会话里先后发送两条消息，两轮都正常结束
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

### Requirement: 关闭会话

中转端 SHALL 提供 `session.close` RPC，结束该会话的 claude 进程。关闭后，事件流追加一条结束事件，再对该会话发消息或中断都返回 `SESSION_ENDED`（会话被释放之后除外，见「已结束的会话最多保留 16 个」）。

#### Scenario: 关闭后再发消息
- **WHEN** 客户端关闭一个会话后，又向它发送消息
- **THEN** 返回错误码 `SESSION_ENDED`；该会话的 claude 进程已经退出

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

中转端 SHALL 提供 `session.list` RPC，返回当前所有会话的 `sid`、状态（`idle`、`running`、`ended`）和最新事件序号（已释放的会话不在其中）。

#### Scenario: 列出会话
- **WHEN** 中转端上有一个空闲会话和一个正在回复的会话，客户端调用 `session.list`
- **THEN** 返回两个会话，状态分别为 `idle` 和 `running`，各带最新事件序号

### Requirement: P0 会话不经过工具审批

P0 的会话 SHALL 以跳过工具审批的权限模式运行：claude 调用工具时不向客户端请求批准。审批和提问流程不在 P0 范围内。

#### Scenario: claude 调用工具
- **WHEN** 一轮对话中 claude 调用了执行命令的工具
- **THEN** 工具直接执行，客户端不会收到审批请求
