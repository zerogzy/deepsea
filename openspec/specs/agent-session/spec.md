# agent-session Specification

## Purpose

规定中转端怎样驱动 claude：每个会话对应一个常驻的 claude 进程，多轮对话复用它；客户端可以开会话、发消息、中断、关会话，claude 进程出问题时会话有明确的结束状态。

## Requirements

### Requirement: 开会话

中转端 SHALL 提供 `session.open` RPC，参数可带：
- 工作目录 `cwd`、模型 `model`、权限模式 `permissionMode`、effort `effort`；
- 要接上的 Claude 对话 ID `resume`；
- 附加系统提示 `appendSystemPrompt`、要禁用的 Skill `disabledSkills` 和 MCP 服务器 `disabledMcpServers`、分叉点 `forkAt`（见本规格后面的需求）。

成功时返回 `{"sid":<会话 ID>,"claudeSessionId":<Claude 对话 ID>,"attached":<是否接上了已有会话>}`。会话 ID 由中转端生成，全局唯一。不带 `resume` 时，中转端新生成一个 UUID 作为 Claude 对话 ID，并启动一个以它为对话 ID 的常驻 claude 进程。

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
- **THEN** RPC 返回成功，事件流追加 `{"type":"deepsea_session_state","state":"ended","reason":"closed"}`，会话状态为 `ended`，期间不启动 claude 进程

### Requirement: claude 进程意外退出时会话结束

claude 进程意外退出时，中转端 SHALL 把该会话标为已结束，在事件流里追加一条结束事件并写明原因。中转端本身和其他会话 MUST 不受影响。

#### Scenario: claude 进程崩溃
- **WHEN** 一个会话的 claude 进程在回复过程中意外退出
- **THEN** 该会话的事件流出现 `{"type":"deepsea_session_state","state":"ended","reason":"<原因>"}`；再向它发消息返回 `SESSION_ENDED`；同一中转端上的其他会话照常工作

### Requirement: 已结束的会话最多保留 16 个

中转端 SHALL 最多保留 16 个已结束的会话（连同它们的事件缓冲）。再有会话结束、已结束的超过 16 个时，中转端 MUST 释放结束得最早的那个：释放后它不再出现在 `session.list` 里，对它的任何方法都返回 `NO_SUCH_SESSION`，它的订阅随之取消。进行中的会话 MUST 不受影响。

#### Scenario: 第 17 个会话结束
- **WHEN** 中转端上已有 16 个已结束的会话和 2 个空闲会话，客户端关闭其中一个空闲会话
- **THEN** 最早结束的那个会话不再出现在 `session.list` 里，对它调用 `session.subscribe`、`session.send`、`session.interrupt`、`session.close` 都返回 `NO_SUCH_SESSION`；其余 16 个已结束的会话（含刚关闭的这个）仍在列表里、能订阅补发；另一个空闲会话仍为 `idle`

### Requirement: 列出会话

中转端 SHALL 提供 `session.list` RPC，返回当前所有会话（已释放的会话不在其中）。每个会话带以下字段：
- `sid`、状态（`idle`、`running`、`dormant`、`ended`）、最新事件序号、Claude 对话 ID `claudeSessionId`、待回答的请求数 `pending`；
- 工作目录 `cwd`（绝对路径）；
- 会话当前的模型 `model` 和 effort `effort`，没有设置或已恢复默认时为 `null`；
- 权限模式 `permissionMode`；
- 在跑的后台任务数 `backgroundTasks`（`ambient` 的不算）。

#### Scenario: 列出会话
- **WHEN** 中转端上有一个空闲会话、一个正在回复的会话和一个已休眠的会话，客户端调用 `session.list`
- **THEN** 返回三个会话，状态分别为 `idle`、`running` 和 `dormant`，各带最新事件序号、`claudeSessionId` 和 `pending`

#### Scenario: 有待回答的请求
- **WHEN** 一个会话里 claude 正在等待一次工具调用的批准，客户端调用 `session.list`
- **THEN** 这个会话的状态为 `running`，`pending` 为 1

#### Scenario: 列出会话的设置
- **WHEN** 客户端用工作目录 D、模型 `haiku`、effort `low` 开了会话 A，再把 A 的权限模式切换为 `acceptEdits`；又不带参数开了会话 B；然后调用 `session.list`
- **THEN** A 的 `cwd` 是 D 的绝对路径，`model` 为 `haiku`，`effort` 为 `low`，`permissionMode` 为 `acceptEdits`；B 的 `cwd` 是中转端用户的家目录，`model` 和 `effort` 为 `null`，`permissionMode` 为 `auto`

#### Scenario: 后台任务数
- **WHEN** 一轮对话结束时 claude 还有一个后台任务在跑，客户端调用 `session.list`；之后这个任务被停掉，客户端再调用一次
- **THEN** 第一次这个会话的 `backgroundTasks` 为 1，第二次为 0

### Requirement: 接上一个旧对话

`session.open` 带 `resume` 时，中转端 SHALL 先确认这个工作目录下有该 Claude 对话的会话记录，再启动一个接续这个对话的 claude 进程；不带 `forkAt` 时，返回的 `claudeSessionId` 是 `resume` 的小写形式（`resume` 按小写比较）。带 `forkAt` 的见「分叉对话」。找不到会话记录时 MUST 返回 `NO_SUCH_CONVERSATION`，不启动 claude 进程，错误信息里不出现路径。

#### Scenario: 接上一个已关闭的对话
- **WHEN** 会话 A 关闭以后，客户端用相同的 `cwd`、以 A 的 `claudeSessionId` 作为 `resume` 调用 `session.open`
- **THEN** 返回一个不同于 A 的新 `sid`，`claudeSessionId` 等于 `resume`，`attached` 为 `false`；claude 以接续该对话的方式启动；发一条消息后正常得到回复，初始化消息的 `session_id` 等于 `resume`

#### Scenario: 对话不存在
- **WHEN** 客户端以一个在该工作目录下没有会话记录的 UUID 作为 `resume` 调用 `session.open`
- **THEN** 返回错误码 `NO_SUCH_CONVERSATION`，不启动 claude 进程，错误的 `message` 里不含工作目录的路径

### Requirement: 同一个对话同时只有一个会话

同一个 Claude 对话 SHALL 同时最多对应一个未结束的会话。`session.open` 不带 `forkAt`、带的 `resume` 等于某个未结束（`idle`、`running` 或 `dormant`）会话的 `claudeSessionId` 时，中转端 MUST 返回那个会话的 `sid`，`attached` 为 `true`，不启动新的 claude 进程，忽略这次带的其他参数。带 `forkAt` 时开的是一个新对话，不接到已有的会话上（见「分叉对话」）。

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

### Requirement: 轮次的开始和结束

会话收到 `session.send` 后 SHALL 处于 `running`，直到 claude 发出这一轮的 `result` 才回到 `idle`。一轮进行中再发的消息由 claude 合进当前这一轮，不另算一轮。

`result` 之后 claude 又发出初始化消息（`type` 为 `system`、`subtype` 为 `init`），表示 claude 自己开了新的一轮（例如后台任务完成后）。这时会话 SHALL 回到 `running`，直到下一个 `result`。

`running` 的会话不按空闲时长休眠；`session.interrupt` 会把中断交给 claude。

#### Scenario: 一轮进行中再发一条消息
- **WHEN** 空闲时长配置为 T，会话的一轮进行中客户端又发了一条消息，claude 把两条消息合进同一轮，只发出一个 `result`
- **THEN** 这个 `result` 之后 `session.list` 里会话的状态为 `idle`；之后再没有活动，满 T 后会话休眠，事件流出现 `{"type":"deepsea_session_state","state":"dormant","reason":"idle"}`

#### Scenario: claude 自己开的新一轮
- **WHEN** 一轮结束时 claude 还有一个后台任务在跑；任务完成后 claude 发出初始化消息，自己开了新的一轮
- **THEN** 从这条初始化消息到下一个 `result` 之间，`session.list` 里会话的状态为 `running`；这个 `result` 之后为 `idle`

#### Scenario: 中断 claude 自己开的一轮
- **WHEN** claude 自己开的新一轮进行中，客户端调用 `session.interrupt`
- **THEN** RPC 返回 `{}`；claude 收到中断请求，这一轮以 `result` 结束，之后会话状态为 `idle`

### Requirement: 默认系统提示和思考摘要

中转端每次启动 claude 时 SHALL 做到以下四点。开新对话、接上旧对话、休眠后唤醒和分叉都包括在内。
- 使用 Claude Code 的默认系统提示：初始化请求里不带自定义系统提示 `systemPrompt`；
- 带了附加系统提示时，作为 `appendSystemPrompt` 附在默认系统提示后面；
- 加载 user、project、local 三处的设置，启动参数带 `--setting-sources=user,project,local`；
- 开启自适应思考并要求输出思考摘要，启动参数带 `--thinking=adaptive` 和 `--thinking-display=summarized`。

#### Scenario: 开新对话
- **WHEN** 客户端不带 `appendSystemPrompt` 调用 `session.open`，再发一条消息
- **THEN** claude 的启动参数里有 `--setting-sources=user,project,local`、`--thinking=adaptive` 和 `--thinking-display=summarized`；SDK 发给 claude 的初始化请求里没有 `systemPrompt` 字段，也没有 `appendSystemPrompt` 字段

#### Scenario: 休眠后唤醒
- **WHEN** 会话休眠后，客户端向它发送一条消息
- **THEN** 新的 claude 进程的启动参数和初始化请求同样满足上一个场景的要求

#### Scenario: 收到思考摘要
- **WHEN** claude 在一轮里输出思考摘要
- **THEN** 事件流里 claude 的 `assistant` 消息带 `thinking` 内容块，其中的思考文本非空

### Requirement: 附加系统提示

`session.open` 的 `appendSystemPrompt` SHALL 是不含 NUL 的字符串，按 UTF-8 不超过 32768 字节；空字符串等同于不带。带了时，中转端把它作为附加系统提示交给 claude。这个会话之后每次启动 claude（休眠后唤醒）都 MUST 带同一份。

#### Scenario: 带附加系统提示
- **WHEN** 客户端以 `appendSystemPrompt` 为 `请用中文回答` 调用 `session.open`，再发一条消息
- **THEN** SDK 发给 claude 的初始化请求里 `appendSystemPrompt` 为 `请用中文回答`，没有 `systemPrompt` 字段

#### Scenario: 休眠后接上仍带同一份
- **WHEN** 带 `appendSystemPrompt` 开的会话休眠后，客户端向它发送一条消息
- **THEN** 新的 claude 进程的初始化请求里 `appendSystemPrompt` 和开会话时带的相同

#### Scenario: 附加系统提示不合法
- **WHEN** 客户端调用 `session.open`，`appendSystemPrompt` 按 UTF-8 超过 32768 字节，或者含 NUL 字符，或者不是字符串
- **THEN** 返回错误码 `BAD_REQUEST`，不启动 claude 进程

### Requirement: 按对话禁用 Skill

`session.open` 的 `disabledSkills` SHALL 是字符串数组，最多 256 项。每个名字只能由字母、数字和 `.`、`_`、`:`、`-` 组成，首字符为字母或数字，最长 128 个字符。

中转端把每个名字禁成 `Skill(<名字>)`，放进 claude 启动参数的 `--disallowedTools`。这个会话之后每次启动 claude 都 MUST 带同样的禁用列表。

#### Scenario: 禁用两个 Skill
- **WHEN** 客户端以 `disabledSkills` 为 `["design:ux-copy","pdf"]` 调用 `session.open`，再发一条消息
- **THEN** claude 启动参数的 `--disallowedTools` 里有 `Skill(design:ux-copy)` 和 `Skill(pdf)`

#### Scenario: 休眠后接上仍禁用
- **WHEN** 带 `disabledSkills` 开的会话休眠后，客户端向它发送一条消息
- **THEN** 新的 claude 进程启动参数的 `--disallowedTools` 里仍有这些 `Skill(<名字>)`

#### Scenario: Skill 名不合法
- **WHEN** 客户端调用 `session.open`，`disabledSkills` 里有 `a,b`、`x)`、空字符串或超过 128 个字符的名字，或者超过 256 项，或者不是数组
- **THEN** 返回错误码 `BAD_REQUEST`，不启动 claude 进程

### Requirement: 按对话禁用 MCP 服务器

`session.open` 的 `disabledMcpServers` SHALL 是字符串数组，最多 256 项。每个服务器名非空、不含控制字符、最长 128 个字符。

服务器名要先规范化：把字母、数字、`_`、`-` 以外的字符都换成 `_`，和 claude 给 MCP 工具起名的规则相同。规范化后的名字不能以 `_` 开头或结尾，也不能含 `__`。

中转端把每个服务器禁成 `mcp__<规范化后的名字>`，放进 claude 启动参数的 `--disallowedTools`。这个会话之后每次启动 claude 都 MUST 带同样的禁用列表。中转端 MUST NOT 读取或改写 MCP 配置。

#### Scenario: 禁用两个 MCP 服务器
- **WHEN** 客户端以 `disabledMcpServers` 为 `["plugin:design:slack","my-db"]` 调用 `session.open`，再发一条消息
- **THEN** claude 启动参数的 `--disallowedTools` 里有 `mcp__plugin_design_slack` 和 `mcp__my-db`

#### Scenario: 同时禁用 Skill 和 MCP 服务器
- **WHEN** 客户端以 `disabledSkills` 为 `["pdf"]`、`disabledMcpServers` 为 `["my-db"]` 调用 `session.open`，再发一条消息
- **THEN** claude 启动参数的 `--disallowedTools` 里同时有 `Skill(pdf)` 和 `mcp__my-db`

#### Scenario: 休眠后接上仍禁用
- **WHEN** 带 `disabledMcpServers` 开的会话休眠后，客户端向它发送一条消息
- **THEN** 新的 claude 进程启动参数的 `--disallowedTools` 里仍有这些 `mcp__<名字>`

#### Scenario: 服务器名不合法
- **WHEN** 客户端调用 `session.open`，`disabledMcpServers` 里有 `::`、`a__b`、` x`、含换行的名字、空字符串或超过 128 个字符的名字，或者超过 256 项，或者不是数组
- **THEN** 返回错误码 `BAD_REQUEST`，不启动 claude 进程

### Requirement: 分叉对话

`session.open` 同时带 `resume` 和 `forkAt` 时，中转端 SHALL 开一个新对话：内容是 `resume` 这个对话到 `forkAt` 那条消息为止的部分，`forkAt` 是这条消息的 `uuid`。

启动前，中转端先确认工作目录下有 `resume` 的会话记录，并且记录里有 `forkAt` 这条消息。然后生成一个新 UUID 作为新对话的 ID，以分叉方式启动 claude：启动参数带 `--resume=<resume>`、`--resume-session-at=<forkAt>`、`--fork-session`、`--session-id=<新 ID>`。

返回的 `claudeSessionId` 是这个新 ID，`attached` 为 `false`。原对话的会话记录和它未结束的会话 MUST 不受影响。新对话发出第一条消息之前，每次启动 claude 都按分叉方式启动；之后按接上新 ID 的方式启动。

#### Scenario: 分叉一个对话
- **WHEN** 对话 A 有两轮，客户端用 A 的工作目录、以 A 的 `claudeSessionId` 作为 `resume`、第一轮 `assistant` 消息的 `uuid` 作为 `forkAt` 调用 `session.open`，再发一条消息
- **THEN** 返回新的 `sid`，`claudeSessionId` 是不同于 A 的 UUID，`attached` 为 `false`；claude 的启动参数带 `--resume=<A 的对话 ID>`、`--resume-session-at=<forkAt>`、`--fork-session` 和 `--session-id=<返回的 claudeSessionId>`；初始化消息的 `session_id` 等于返回的 `claudeSessionId`

#### Scenario: 分叉正在回复的对话
- **WHEN** 会话 A 正在回复时，客户端以 A 的 `claudeSessionId` 作为 `resume`、带 `forkAt` 调用 `session.open`
- **THEN** 返回一个不同于 A 的新 `sid`，`attached` 为 `false`；A 的这一轮照常结束，A 的 `claudeSessionId` 不变

#### Scenario: 分叉后接上
- **WHEN** 分叉出的会话发过一条消息之后休眠，客户端再向它发送一条消息
- **THEN** 新的 claude 进程以接上新对话的方式启动：启动参数带 `--resume=<新对话的 ID>`，不带 `--fork-session` 和 `--resume-session-at`

#### Scenario: 分叉后还没发消息就休眠
- **WHEN** 分叉出的会话还没发过消息就休眠，claude 也没有为新对话写下会话记录；之后客户端向它发送一条消息
- **THEN** 新的 claude 进程仍以分叉方式启动，启动参数和第一次相同

#### Scenario: 分叉点不在对话里
- **WHEN** 客户端以存在的对话作为 `resume`、以这个对话记录里没有的 UUID 作为 `forkAt` 调用 `session.open`
- **THEN** 返回错误码 `NO_SUCH_CONVERSATION`，不启动 claude 进程，错误的 `message` 里不含工作目录的路径

#### Scenario: 分叉参数不合法
- **WHEN** 客户端调用 `session.open`，带 `forkAt` 但不带 `resume`，或者 `forkAt` 不是 UUID
- **THEN** 返回错误码 `BAD_REQUEST`，不启动 claude 进程

### Requirement: 停止时一并停掉后台任务

`session.interrupt` 的参数 SHALL 可带 `stopTasks`，取布尔值，不带时为 `false`。为 `false` 时行为不变。

为 `true` 时，中转端按顺序做两件事：
1. 先中断进行中的轮次，没有进行中的轮次就跳过；
2. 再对会话当前每个在跑的后台任务（`ambient` 的不算）发出停止指令，每条指令都等 claude 回应后再发下一条，全部发完后返回 `{}`。

中断或某个任务的停止指令被 claude 拒绝或超时，中转端 MUST 照样做完其余的步骤，最后返回 `CONTROL_FAILED`：`data.reason` 取第一个失败的原因，`data.step` 是它发生在哪一步（`interrupt` 或 `stop_task`）。会话已休眠时没有后台任务，返回 `{}`，不启动 claude 进程。

#### Scenario: 回复进行中停止
- **WHEN** claude 正在回复，另有两个后台任务在跑，客户端以 `stopTasks` 为 `true` 调用 `session.interrupt`
- **THEN** RPC 返回 `{}`；claude 先收到中断请求，再依次收到两个任务的停止指令；事件流出现这一轮的 `result` 和两个任务 `status` 为 `stopped` 的结束通知；之后 `session.list` 里这个会话的 `backgroundTasks` 为 0

#### Scenario: 空闲时停掉后台任务
- **WHEN** 一轮已经结束、claude 还有一个后台任务在跑，客户端以 `stopTasks` 为 `true` 调用 `session.interrupt`
- **THEN** RPC 返回 `{}`；claude 没有收到中断请求，只收到这个任务的停止指令；事件流出现这个任务 `status` 为 `stopped` 的结束通知

#### Scenario: 停止指令被拒绝
- **WHEN** 会话有两个在跑的后台任务，claude 拒绝了第一个任务的停止指令，客户端是以 `stopTasks` 为 `true` 调用的 `session.interrupt`
- **THEN** claude 仍收到第二个任务的停止指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `rejected`，`data.step` 为 `stop_task`

#### Scenario: 中断被拒绝
- **WHEN** claude 正在回复，另有一个后台任务在跑，claude 拒绝了中断请求，客户端是以 `stopTasks` 为 `true` 调用的 `session.interrupt`
- **THEN** claude 仍收到这个任务的停止指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `rejected`，`data.step` 为 `interrupt`

#### Scenario: 中断超时
- **WHEN** claude 正在回复，另有一个后台任务在跑，claude 对中断请求一直不回应，客户端是以 `stopTasks` 为 `true` 调用的 `session.interrupt`
- **THEN** 中断等满超时后，claude 仍收到这个任务的停止指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `timeout`，`data.step` 为 `interrupt`

#### Scenario: 不带 stopTasks 时中断失败
- **WHEN** claude 正在回复，另有一个后台任务在跑，claude 拒绝了中断请求，客户端调用 `session.interrupt` 时没带 `stopTasks`
- **THEN** claude 没有收到停止任务的指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `rejected`，`data.step` 为 `interrupt`

#### Scenario: 休眠时停止
- **WHEN** 客户端对一个已休眠的会话以 `stopTasks` 为 `true` 调用 `session.interrupt`
- **THEN** RPC 返回 `{}`，会话仍为 `dormant`，没有启动 claude 进程

#### Scenario: stopTasks 不是布尔值
- **WHEN** 客户端调用 `session.interrupt`，`stopTasks` 为字符串 `yes`
- **THEN** 返回错误码 `BAD_REQUEST`，不向 claude 发出任何请求
