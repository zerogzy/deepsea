# audit-log Specification

## Purpose

规定管理端审计记什么（会话指令和完整消息、exec、文件操作、管理操作、登录）、从哪里取、凭据怎样打码、订阅凭据外泄怎样告警，以及审计怎样存、保留多久、谁能看。

## Requirements

### Requirement: 审计订阅

管理端 SHALL 以保留的 cid `mgr` 订阅每个会话，审计从这个订阅收到的事件里取，使用端断开后的事件也记得到。订阅的时机：转发的 `session.open` 成功后；中转端（重新）连上时，先 `session.list`，再按数据库里记的每个会话的最后序号接着订阅。收到 `subscription_lost` 时记一条审计缺口，再从当前保留的最早序号重新订阅。

#### Scenario: 使用端断开后的回复也记下
- **WHEN** 子账号发出一条消息后立刻断开使用端，claude 的这一轮回复和 `result` 在断开之后才产生
- **THEN** 审计里有这一轮的 assistant 消息和 `result`

#### Scenario: 中转端重连后接着记
- **WHEN** 一个会话的审计记到序号 20，中转端断开，期间会话又产生了序号 21 到 30 的事件，中转端重新连上
- **THEN** 管理端以 `afterSeq` 20 重新订阅；审计里有序号 21 到 30 的完整消息，序号 1 到 20 没有重复记录

#### Scenario: 事件被挤出缓冲
- **WHEN** 审计订阅落后，序号 5 到 40 的事件被挤出中转端的缓冲，中转端发来 `subscription_lost`，`oldestSeq` 为 41
- **THEN** 审计里有一条缺口记录，写明会话和序号 5 到 40；之后序号 41 起的完整消息照常记下

### Requirement: 记录会话指令

管理端 SHALL 记下使用端发来的每条会话指令及其完整参数和结果（成功，或错误码）：`session.open`、`session.send`、`session.answer`、`session.interrupt`、`session.setModel`、`session.setEffort`、`session.setPermissionMode`、`session.stopTask`、`session.close`。`session.list`、`session.subscribe`、`session.pendingRequests` 是只读的，不记。每条记录带时间、子账号、VM 和使用端连接。

#### Scenario: 批准计划时带的参数
- **WHEN** 子账号用 `session.answer` 批准计划，`response` 里带 `updatedInput` 和 `allowedPrompts`
- **THEN** 审计里这条记录的参数里有完整的 `updatedInput` 和 `allowedPrompts`，结果为成功

#### Scenario: 开会话的新参数
- **WHEN** 子账号用带 `appendSystemPrompt`、`disabledSkills`、`disabledMcpServers`、`forkAt` 的参数开会话
- **THEN** 审计里这条 `session.open` 的参数里有这四项的原值

#### Scenario: 停止和切换
- **WHEN** 子账号依次调用 `session.setPermissionMode`（`bypassPermissions`）、`session.setEffort`、`session.stopTask`、带 `stopTasks: true` 的 `session.interrupt`
- **THEN** 审计里按顺序有这四条记录，各带参数

#### Scenario: 只读的不记
- **WHEN** 子账号调用 `session.list`、`session.subscribe`、`session.pendingRequests`
- **THEN** 审计里没有这三条

### Requirement: 记录完整消息

管理端 SHALL 记下审计订阅收到的每条完整消息，`stream_event` 增量不记。每条记录带会话、序号、子账号和 VM。同一会话的同一序号只记一次。

#### Scenario: 一轮对话
- **WHEN** 一轮对话产生了 `system/init`、若干 `stream_event`、assistant 消息、工具调用的 user 消息和 `result`
- **THEN** 审计里有 init、assistant、user、`result` 各条，没有 `stream_event`

#### Scenario: 审批请求
- **WHEN** 中转端发出一条 `control_request`（`can_use_tool`），之后又发出它的 `deepsea_request_settled`
- **THEN** 两条都记在审计里

### Requirement: 记录 exec

管理端 SHALL 为每次 `exec` 和 `exec.stream` 记一条：命令行、工作目录、stdin、stdout、stderr、退出码。stdin、stdout、stderr 各只存前 256 KiB，另记各自的总字节数和完整内容的 SHA-256。`exec.stream` 的输出取管理端转发的流数据。命令行含 `mcp add-json` 时，stdin 按 JSON 解析，把 `env`、`headers` 下的每个值换成 `[已打码]`；解析不了的整段换成 `[无法解析，已省略]`。

#### Scenario: 大输出截断
- **WHEN** 子账号执行一条输出 1 MiB 的 exec
- **THEN** 审计里 stdout 是前 262144 字节；总字节数为 1048576；SHA-256 等于这 1 MiB 的 SHA-256

#### Scenario: 流式执行
- **WHEN** 子账号用 `exec.stream` 执行一条命令，stdout、stderr 都有输出，退出码为 3
- **THEN** 审计里这条记录的 stdout、stderr 和管理端转发的流数据一致，退出码为 3

#### Scenario: 添加 MCP 时的 stdin
- **WHEN** 子账号执行 `claude mcp add-json -s user -- m1 -`，stdin 为 `{"command":"x","env":{"API_KEY":"deepsea-mcp-secret"},"headers":{"Authorization":"Bearer deepsea-mcp-secret2"}}`
- **THEN** 审计里的 stdin 是 JSON，`command` 为 `x`，`env.API_KEY` 和 `headers.Authorization` 都是 `[已打码]`；审计文件里找不到 `deepsea-mcp-secret`

### Requirement: 记录文件操作

管理端 SHALL 记下 `fs.rename`、`fs.remove`、`fs.mkdir` 的路径和结果；`fs.upload`、`fs.download` 各记一条，带路径、字节数、管理端按自己转发的数据算的 SHA-256 和结局（完成、取消、出错）。文件内容 MUST NOT 存进审计。`fs.list`、`fs.stat`、`fs.realpath` 不记。

#### Scenario: 下载的哈希
- **WHEN** 子账号下载一个 100 KiB 的文件
- **THEN** 审计里这条记录的字节数为 102400，SHA-256 等于管理端转发出去的数据的 SHA-256；审计里没有文件内容

#### Scenario: 取消的上传
- **WHEN** 子账号上传到一半取消
- **THEN** 审计里这条记录的结局为取消，字节数是取消前转发的字节数

### Requirement: 记录管理操作和登录

管理端 SHALL 记下：管理员登录、登出和失败；子账号的增删、停用、启用、重置密码；VM 的新建、分配、重启、收回、删除；授权的开始、成功、失败和取消；设置的修改。子账号的登录、登出、失败和锁定记来源地址和使用端版本。密码、code、链接的查询部分 MUST NOT 记进去。

#### Scenario: 收回 VM
- **WHEN** 管理员 `admin` 收回 `vm-a`
- **THEN** 审计里有一条管理操作：操作者 `admin`、动作收回、对象 `vm-a`、时间

#### Scenario: 子账号登录失败
- **WHEN** `alice` 用错误的密码登录一次，`clientVersion` 为 `1.2.3`
- **THEN** 审计里有一条登录失败：用户名 `alice`、来源地址、使用端版本 `1.2.3`；记录里没有她输入的密码

### Requirement: 凭据打码

写进审计的所有文本（包括 JSON 里的字符串）SHALL 先打码：匹配 `deepsea_(at|rt|tk|as)_` 加 43 个 base64url 字符的换成 `[已打码:deepsea]`；匹配 `sk-ant-` 开头的 Claude 凭据格式的换成 `[已打码:claude]`。其余内容保持原文。

#### Scenario: 对话里出现凭据
- **WHEN** claude 的一条回复里有 `sk-ant-oat01-` 开头的 80 个字符的串和一个 `deepsea_at_` 开头的接入凭据
- **THEN** 审计里这条消息的这两处分别是 `[已打码:claude]` 和 `[已打码:deepsea]`，其余文字和原文相同；审计文件里找不到这两个串

#### Scenario: 形似但不是凭据
- **WHEN** 回复里有 `sk-ant-` 后面只跟 5 个字符的串，或者 `deepsea_at_` 后面只有 10 个字符
- **THEN** 审计里保持原文

### Requirement: 订阅凭据外泄告警

管理端 SHALL 在以下内容里查 Claude 凭据的格式和 `.credentials.json` 这个路径：会话消息，exec 的命令行、stdin 和输出，文件操作的路径，下载流的数据（跨分片的也要查到，数据不存）。查到时，在告警页记一条：时间、子账号、VM、来源（对话、exec、文件、下载）。

#### Scenario: exec 读凭据文件
- **WHEN** 子账号执行 exec `cat ~/.claude/.credentials.json`
- **THEN** 告警页多一条，来源为 exec，带这个子账号和 VM；审计里这条 exec 的输出里的凭据已打码

#### Scenario: 下载时跨分片
- **WHEN** 子账号下载一个文件，里面的 `sk-ant-oat01-...` 恰好被切在两个 64 KiB 的流帧之间
- **THEN** 告警页多一条，来源为下载

#### Scenario: 下载凭据文件
- **WHEN** 子账号用 `fs.download` 下载 `/home/deepsea/.claude/.credentials.json`
- **THEN** 告警页多一条，来源为文件

### Requirement: 审计的存储和保留

审计的检索信息 SHALL 存进数据库，正文按 UTC 日期追加写进数据目录下 `audit/<YYYY-MM-DD>.jsonl`，只追加、不修改。保留天数默认 180，可以在设置里改；管理端每天清理一次，删掉超过保留天数的文件和记录。VM 销毁、子账号删除都不删审计。

#### Scenario: 只追加
- **WHEN** 同一天先后记了两条审计
- **THEN** 当天的 JSONL 文件里先后各有一行，第一行在第二条写入前后内容相同

#### Scenario: 过期清理
- **WHEN** 保留天数设为 30，数据目录里有 31 天前和 29 天前的审计，管理端执行一次每日清理
- **THEN** 31 天前的文件和它的检索记录被删掉，29 天前的还在

### Requirement: 查看审计

后台 SHALL 能按子账号、VM、时间范围和类别（对话、exec、文件、管理、登录）查审计，对话按会话、按序号排列显示。只有管理员能查；使用端入口上没有查审计的接口。

#### Scenario: 按子账号查对话
- **WHEN** `alice` 和 `bob` 各有一段对话，管理员按子账号 `alice`、类别对话查
- **THEN** 结果只有 `alice` 的记录，同一会话的消息按序号从小到大

#### Scenario: 子账号查不到审计
- **WHEN** 在使用端入口上请求 `GET /client/api/audit` 或 `GET /admin/api/audit`
- **THEN** 都返回 404

### Requirement: 审计里没有凭据

审计文件和数据库里 MUST NOT 出现子账号和管理员的密码、记住登录的凭据、票据、后台会话凭据、VM 的接入凭据和授权的 code。

#### Scenario: 走一遍全部流程后
- **WHEN** 用已知的测试凭据走一遍：管理员登录、建子账号、建 VM、授权、分配、子账号登录、对话、exec、上传下载、改密码、收回
- **THEN** 审计文件和数据库里找不到其中任何一个密码、凭据、票据和 code 的原文
