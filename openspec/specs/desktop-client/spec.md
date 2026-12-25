# desktop-client Specification

## Purpose

规定 DeepSea 桌面使用端的行为，包括以下几方面：
- 登录和连接；
- 对话的收发、卡片、控制和停止；
- 关掉应用后接回、补发、历史对话和分叉；
- 文件上传下载和能力管理；
- 用量显示和账号信息的隐藏；
- 删掉的功能、安全加固、便携版打包和通知。

## Requirements

### Requirement: 断线重连和补发

和网关的连接断开时，应用 SHALL 做到以下几点：
- 显示"连接断开，正在重连"，并自动重连；
- 重连后补上断开期间的会话事件，同一个事件 MUST NOT 显示两次；
- 网关报告 VM 离线时，显示"VM 离线"；
- 没连上时发消息，提示没连上，消息留在输入框里。

#### Scenario: 回复中断线后恢复
- **WHEN** claude 回复进行中，测试断开应用和网关之间的连接，之后网关恢复
- **THEN** 断开期间显示"连接断开，正在重连"，恢复后提示消失；这一轮的回复文本完整，没有重复的段落

#### Scenario: VM 离线
- **WHEN** 测试让中转端断开和网关的连接
- **THEN** 应用显示"VM 离线"

#### Scenario: 没连上时发消息
- **WHEN** 连接断开时在输入框里输入一条消息并发送
- **THEN** 提示没连上；输入框里仍是这条消息；中转端没有收到 `session.send`

### Requirement: 新建对话

新建对话时 SHALL 可以选择 VM 上的工作目录、模型、effort 和权限模式（自动、默认、全部放行，另可打开计划模式）。发出第一条消息时，以 `session.open` 开会话，带上：
- 选择的这几项设置，打开计划模式时 `permissionMode` 为 `plan`；
- 设置页里的附加说明；
- 这个对话禁用的 Skill 和 MCP 服务器。

#### Scenario: 选好设置后发第一条消息
- **WHEN** 新建对话，选工作目录 D、模型 `haiku`、effort `low`、权限模式"默认"，发出第一条消息
- **THEN** 中转端收到的 `session.open` 参数里 `cwd` 为 D，`model` 为 `haiku`，`effort` 为 `low`，`permissionMode` 为 `default`；随后收到 `session.send`，消息正文是输入的文字

#### Scenario: 打开计划模式
- **WHEN** 新建对话时打开计划模式，权限模式选"自动"，发出第一条消息
- **THEN** 中转端收到的 `session.open` 参数里 `permissionMode` 为 `plan`

### Requirement: 流式显示回复

发出消息后，应用 SHALL 边收边显示 claude 的回复文本、工具调用和工具结果。一轮结束后，显示这一轮的花费。

#### Scenario: 单轮回复
- **WHEN** 发出一条消息，claude 按录制 `single` 回复 `pong`
- **THEN** 回复区出现 `pong`；一轮结束后显示这一轮的花费，金额等于 `result` 里的 `total_cost_usd`，以美元显示；输入框可以再次发送

#### Scenario: 工具调用
- **WHEN** 发出一条消息，claude 按录制 `bash` 调用 Bash 工具
- **THEN** 回复区出现这次 Bash 调用的卡片，带命令原文，之后显示工具结果

### Requirement: 显示思考摘要

claude 输出思考摘要时，应用 SHALL 把它显示成可以折叠的思考块。思考文字 MUST NOT 写进本机的对话记录。

#### Scenario: 思考摘要
- **WHEN** 发出一条消息，claude 按录制 `thinking` 先输出思考摘要再回复
- **THEN** 回复区在回复文本之前出现思考块，展开后内容是录制里的思考文字；一轮结束后，数据目录下的对话记录里找不到这段思考文字

### Requirement: 回复中追加消息

回复进行中，应用 SHALL 允许再发消息，并用 `session.send` 发给同一个会话。claude 把它合进当前这一轮时，界面只显示一次结束，结束后回到可以输入的状态。

#### Scenario: 中途插话
- **WHEN** 按录制 `midturn` 回复进行中，再输入一条消息并发送
- **THEN** 中转端先后收到两次 `session.send`，`sid` 相同；回复区显示两条用户消息和一段回复；一轮结束后不再显示"运行中"，停止按钮消失

### Requirement: 一轮结束

收到 `result` 后，同时满足以下三点，应用 SHALL 认为这一轮结束：
- 没有待回答的请求；
- 没有在跑的后台任务；
- 之后安静满 3 秒，没有新的会话事件。

结束时停止按钮消失、输入框回到普通状态。安静期间 claude 又开了新的一轮，就接着算进行中。

#### Scenario: 回复结束
- **WHEN** claude 按录制 `single` 回复完，`result` 之后再没有事件
- **THEN** `result` 之后不早于 3 秒，停止按钮消失

#### Scenario: 有后台任务时不算结束
- **WHEN** 一轮的 `result` 到达时，claude 还有一个后台任务在跑
- **THEN** 任务结束之前停止按钮一直显示，后台任务列表里有这个任务

### Requirement: claude 自己开的新一轮

一轮结束后，claude 自己开了新的一轮（例如后台任务完成后），或者应用重新连上时会话正在回复。这两种情况下，应用 SHALL 把它当作进行中的一轮显示：
- 显示停止按钮；
- 新的输出接着显示在这个对话里；
- 结束后照常显示结束。

#### Scenario: 后台任务完成后 claude 自己回复
- **WHEN** 按录制 `bg-after`，一轮的 `result` 之后后台任务完成，claude 发出初始化消息开始新的一轮
- **THEN** 这个对话重新显示停止按钮；这一轮的 `result` 之后，停止按钮按「一轮结束」的规则消失

### Requirement: 停止

点停止按钮，应用 SHALL 用带 `stopTasks: true` 的 `session.interrupt` 请中转端做两件事：中断当前这一轮，并停掉这个对话所有在跑的后台任务。之后界面显示已停止，后台任务列表里这些任务标为已结束。停止没有完成时，SHALL 按原因提示：连接断了为"连接断了，停止没有完成"；等不到回应为"VM 没有回应，停止没有完成"；`CONTROL_FAILED` 的 `data.step` 为 `interrupt` 时为"这一轮没能中断"，为 `stop_task` 时为"有后台任务没能停掉"；其他为"停止没有完成"。

#### Scenario: 回复进行中停止
- **WHEN** 按录制 `stop-tasks` 回复进行中，另有后台任务在跑，点停止按钮
- **THEN** 中转端收到 `session.interrupt`，参数里 `stopTasks` 为 `true`；回复区显示已停止；后台任务列表里这些任务标为已结束；停止按钮消失

#### Scenario: 中断没成功
- **WHEN** 点停止后，`session.interrupt` 回 `CONTROL_FAILED`，`data` 为 `{"reason":"rejected","step":"interrupt"}`
- **THEN** 提示"这一轮没能中断"；这一轮照常进行，停止按钮还在

#### Scenario: 有任务没停掉
- **WHEN** 点停止后，`session.interrupt` 回 `CONTROL_FAILED`，`data` 为 `{"reason":"timeout","step":"stop_task"}`
- **THEN** 提示"有后台任务没能停掉"

#### Scenario: 停止时断线
- **WHEN** 点停止后、回应之前，应用和管理端的连接断开
- **THEN** 提示"连接断了，停止没有完成"

#### Scenario: 停止没有回应
- **WHEN** 点停止后，`session.interrupt` 一直没有回应，等满这次请求的期限
- **THEN** 提示"VM 没有回应，停止没有完成"

### Requirement: 审批、提问和计划卡片

收到 `control_request` 时，应用 SHALL 按工具显示卡片，回答经 `session.answer` 发给中转端：
- `AskUserQuestion`：显示问题和选项；选了选项，回答为 `{"behavior":"allow","updatedInput":<原参数加 answers>}`；跳过时回答为 `deny`；
- `ExitPlanMode`：显示计划正文；批准时回答为 `allow`，`updatedPermissions` 为一条 `setMode`，模式是这个对话选的权限模式，`destination` 为 `session`；打回时回答为 `deny`，`message` 里带用户写的意见；
- 其他工具：显示工具名和参数，可以允许、拒绝或"本次对话总是允许"；总是允许时 `updatedPermissions` 为一条 `addRules` 规则，`destination` 为 `session`。

#### Scenario: 允许
- **WHEN** 按录制 `perm-allow` 出现 Bash 的审批卡片，点允许
- **THEN** 中转端收到 `session.answer`，`requestId` 等于请求的 `request_id`，`response.behavior` 为 `allow`；卡片收起；这一轮以回复结束

#### Scenario: 拒绝
- **WHEN** 按录制 `perm-deny` 出现 Bash 的审批卡片，点拒绝
- **THEN** 中转端收到的 `response.behavior` 为 `deny`，`message` 非空

#### Scenario: 本次对话总是允许
- **WHEN** 按录制 `perm-allow` 出现 Bash 的审批卡片，命令里带 `&&`，点"本次对话总是允许"
- **THEN** 中转端收到的 `response.behavior` 为 `allow`，`updatedPermissions` 为 `[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":<这条命令>}],"behavior":"allow","destination":"session"}]`

#### Scenario: 回答提问
- **WHEN** 按录制 `ask-question` 出现提问卡片，选第 2 个选项提交
- **THEN** 中转端收到的 `response.updatedInput.answers` 是 `{<问题原文>:<第 2 个选项的文字>}`，`updatedInput.questions` 和请求里的相同

#### Scenario: 批准计划
- **WHEN** 对话的权限模式选"自动"、打开了计划模式，按录制 `plan-approve` 出现计划卡片，点批准
- **THEN** 中转端收到的 `response.behavior` 为 `allow`，`updatedPermissions` 为 `[{"type":"setMode","mode":"auto","destination":"session"}]`

### Requirement: 卡片在别处结束时收起

收到某个请求的 `deepsea_request_settled` 时，应用 SHALL 收起这张卡片，卡片上的按钮不能再点：
- `outcome` 为 `answered` 而不是本窗口回答的，标为"已在别处回答"；
- `outcome` 为 `cancelled` 的，标为"已作废"。

#### Scenario: 另一个使用端回答了
- **WHEN** 出现审批卡片后，另一个使用端回答了这个请求
- **THEN** 卡片标为"已在别处回答"，允许和拒绝按钮不可点；本应用没有发出 `session.answer`

#### Scenario: 请求作废
- **WHEN** 按录制 `perm-interrupt` 出现审批卡片后点停止按钮
- **THEN** 卡片标为"已作废"，按钮不可点

### Requirement: 切换模型、effort 和权限模式

对话进行中，应用 SHALL 允许切换模型、effort 和权限模式，切换时发出 `session.setModel`、`session.setEffort` 或 `session.setPermissionMode`。中转端返回错误时，提示切换失败，并把界面上的选择恢复成原来的值。

#### Scenario: 切换成功
- **WHEN** 按录制 `controls` 第一轮结束后，在模型选择里选 `sonnet`
- **THEN** 中转端收到 `session.setModel`，`model` 为 `sonnet`；界面上的模型显示 `sonnet`

#### Scenario: 切换失败
- **WHEN** 按录制 `controls-reject` 第一轮结束后选一个 claude 不认的模型
- **THEN** 提示切换失败；模型选择恢复成切换前的值

### Requirement: 后台任务

应用 SHALL 列出这个对话在跑的后台任务，显示任务的说明，并支持两种操作：
- 停掉单个任务，用 `session.stopTask`；
- 查看任务的输出。

#### Scenario: 停掉一个后台任务
- **WHEN** 按录制 `background-stop` 出现一个后台任务，在后台任务列表里点停止
- **THEN** 中转端收到 `session.stopTask`，`taskId` 是这个任务的 ID；任务结束通知到达后，列表里这个任务标为已结束

#### Scenario: 查看任务输出
- **WHEN** 一个后台任务的输出文件里有文本 `deepsea-task-output`，打开这个任务的输出
- **THEN** 输出面板里显示 `deepsea-task-output`

### Requirement: 关掉应用对话不停

关闭窗口或退出应用时，应用 MUST NOT 中断或关闭 VM 里的会话。下次启动时，应用 SHALL 自动接回上次没结束的对话：
- 补上关闭期间的输出；
- 还在进行的一轮接着实时显示；
- 有待回答的请求时显示卡片，并且可以回答。

#### Scenario: 回复中退出应用
- **WHEN** claude 回复进行中退出应用
- **THEN** 中转端没有收到 `session.interrupt` 和 `session.close`；`session.list` 里这个会话仍为 `running`

#### Scenario: 重新启动后接回
- **WHEN** 回复进行中退出应用，这一轮在应用关闭期间结束了，再启动应用
- **THEN** 这个对话显示这一轮完整的回复，包括应用关闭期间输出的部分，没有重复的段落；停止按钮不显示

#### Scenario: 接回时有待回答的请求
- **WHEN** 出现审批卡片后退出应用，再启动
- **THEN** 这个对话显示同一个请求的审批卡片；点允许后中转端收到 `session.answer`，`requestId` 等于这个请求的 `request_id`

### Requirement: 事件超出保留范围时从会话记录重建

补发时缺的事件已经超出中转端的保留范围（订阅返回 `STREAM_GAP`，或者收到 `subscription_lost`），应用 SHALL 先提示"有一段输出没收到"，等这一轮结束后，按 VM 上 claude 的会话记录重建这个对话的显示。

#### Scenario: 缺口超出保留范围
- **WHEN** 中转端的事件缓冲很小，应用断开期间一轮回复的事件超出了保留范围，之后重连
- **THEN** 对话里出现"有一段输出没收到"的提示；这一轮结束后，对话显示的消息和 VM 上这个对话会话记录里的消息一致

### Requirement: 历史对话

应用 SHALL 列出这个工作目录在 VM 上的历史对话，数据来自 claude 的会话记录。选一个继续时，以 `session.open` 带 `resume` 开会话；这个对话在中转端已经有未结束的会话时，接到那个会话上。

#### Scenario: 列出历史对话
- **WHEN** VM 上工作目录 D 有两个对话的会话记录，打开 D 的历史对话列表
- **THEN** 列表里有这两个对话，各显示标题（会话记录里没有标题时显示第一条用户消息的开头）和最后修改时间

#### Scenario: 继续一个历史对话
- **WHEN** 在历史对话列表里选一个对话继续，发出一条消息
- **THEN** 中转端收到的 `session.open` 参数里 `resume` 是这个对话的 ID，`cwd` 为 D；对话里先显示会话记录里的历史消息，再显示新的回复

### Requirement: 分叉

在一条 claude 回复上选"从这里分叉"，应用 SHALL 新建一个对话，显示到这条回复为止的内容，并以 `session.open` 开会话：`resume` 为原对话的 ID，`forkAt` 为这条回复的 `uuid`。原对话 MUST 不受影响。

#### Scenario: 从一条回复分叉
- **WHEN** 按录制 `fork`，原对话有两轮，在第一轮的回复上选"从这里分叉"，然后在新对话里发一条消息
- **THEN** 新对话显示第一轮的用户消息和回复，不显示第二轮；中转端收到的 `session.open` 参数里 `resume` 是原对话的 ID，`forkAt` 是第一轮回复的 `uuid`；原对话仍显示两轮

### Requirement: 删除对话

删除对话时，应用 SHALL 删掉这个对话在本机的记录；这个对话在中转端有未结束的会话时，用 `session.close` 关掉它。VM 上的会话记录 MUST NOT 删除。

#### Scenario: 删除一个对话
- **WHEN** 删除一个空闲的对话
- **THEN** 对话列表里没有它；数据目录里没有它的对话记录文件；中转端收到这个会话的 `session.close`；VM 上它的会话记录文件仍在

### Requirement: 自动起标题

一个对话的第一轮结束后，应用 SHALL 用 exec 在 VM 上运行一次不保存会话的 claude（`claude -p --no-session-persistence`），给对话起标题。提示词 MUST 从 stdin 传入，不放在命令行上。

#### Scenario: 第一轮结束后起标题
- **WHEN** 一个新对话的第一轮结束
- **THEN** VM 上的 claude 命令行被调用一次，参数里有 `-p` 和 `--no-session-persistence`，参数里没有用户消息的原文，stdin 里有；对话列表里这个对话的标题变成 claude 返回的标题

### Requirement: 旁问

输入 `/btw <问题>`，应用 SHALL 用 `exec.stream` 在 VM 上运行一次 claude，参数满足以下几点：
- 从当前对话分叉（`--resume <对话 ID> --fork-session`）；
- 不保存会话（`--no-session-persistence`）；
- 不能用任何工具；
- 问题从 stdin 传入。

回答显示在旁问面板里。旁问 MUST NOT 往当前对话发消息。

#### Scenario: 旁问
- **WHEN** 对话进行过一轮后，输入 `/btw deepsea-side-question` 并发送
- **THEN** VM 上的 claude 命令行参数里有 `--fork-session`、`--no-session-persistence` 和这个对话的 ID，没有 `deepsea-side-question`；stdin 里有 `deepsea-side-question`；旁问面板显示 claude 的回答；中转端没有收到 `session.send`

### Requirement: 本轮改过的文件

一轮结束后，应用 SHALL 列出这一轮期间在对话工作目录里新建或修改过的文件。

#### Scenario: 一轮里新建了文件
- **WHEN** 一轮进行中，工作目录里新建了文件 `deepsea-new.txt`，这一轮随后结束
- **THEN** 这一轮的"改过的文件"列表里有 `deepsea-new.txt`

### Requirement: 上传文件

经文件选择框、拖放或粘贴选中的本地文件和文件夹，应用 SHALL 用 `fs.upload` 上传到 VM 上对话工作目录下的 `uploads/<日期>/`，并把上传后的路径附在要发的消息里。同名文件已经存在时，自动换一个不重复的名字。粘贴的截图这类没有本地路径的内容，先存成临时文件再上传。

#### Scenario: 选择文件上传
- **WHEN** 用文件选择框选中本地文件 `deepsea-up.txt`，内容是 `deepsea-upload-content`，然后发送消息
- **THEN** VM 上 `<工作目录>/uploads/<当天日期>/deepsea-up.txt` 的内容是 `deepsea-upload-content`；中转端收到的消息里有这个路径

#### Scenario: 同名文件已存在
- **WHEN** VM 上当天的上传目录里已经有 `deepsea-up.txt`，再上传一个同名文件
- **THEN** 已有的文件内容不变；新文件以另一个不重复的名字保存，消息里附的是新名字的路径

#### Scenario: 拖放文件夹
- **WHEN** 把一个含两个文件和一个子目录的本地文件夹拖进窗口，然后发送消息
- **THEN** VM 上的上传目录里有同样结构的文件夹，两个文件的内容和本地相同

### Requirement: 只上传用户选中的文件

主进程 SHALL 只上传本次运行中经以下途径得到的本地路径：
- 文件选择框；
- 拖放和粘贴的文件；
- 主进程为粘贴内容建的临时文件。

选中的是文件夹时，只上传其中的文件。渲染进程请求上传其他路径时，主进程 MUST 拒绝，并且 MUST NOT 读这个文件。

#### Scenario: 请求上传没选过的文件
- **WHEN** 本地临时目录里有文件 `deepsea-secret.txt`，从没被选中过；渲染进程直接用它的路径调用上传接口
- **THEN** 上传接口返回错误；中转端没有收到 `fs.upload`；VM 上没有这个文件

#### Scenario: 选过的文件可以上传
- **WHEN** 用文件选择框选中 `deepsea-up.txt` 后，渲染进程用它的路径调用上传接口
- **THEN** 上传成功

### Requirement: 下载文件

应用 SHALL 用 `fs.download` 把 VM 上的文件下载到用户在保存框里选的本地位置。VM 上的文件名在本机不能用时，提示要改名，不写本地文件。

#### Scenario: 下载一个文件
- **WHEN** VM 上有文件 `deepsea-down.txt`，内容是 `deepsea-download-content`，在文件面板里下载它，保存到本地目录 L
- **THEN** L 下的 `deepsea-down.txt` 内容是 `deepsea-download-content`

#### Scenario: 文件名在本机不能用
- **WHEN** VM 上有文件 `con.txt` 或 `a:b.txt`，在文件面板里下载它
- **THEN** 提示要改名，本地没有写出文件

### Requirement: Skill、MCP 和插件管理

设置里 SHALL 能列出、添加、删除 VM 上的 Skill、MCP 服务器和 Claude 插件：
- Skill：从本地选的文件夹上传到 VM 上 claude 的 Skill 目录；
- MCP 服务器：用 `claude mcp` 命令添加和删除；
- 插件：用 `claude plugin` 命令列出、安装和删除。

#### Scenario: 添加一个 Skill
- **WHEN** 用文件选择框选中本地文件夹 `deepsea-skill`（含 `SKILL.md`），在设置里添加 Skill
- **THEN** VM 上 `~/.claude/skills/deepsea-skill/SKILL.md` 和本地内容相同；Skill 列表里出现 `deepsea-skill`

#### Scenario: 删除一个 MCP 服务器
- **WHEN** VM 上配了 MCP 服务器 `deepsea-mcp`，在设置里删除它
- **THEN** VM 上的 claude 命令行以 `mcp remove` 和 `deepsea-mcp` 被调用；MCP 列表里没有它

#### Scenario: 列出插件
- **WHEN** 打开设置里的插件页
- **THEN** 列表和 VM 上 `claude plugin` 命令列出的插件一致

### Requirement: MCP 凭据不经命令行、不回传

添加 MCP 服务器时，应用 SHALL 把完整配置写成 JSON，经 exec 的 stdin 交给 `claude mcp add-json <名字> -`。env 和 headers 的值 MUST NOT 出现在命令行里。

列出 MCP 配置时，env 和 headers 的值 MUST 在 VM 上就去掉，只把名字传回应用。

#### Scenario: 添加带 env 的 MCP 服务器
- **WHEN** 在设置里添加 MCP 服务器 `deepsea-mcp`，命令为 `node server.js`，env 有 `API_KEY=deepsea-mcp-secret`
- **THEN** VM 上的 claude 命令行以 `mcp add-json` 被调用，参数里有 `deepsea-mcp`，没有 `deepsea-mcp-secret`；stdin 里的 JSON 有 `"API_KEY":"deepsea-mcp-secret"`

#### Scenario: 列出带 env 的 MCP 配置
- **WHEN** VM 上 claude 的配置里有 MCP 服务器 `deepsea-mcp`，env 为 `API_KEY=deepsea-mcp-secret`，headers 为 `Authorization: Bearer deepsea-mcp-header`；打开 MCP 列表
- **THEN** 列表里显示 `deepsea-mcp` 和 env 名 `API_KEY`、header 名 `Authorization`；exec 的输出和传给渲染进程的数据里都没有 `deepsea-mcp-secret` 和 `deepsea-mcp-header`

### Requirement: 按对话禁用 Skill 和 MCP 服务器

新建对话时，应用 SHALL 允许勾选这个对话不用的 Skill 和 MCP 服务器。开会话时，把它们作为 `disabledSkills` 和 `disabledMcpServers` 传给中转端。对话开始后不能再改。

#### Scenario: 禁用后开对话
- **WHEN** 新建对话时勾掉 Skill `pdf` 和 MCP 服务器 `deepsea-mcp`，发出第一条消息
- **THEN** 中转端收到的 `session.open` 参数里 `disabledSkills` 为 `["pdf"]`，`disabledMcpServers` 为 `["deepsea-mcp"]`

#### Scenario: 对话开始后不能改
- **WHEN** 对话发出第一条消息之后，打开这个对话的 Skill 和 MCP 选择
- **THEN** 勾选框不可改

### Requirement: 附加说明

设置里的"给 Claude 的额外说明"SHALL 只对之后新建的对话生效：
- 新建对话时，作为 `appendSystemPrompt` 传给中转端；
- 本机记下每个对话开始时用的那一份，之后再用 `resume` 接上这个对话时原样带上；
- 设置页写明"只对新对话生效"。

#### Scenario: 新对话带上额外说明
- **WHEN** 设置里额外说明为 `请用中文回答`，新建对话并发出第一条消息
- **THEN** 中转端收到的 `session.open` 参数里 `appendSystemPrompt` 为 `请用中文回答`

#### Scenario: 改了说明不影响已有对话
- **WHEN** 对话 A 以额外说明 `说明一` 开始，之后设置改成 `说明二`；A 的会话在中转端已关闭，再在 A 里发一条消息
- **THEN** 中转端收到的 `session.open` 参数里 `resume` 是 A 的对话 ID，`appendSystemPrompt` 为 `说明一`

#### Scenario: 设置页的提示
- **WHEN** 打开设置页
- **THEN** 额外说明的输入框旁边有"只对新对话生效"的文字

### Requirement: 花费和 token 统计

应用 SHALL 显示以下用量：
- 每轮和每个对话的美元花费：按 API 价格估算，取 claude 结果里的花费；
- 统计页：按对话、按模型、按天分别列出输入、输出、缓存写、缓存读四类 token 和它们的总数，以及花费。

#### Scenario: 一轮之后的统计
- **WHEN** 一轮结束，`result` 里模型 M 的输入、输出、缓存写、缓存读 token 分别为 a、b、c、d，花费为 x 美元；之后打开统计页
- **THEN** 今天这一行里，模型 M 的四类 token 为 a、b、c、d，总数为 a+b+c+d，花费为 x 美元；这个对话那一行的数字相同

#### Scenario: 输入 /usage 或 /cost
- **WHEN** 在输入框里输入 `/usage` 或 `/cost` 并发送
- **THEN** 打开统计页；中转端没有收到 `session.send`

### Requirement: 上下文用量和明细

应用 SHALL 显示当前对话的上下文用量（已用 token 和上下文窗口大小）。输入 `/context` 时，用 exec 在 VM 上运行 `claude -p --no-session-persistence --resume <对话 ID>`，从 stdin 传入 `/context`，再把输出显示成上下文明细。

#### Scenario: 上下文明细
- **WHEN** 对话进行过一轮后，输入 `/context` 并发送
- **THEN** VM 上的 claude 命令行参数里有 `--no-session-persistence` 和 `--resume <对话 ID>`，stdin 是 `/context`；上下文明细面板按类别显示 claude 输出里的各项；中转端没有收到 `session.send`

### Requirement: 不显示 Claude 账号信息和额度

界面 SHALL NOT 显示以下内容：
- Claude 账号的邮箱、组织和套餐；
- 5 小时额度和每周额度的用量和重置时间。

模型列表从 VM 上的 claude 取得，账号信息 MUST 在 VM 上就去掉。`/status` 只显示 claude 的版本和连接状态。claude 报告额度用完时，SHALL 只显示"Claude 的使用额度已用完，请稍后再试或联系管理员"，不带重置时间。

#### Scenario: 收到额度事件
- **WHEN** 一轮里出现 `rate_limit_event`，里面带额度用量和重置时间
- **THEN** 界面上没有额度条，也没有显示重置时间

#### Scenario: 额度用完
- **WHEN** claude 报告额度用完（`rate_limit_event` 的状态为 `rejected`，带重置时间）
- **THEN** 对话里显示"Claude 的使用额度已用完，请稍后再试或联系管理员"，不显示重置时间

#### Scenario: 模型列表
- **WHEN** 打开模型选择，VM 上的 claude 返回的初始化响应里带账号邮箱 `deepsea-account@example.invalid`
- **THEN** 模型选择里列出 claude 返回的模型；exec 的输出和传给渲染进程的数据里都没有 `deepsea-account@example.invalid`

#### Scenario: /status
- **WHEN** 输入 `/status` 并发送
- **THEN** 显示 claude 的版本和连接状态，不显示账号、套餐和额度

### Requirement: 删掉的功能

界面 SHALL NOT 出现以下功能的入口，主进程 SHALL NOT 为它们注册 IPC 通道，`window.api` 上也 SHALL NOT 有对应的函数：
- 连接：SSH 服务器列表、配置向导、VPN、代理、本机模式；
- Claude 本身：在 VM 里登录 Claude、更新 claude、读 OAuth token 的模型版本列表、额度探测；
- 界面：tmux 和终端视图、手机遥控、快速输入窗口、Webhook、预览插件和插件商店、软件更新、汇率、防休眠、新手引导、开机自启。

#### Scenario: 设置页和菜单
- **WHEN** 登录后打开设置页、主菜单和斜杠命令列表
- **THEN** 都没有上面这些功能的入口；斜杠命令列表里没有 `/login`、`/logout` 和 `/upgrade`；`/usage` 打开的是统计页（见「花费和 token 统计」），没有额度面板

#### Scenario: 渲染进程拿不到这些接口
- **WHEN** 在渲染进程里检查 `window.api`
- **THEN** 没有服务器列表、VPN、代理、更新、快速输入、Webhook、插件商店、额度、开机自启相关的函数

### Requirement: 渲染进程隔离

主窗口 SHALL 满足以下几点：
- 开启 sandbox 和 contextIsolation，关闭 nodeIntegration；
- 页面的 CSP 不允许加载远程脚本，不允许连接远程地址（`connect-src` 只有 `'self'`），不允许加载远程图片（`img-src` 不含 `http:`、`https:`）；
- 渲染进程只能经 `window.api` 和主进程通信；
- 不允许打开新窗口。

回复里的远程图片 SHALL 显示成链接，不加载。

#### Scenario: 渲染进程里没有 Node
- **WHEN** 在主窗口的渲染进程里检查 `typeof require` 和 `typeof process`
- **THEN** 两者都是 `undefined`

#### Scenario: 窗口设置
- **WHEN** 在主进程里读主窗口的 `webPreferences`
- **THEN** `sandbox` 和 `contextIsolation` 为 `true`，`nodeIntegration` 为 `false`

#### Scenario: 打开新窗口
- **WHEN** 渲染进程调用 `window.open('https://example.invalid/')`
- **THEN** 没有新建窗口

#### Scenario: 主窗口的 CSP
- **WHEN** 读主窗口页面的 CSP
- **THEN** `connect-src` 只有 `'self'`；`img-src` 里没有 `http:` 和 `https:`

#### Scenario: 回复里的远程图片
- **WHEN** 回复里有 Markdown 图片 `![图](https://example.invalid/a.png)` 和 HTML `<img src="https://example.invalid/b.png">`
- **THEN** 回复区有一个指向 `https://example.invalid/a.png` 的链接；主进程记下的网络请求里没有发往 `example.invalid` 的

### Requirement: 外部链接和授权链接

点击回复里的链接时，应用 SHALL 只把 `http`、`https` 链接交给系统浏览器打开，其他协议一律不打开。

工具结果里的授权链接卡片 SHALL NOT 为 `claude.ai`、`claude.com`、`anthropic.com` 的链接显示。子账号不在使用端登录 Claude。

#### Scenario: 点击 https 链接
- **WHEN** 回复里有链接 `https://example.invalid/page`，点击它
- **THEN** 系统浏览器打开接口被调用一次，参数是这个链接；应用窗口没有跳转

#### Scenario: 点击其他协议的链接
- **WHEN** 回复里有 `file:///C:/Windows/win.ini` 或 `javascript:alert(1)` 链接，点击它
- **THEN** 系统浏览器打开接口没有被调用，应用窗口没有跳转

#### Scenario: Claude 的登录链接
- **WHEN** 工具结果里出现 `https://claude.ai/oauth/authorize?client_id=x&response_type=code`，旁边写着"请在浏览器打开"
- **THEN** 不显示授权链接卡片

### Requirement: 凭据不进日志和数据文件

应用写的日志和数据目录里的文件 MUST NOT 出现以下内容：
- 密码、记住登录的凭据和连接票据的原文；
- MCP 服务器 env 和 headers 的值。

#### Scenario: 登录并添加 MCP 后
- **WHEN** 用密码 `deepsea-test-pass-plain` 登录，添加 env 为 `API_KEY=deepsea-mcp-secret` 的 MCP 服务器，改一次密码，然后退出应用
- **THEN** 数据目录下的所有文件和应用的日志里，都找不到 `deepsea-test-pass-plain`、新密码、`deepsea-mcp-secret`，以及任何 `deepsea_rt_`、`deepsea_tk_` 开头的字符串

### Requirement: 便携版

打包 SHALL 产出 Windows x64 的 zip，满足以下几点：
- 解压后直接运行 `DeepSea.exe`，不需要安装；
- exe 带 DeepSea 图标，产品名为 DeepSea。

打包后的主进程代码 MUST NOT 调用以下接口：写注册表、设开机自启、注册协议、文件关联、创建快捷方式、设跳转列表。

#### Scenario: 打包产物
- **WHEN** 运行打包命令
- **THEN** 输出目录里有一个 zip，里面有 `DeepSea.exe`；exe 的图标资源和 `client/build/icon.ico` 里的图标相同；产品名为 DeepSea

#### Scenario: 不调写注册表的接口
- **WHEN** 检查打包后的主进程代码
- **THEN** 里面没有 `setLoginItemSettings`、`setAsDefaultProtocolClient`、`writeShortcutLink`、`setJumpList`、`setUserTasks`、`HKEY_`、`HKCU`、`HKLM`、`reg.exe`、`regedit`、`winreg`

### Requirement: 数据目录

应用 SHALL 把数据存在 `%APPDATA%\DeepSea`。开发和测试时，可以用环境变量 `DEEPSEA_USERDATA` 改到别的目录。除数据目录和系统临时目录外，应用 MUST NOT 往别处写文件，用户在保存框里选的位置除外。

#### Scenario: 默认的数据目录
- **WHEN** 没有设 `DEEPSEA_USERDATA`，应用计算数据目录
- **THEN** 结果是 `<系统的 AppData\Roaming 目录>\DeepSea`

#### Scenario: 改到别的目录
- **WHEN** 设 `DEEPSEA_USERDATA` 为临时目录 T，启动应用并登录
- **THEN** 登录信息和对话记录都写在 T 下

### Requirement: 通知

窗口不在前台时，一轮结束或者出现待回答的请求，应用 SHALL 发系统通知。系统通知发不出来时，SHALL 改为让任务栏图标闪烁，并在应用内显示提示。

#### Scenario: 窗口不在前台时一轮结束
- **WHEN** 窗口不在前台，一轮回复结束
- **THEN** 发出一条系统通知，标题是这个对话的标题

#### Scenario: 系统通知发不出来
- **WHEN** 窗口不在前台，出现一个审批请求，系统通知报告发送失败
- **THEN** 任务栏图标开始闪烁；窗口回到前台后，应用内显示"有一个请求在等你回答"的提示

### Requirement: 每次连接换新的票据

应用每次连接或重连管理端之前，SHALL 先用记住登录的凭据换一张新票据，用它握手。换票据时网络不通，按断线处理，照常重试。

#### Scenario: 断线后重连
- **WHEN** 已连上后，测试断开应用和管理端之间的连接，之后恢复
- **THEN** 恢复后应用又调用了一次 `POST /client/api/ticket`，用新票据握手成功；断开期间的事件补上，没有重复

### Requirement: 没有分配 VM

换票据的结果里 `vm` 为 `null` 时，应用 SHALL 不连接，显示"管理员还没有给你分配 VM"和"重试"按钮，并每 60 秒自动重试一次。分到 VM 后，下一次重试就连上。

#### Scenario: 还没有 VM
- **WHEN** 没有分到 VM 的子账号登录
- **THEN** 显示"管理员还没有给你分配 VM"和"重试"按钮，不显示输入框

#### Scenario: 分到 VM 后重试
- **WHEN** 显示这句提示时，管理员给这个子账号分配了 VM，用户点重试
- **THEN** 应用连上，进入主界面，连接状态显示"已连接"

### Requirement: 改密码

应用 SHALL 提供改密码：填原密码、新密码和确认新密码。两次新密码不一致时只在本地提示，不发请求。成功后保存管理端返回的新凭据，提示"密码已修改"，照常连着用。

#### Scenario: 改密码成功
- **WHEN** 已登录的用户填对原密码、两次一样的新密码，点确定
- **THEN** 提示"密码已修改"；应用重新连上，连接状态显示"已连接"；保存的凭据是管理端返回的新凭据

#### Scenario: 原密码不对
- **WHEN** 改密码时原密码不对
- **THEN** 提示"原密码不对"，仍保持登录

#### Scenario: 两次新密码不一致
- **WHEN** 改密码时两次新密码不一样
- **THEN** 提示"两次输入的新密码不一样"；管理端没有收到改密码的请求

### Requirement: 被管理端断开

连接以以下关闭码断开时，应用 SHALL 停止自动重连，按原因处理：
- 4001：删掉保存的凭据，回到登录页，提示"账号已停用"；
- 4002：重新换一次票据；`vm` 为 `null` 时显示"VM 已被收回"和没有分配 VM 时的页面；
- 4003：重新换一次票据，换到就连上；换不到时删掉保存的凭据，回到登录页，提示"登录已失效，请重新登录"。

#### Scenario: 账号被停用
- **WHEN** 已连上时，连接以 4001 关闭
- **THEN** 回到登录页，提示"账号已停用"；保存的凭据被删掉；之后没有再发起连接

#### Scenario: VM 被收回
- **WHEN** 已连上时连接以 4002 关闭，之后换票据的结果 `vm` 为 `null`
- **THEN** 显示"VM 已被收回"和"管理员还没有给你分配 VM"

#### Scenario: 别处改了密码
- **WHEN** 已连上时连接以 4003 关闭，之后换票据返回 401
- **THEN** 回到登录页，提示"登录已失效，请重新登录"；保存的凭据被删掉

#### Scenario: 自己改了密码
- **WHEN** 这台应用刚改了密码、保存了新凭据，连接以 4003 关闭
- **THEN** 应用用新凭据换到票据，重新连上，不回登录页

### Requirement: 标题栏显示 VM 名

连上后，窗口标题 SHALL 显示"DeepSea - <VM 显示名>"。

#### Scenario: 标题
- **WHEN** 分到 `vm-a` 的子账号登录并连上
- **THEN** 主窗口的标题为 `DeepSea - vm-a`

### Requirement: 必须用子账号登录

应用启动时没有保存的登录信息，SHALL 显示登录页。安装包没有自带连接信息时，要求填写：
- 网关地址，必须以 `wss://` 开头；
- 用户名和密码；
- 可选的 CA 证书文件。

安装包自带连接信息时，登录页只要求用户名和密码（见「安装包自带连接信息」）。

登录页 SHALL 写明"会话内容会被记录"。登录成功之前，应用 MUST NOT 显示对话界面，也 MUST NOT 向网关以外的地址发起连接。

#### Scenario: 首次启动
- **WHEN** 数据目录是空的，启动应用
- **THEN** 显示登录页，页面上有"会话内容会被记录"；不显示对话列表和输入框

#### Scenario: 登录成功
- **WHEN** 在登录页填入测试管理端的地址、分到 VM 的子账号的用户名和密码、测试 CA 证书，点登录
- **THEN** 进入主界面，连接状态显示"已连接"

#### Scenario: 密码不对
- **WHEN** 在登录页填入错误的密码，点登录
- **THEN** 停在登录页，提示"用户名或密码不对"，数据目录里没有保存登录信息

#### Scenario: 被锁定
- **WHEN** 管理端对登录回 423，`retryAfterSec` 为 600
- **THEN** 停在登录页，提示"尝试次数过多，请 10 分钟后再试"

#### Scenario: 账号已停用
- **WHEN** 管理端对登录回 403，`error` 为 `disabled`
- **THEN** 停在登录页，提示"账号已停用"

#### Scenario: 地址不对
- **WHEN** 在登录页填入以 `ws://` 或 `https://` 开头的地址，点登录
- **THEN** 提示地址必须以 `wss://` 开头，不发起连接

#### Scenario: 证书校验失败
- **WHEN** 在登录页不填 CA 证书，连接用测试 CA 签发证书的管理端
- **THEN** 停在登录页，提示"证书校验失败"，数据目录里没有保存登录信息

#### Scenario: 登录尝试太频繁
- **WHEN** 管理端对登录回 429，`retryAfterSec` 为 5
- **THEN** 停在登录页，提示"尝试太频繁，请稍后再试"

#### Scenario: 管理端忙
- **WHEN** 管理端对登录回 503
- **THEN** 停在登录页，提示"管理端忙，请稍后再试"，数据目录里没有保存登录信息

### Requirement: 记住登录的凭据加密保存

登录成功后，应用 SHALL 把以下内容保存在数据目录：
- 网关地址、CA 证书和用户名照常保存；
- 记住登录的凭据先用系统的加密存储（Windows 上是 DPAPI）加密再保存，文件里 MUST NOT 出现它的原文；系统加密存储不可用时不保存，下次启动重新要求登录。

密码 MUST NOT 保存。下次启动时有保存的凭据，就自动连接。退出登录 SHALL 请管理端作废这个凭据，删掉保存的凭据，回到登录页，地址、CA 和用户名预先填好。

#### Scenario: 保存的文件里没有凭据和密码原文
- **WHEN** 用密码 `deepsea-test-pass-plain` 登录成功，然后退出应用
- **THEN** 数据目录下任何文件里都找不到 `deepsea-test-pass-plain`，也找不到管理端发给它的 `deepsea_rt_` 凭据原文

#### Scenario: 重启后自动连接
- **WHEN** 登录成功后退出应用，再启动
- **THEN** 不显示登录页，直接进入主界面，连接状态显示"已连接"

#### Scenario: 退出登录
- **WHEN** 登录成功后点退出登录
- **THEN** 管理端收到 `POST /client/api/logout`；回到登录页，地址和用户名已填好、密码为空；再启动应用仍显示登录页

#### Scenario: 保存的凭据被拒绝
- **WHEN** 保存了登录信息后，这个凭据在管理端被作废或过期，再启动应用
- **THEN** 回到登录页，提示"登录已失效，请重新登录"，保存的凭据被删掉

#### Scenario: 系统加密存储不可用
- **WHEN** 系统加密存储不可用时登录成功，然后退出应用，再启动
- **THEN** 数据目录里没有保存凭据，再启动时显示登录页

### Requirement: 安装包自带连接信息

安装包里带有连接文件（网关地址和 CA 证书，见 client-package）时，应用 SHALL 用它的地址和 CA 登录和连接：登录页只有用户名、密码和"会话内容会被记录"，MUST NOT 显示网关地址和 CA 证书两项，应用里也 MUST NOT 有任何修改它们的入口。以前保存在数据目录里的地址和 CA MUST NOT 被用来代替连接文件里的。连接文件在但不合规时，应用 SHALL 显示"安装包里的连接信息损坏，请向管理员重新要一份安装包"，不显示登录表单，也不退回让用户手填。

#### Scenario: 只填用户名和密码
- **WHEN** 用带连接文件的应用首次启动，连接文件里是测试管理端的地址和测试 CA
- **THEN** 登录页上有用户名和密码两个输入框和"会话内容会被记录"，没有网关地址和 CA 证书的输入项；填入分到 VM 的子账号的用户名和密码，点登录，进入主界面，连接状态显示"已连接"

#### Scenario: 退出登录之后
- **WHEN** 用带连接文件的应用登录后退出登录
- **THEN** 回到登录页，用户名预先填好，页面上仍然没有网关地址和 CA 证书的输入项

#### Scenario: 换了新的安装包
- **WHEN** 数据目录里保存着用旧地址登录的信息，换成连接文件里是新地址的应用启动（同一个管理端，记住登录的凭据仍有效）
- **THEN** 应用连的是新地址，自动连接成功，不显示登录页

#### Scenario: 连接文件损坏
- **WHEN** 应用里的连接文件不是合法的 JSON，或者 `url` 以 `ws://` 开头，或者缺 `caPem`
- **THEN** 显示"安装包里的连接信息损坏，请向管理员重新要一份安装包"；页面上没有用户名和密码的输入框；没有向任何地址发起连接

#### Scenario: 没有连接文件
- **WHEN** 应用里没有连接文件，首次启动
- **THEN** 登录页上有网关地址、用户名、密码和 CA 证书四项

### Requirement: 手选的 CA 文件只保存证书

在登录页上选 CA 证书文件时，应用 SHALL 只取文件里的 `CERTIFICATE` 块保存和使用。文件里的其他内容（包括私钥）MUST NOT 写进数据目录，也 MUST NOT 出现在日志和错误信息里。

#### Scenario: 文件里同时有证书和私钥
- **WHEN** 选的 PEM 文件里有测试 CA 的证书和它的私钥，用它登录成功
- **THEN** 连接状态显示"已连接"；数据目录的所有文件里都找不到这把私钥正文的任何一行

#### Scenario: 文件里只有私钥
- **WHEN** 选的文件里只有私钥，没有 `CERTIFICATE` 块
- **THEN** 提示"这不是 PEM 格式的证书"，CA 证书一项仍是未选择；数据目录里没有这个文件的内容

### Requirement: 重连时证书校验失败要说明原因

已登录的应用在连接或重连时，换票据因为管理端的证书校验失败而没成功的，SHALL 在连接状态的提示后面加上"（证书校验失败）"，重连时就是"连接断开，正在重连（证书校验失败）"。应用 SHALL 继续自动重试，MUST NOT 因此回到登录页或删除保存的登录信息。连上了，或者之后连不上不再是因为证书，这段说明 SHALL 消失。

#### Scenario: 重连时证书校验失败
- **WHEN** 应用已登录并连着，连接断开，之后每次换票据都是证书校验失败
- **THEN** 界面显示"连接断开，正在重连（证书校验失败）"；不显示登录页；数据目录里保存的登录信息还在

#### Scenario: 启动时证书校验失败
- **WHEN** 数据目录里有保存的登录信息，启动应用，换票据时证书校验失败
- **THEN** 界面上的连接状态里有"证书校验失败"；不显示登录页；数据目录里保存的登录信息还在

#### Scenario: 证书恢复后自动连上
- **WHEN** 在「重连时证书校验失败」的状态下，换票据恢复成功
- **THEN** 应用自动连上，连接状态显示"已连接"，界面上没有"证书校验失败"

#### Scenario: 普通的断线照旧
- **WHEN** 应用已登录并连着，连接断开，换票据的请求连不上管理端（不是证书的问题）
- **THEN** 界面显示"连接断开，正在重连"，界面上没有"证书校验失败"
