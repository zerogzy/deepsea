# DeepSea 架构设计（草案）

> 状态：讨论中。标 **[待定]** 的地方还没拍板。

## 1. 已定决策

| 决策 | 内容 |
|---|---|
| 产品名 | **DeepSea**（2026-12-25 由 Moor 改名为 DeepSea） |
| 三端 | Windows 管理端、VM 中转端、使用端 |
| 账号体系 | 管理员创建子账号；管理员建好装有 Claude 的 VM，再把 VM 分配给子账号 |
| 隔离单位 | 一台 Hyper-V 虚拟机对应一个 Claude 订阅登录。VM 和子账号分开管理，靠分配关系关联 |
| 分配规则 | 一台 VM 只分给一个子账号，且只能分配一次。收回即销毁这台 VM 和它的全部数据，不能再分给其他人 |
| 会话空闲回收 | 默认 30 分钟 |
| 连接 Claude Code 的方式 | 按 orca 的模式**自己实现**：中转端用官方 Agent SDK 的 `query()` 驱动常驻的 claude 进程。从 orca 摘代码改造，不直接部署 orca |
| Claude 登录 | 照搬 orca 的"粘贴 code"方式：VM 里跑 `claude auth login --claudeai`，链接交给管理员，管理员授权后把 code 粘回后台（见 4.2） |
| 审计 | 管理端明文转发并记审计日志。每段线路仍是 TLS，TLS 在管理端终结（见 4.3） |
| 使用端 | 以 claude-remote 为壳；必须用子账号登录，登录后直接连到分配给该子账号的 VM，去掉原来的 SSH 连接方式 |
| 连接方向 | VM 主动连管理端；VM 不开任何入站端口，也不跑 sshd |
| 对外访问 | 管理端内置 frpc；frps 的地址、端口、token 由管理员在后台填写 |
| 资源配置 | VM 的 CPU、内存、磁盘和台数都由管理员建 VM 时自己填，系统不设上限 |

参考代码放在 `reference/` 下（已加入 `.gitignore`，只读，不进本仓库的提交）：

- orca：`reference/orca`，提交 `cb8c17e9`，MIT
- claude-remote：`reference/claude-remote`，提交 `9a6ab65`，MIT

两个项目都是 MIT 协议，摘用代码时保留原版权声明（放进 `THIRD_PARTY_NOTICES`）。

## 2. 总览

```
使用端(Electron) ─WSS─► frps(公网，只转发 TCP) ─► frpc ─► 管理端 ◄─WSS(VM 主动连出)─ VM 中转端 ─ Agent SDK ─ claude（常驻）
                                                              │
                                                              ├ 用户 API：子账号登录、签发短期票据
                                                              ├ 网关：按分配关系把使用端连接接到对应 VM，同时写审计
                                                              ├ 管理后台：子账号、VM、分配、Claude 授权、用量、审计
                                                              ├ Hyper-V 编排、frpc 管理
                                                              └ 存储：SQLite 存账号、VM、分配、用量和审计索引；审计正文按天写文件
```

技术栈：中转端和管理端用 TypeScript 写，跑在 Node 上（Agent SDK 和 orca 都是 TS）。使用端沿用 claude-remote 的纯 JS 加 Electron。

仓库结构（计划）：

```
agent/              VM 中转端
manager/            Windows 管理端（含 web 后台）
client/             使用端（claude-remote 改造）
packages/protocol/  三端共用的消息定义
docs/
reference/          参考代码（不提交）
```

## 3. VM 中转端（agent）

### 3.1 职责

1. 开机后主动连管理端：每台 VM 有独立凭据，断线后自动重连。
2. 会话管理：一个对话对应一个 `query()`，prompt 是消息队列（orca 的做法），claude 进程在多轮之间一直常驻。
3. 事件转发：每条 SDK 消息带上**会话内递增序号**转发出去；使用端断线重连时按序号补发。
4. 控制指令：中断、切模型、切 effort、切权限模式、停后台任务。模型列表、上下文用量、MCP 状态不走控制指令，使用端照 claude-remote 的做法经 exec 获取（见 3.4）。
5. 审批和提问：`canUseTool` 与 `onUserDialog` 回调转成事件发给使用端，等使用端回答后再返回给 SDK。P1a 只做 `canUseTool`，`onUserDialog` 不提供（claude-remote 不处理 `request_user_dialog`）。
6. 通用 exec 和文件 RPC：见 3.4。
7. 用量：以管理端统计的为准（管理端从审计订阅收到的每轮 `result` 取 `usage` 和 `modelUsage`），中转端扫 jsonl 上报作参考（`agent.usage`，见 8.5）；定期查询 5 小时和每周额度。
8. Claude 登录：按 orca 的粘贴 code 方式，流程见 4.2。
9. 健康上报：由管理端每 60 秒调一次 `agent.health` 获取，内容有 claude 版本、登录状态和账号信息、磁盘和内存、额度、claude.ai 连接器。只在后台显示。心跳照旧走 WebSocket 的 ping。

### 3.2 会话生命周期

- 第一条消息：`query({ prompt: 队列, options: { sessionId 或 resume, model, permissionMode, cwd, ... } })`
- 后续消息推进同一个队列，不再像 claude-remote 那样每轮起一个新进程。
- 空闲回收（照搬 orca 的做法，规则见 p1a-session-interaction 的 session-idle-reclaim 规格）：一个对话对应一个常驻的 claude 进程，每个占几百 MB 内存，用户关掉窗口后它不会自己退出。
  - 轮次进行中、或有在跑的后台任务（`ambient` 的不算）时不回收；
  - 什么都没在做时，距最后一次活动满空闲时长（默认 30 分钟）后结束进程，会话转为休眠（`dormant`），事件缓冲保留。活动指会话产生事件，或者收到 `send`、`answer`、`interrupt` 和控制指令；只订阅不算活动，有没有订阅者不影响这条规则；
  - 只在等审批或提问的回答时，不按空闲时长回收：有使用端订阅就一直等；没人订阅时，从最后一个订阅者离开起（从来没有订阅者的，从会话打开或被接上时起）满等待上限（默认 24 小时），作废待回答的请求、结束进程、转为休眠，不替用户回答；
  - 两个时长都在中转端配置里设置（`reclaim.idleMs`、`reclaim.unattendedMs`），0 表示永不，P2 以后由管理员在后台修改；
  - 会话记录本来就存在 VM 磁盘上，休眠后的下一条消息用 `resume` 接上同一个 Claude 对话 ID，`sid` 和事件序号不变，上下文不丢，只是这一条回复开头会慢几秒。
- 中转端自己重启时，正在跑的轮次会中断，会话可以 resume。v1 接受这个限制。orca 用守护进程加磁盘 spool 让进程活过重启，那套有五十多个文件，v1 不移植。

### 3.3 协议（中转端 ⇄ 使用端，经管理端转发）

**兼容原则**：使用端主进程里已有一套解析 stream-json 的代码（`reference/claude-remote/src/main.js` 的 `runClaude`），它直接读写 claude 的 stdio 协议。中转端对使用端保持**同样的消息形状**：

- 下行事件：SDK 吐出的消息原样转发（assistant、user、stream_event、system、result 这些和 stream-json 输出同格式）。审批和提问由中转端合成为 `{type:'control_request', request_id, request:{subtype:'can_use_tool', tool_name, input}}`，和 CLI 线上格式一致。
- 上行指令：一律走 RPC，不发不带 ID 的指令帧，这样指令出错（会话不存在、已结束、格式不对）时能把错误回报给发起方。用户消息用 `session.send`，参数里的消息仍是 stream-json 输入的 `{type:'user', ...}` 格式，使用端构造消息的代码不用改；中断用 `session.interrupt`。切换模型、回答审批（原来的 `set_model`、`control_response`）等同样是 RPC 方法（P1a 起，见下）。中转端把它们映射到 SDK 的队列推送、控制方法和回调结果。

这样使用端的解析和渲染逻辑基本不用改。外面再包一层信封：

```
{ ch: 'session', sid, seq, msg }        事件，seq 用于补发
{ ch: 'rpc', id, method, params }        会话指令、exec、文件、会话列表等请求
{ ch: 'rpc', id, result | error }
{ ch: 'ctl', type, ... }                 连接层通知
二进制流帧                                exec.stream 的输出、文件上传下载的数据（P1b 起）
```

流帧以 WebSocket 二进制消息发送（P1b 起），其余三种是 JSON 文本消息。流帧的格式：1 字节版本（固定 1）、1 字节操作码（DATA、DATA_STDERR、CREDIT、END、ERROR、CANCEL）、4 字节流 ID（大端，不为 0），管理端和中转端之间再加 1 字节 cid 长度和 cid，然后是载荷。流用 RPC 打开，流 ID 由使用端选定；每个流有 512 KiB 的额度窗口，接收方消费后用 CREDIT 补回；每帧数据最多 64 KiB；每条使用端连接最多 8 个流。详见 p1b-files-and-streams 的 stream-channel 规格和 design.md 决策 1 到 4。

P0 的 RPC 方法：`session.open`、`session.send`、`session.interrupt`、`session.close`、`session.list`、`session.subscribe`、`exec`；P0 的 `ctl` 有发给使用端的 `agent_status`（中转端上下线）和发给中转端的 `client_gone`（使用端连接断开）。`stream` 通道和文件 RPC 不在 P0。

P1a 增加的 RPC 方法：`session.answer`（回答审批和提问）、`session.setModel`、`session.setEffort`、`session.setPermissionMode`、`session.stopTask`；`session.open` 增加 `resume`、`permissionMode`、`effort` 参数，返回 `claudeSessionId` 和 `attached`。

P1b 增加的 RPC 方法：打开流的 `exec.stream`、`fs.download`、`fs.upload`，普通文件操作 `fs.list`、`fs.stat`、`fs.mkdir`、`fs.rename`、`fs.remove`、`fs.realpath`。增加的 `ctl`：管理端发给中转端的 `client_flow`（某条使用端连接的积压过高，暂停或恢复向它推送会话事件）；中转端发给管理端、再由管理端去掉 cid 转给使用端的 `subscription_lost`（按游标推送时事件被挤出缓冲，订阅被取消）。

P1c 增加的 RPC 方法：`session.pendingRequests`（列出一个会话当前待回答的请求，每项和事件流里的 `control_request` 相同）。`session.open` 增加 `appendSystemPrompt`（附加系统提示）、`disabledSkills`、`disabledMcpServers`（按对话禁用，变成 claude 的 `--disallowedTools`）、`forkAt`（配合 `resume` 分叉）；`session.interrupt` 增加 `stopTasks`（中断当前轮，再逐个停掉在跑的后台任务）；`session.list` 每项增加 `cwd`、`model`、`effort`、`permissionMode`、`backgroundTasks`。中转端每次启动 claude 都用 Claude Code 默认系统提示、思考摘要，并加载 user、project、local 三处设置。一轮以 `result` 结束，`result` 之后 claude 又发出 `system/init` 算 claude 自己开了新的一轮。详见 p1c-desktop-client 的 design.md 决策 6、7。

P2 增加的管理端专用方法（`MANAGER_METHODS`，和使用端能调的方法分开）：`agent.signIn.start`、`agent.signIn.submit`、`agent.signIn.cancel`（Claude 授权，见 4.2）、`agent.logout`（收回前退出 Claude 登录）、`agent.health`（健康信息）、`agent.usage`（中转端扫 jsonl 得到的用量）、`agent.setReclaim`（下发空闲回收时长）。这些方法只能由管理端以保留的 cid `mgr` 发起：中转端对 cid 不是 `mgr` 的 `agent.*` 请求回 `UNKNOWN_METHOD`，网关对使用端发来的 `agent.` 方法在转发前就回 `UNKNOWN_METHOD`。管理端的审计订阅也用 `mgr`，cid 为 `mgr` 的事件和帧不投递给任何使用端，审计订阅不算会话的订阅者。新增错误码 `SIGN_IN_FAILED`（`data.reason` 说明是哪一种授权失败）；`session.interrupt` 的 `CONTROL_FAILED` 带 `data.step`（`interrupt` 或 `stop_task`）。新增管理端关闭使用端连接的关闭码：4001 账号已停用或删除，4002 VM 已收回或不再拥有这台 VM，4003 登录已失效（改密码、重置密码）。详见 p2-manager design.md 决策 5、9、15。

管理端和中转端之间的请求和会话事件另带使用端的连接 ID `cid`，由管理端分配和改写，使用端发来的帧里的路由字段一律去掉（见 p0-relay-poc 设计决策 6）。

补发：中转端为每个会话在内存里保留最近 N 条事件。使用端订阅时带上 `afterSeq`，中转端先补发再推实时事件。中转端重启后内存里的会话都没了，使用端从会话记录重新加载历史，再用 `resume` 接上。

### 3.4 通用 exec 和文件 RPC

claude-remote 有五十多处功能靠 `remote.exec(shell)` 和 `remote.sftp()` 实现，包括历史记录、MCP、插件、模型列表、改名、移动会话等。中转端提供：

- `exec`（一次性返回）、`exec.stream`（stdin 打开时一次给完，stdout、stderr 走流边产生边送）：以 claude 用户身份在 VM 里执行
- `fs.upload`、`fs.download`：整文件上传下载，走流。上传先写同目录的临时文件，完成后再放到目标，默认不覆盖
- `fs.list`、`fs.stat`、`fs.mkdir`、`fs.rename`、`fs.remove`、`fs.realpath`：普通 RPC。相对路径按中转端用户的家目录解析，不展开 `~`

安全性：VM 本来就是分给这个子账号的沙箱，Claude 在里面默认以 `auto` 运行、可以切到 `bypassPermissions`，exec 并不比 Claude 自己能做的事权限更大。前提是管理端严格按分配关系路由，一个使用端只能碰到分给自己的 VM。

文件操作的范围（p1b-files-and-streams design.md 决策 12）：中转端不限制能访问哪些目录，只校验路径的格式。exec 本来就能读写 VM 里的任何文件，VM 里的一切也按子账号读得到对待（见 8.4），在中转端限制目录不增加安全性。能访问哪些目录由使用端主进程决定（P1c 保留 claude-remote 的 `insideRoot`）。远端给的文件名要写到本地之前，使用端先校验它能不能用作本地文件名（`isUsableLocalName`，按 Windows 的规则），防被攻破的 VM 给出 `con`、`a:b`、`x.` 这样的名字，在 Windows 上打开设备、写进隐藏的数据流，或者留下删不掉的文件。

### 3.5 从 orca 摘取的代码（路径相对 `reference/orca`）

| orca 文件 | 用途 | 处理 |
|---|---|---|
| `src/main/claude/claude-stream-json-connection.ts` | `query()` 加消息队列加读循环 | 摘骨架。去掉进程树回收的证明阶梯、relay 替身、provider 准入这些 orca 特有逻辑 |
| `src/main/claude/child-process/claude-agent-sdk-process-spawn.ts` | `spawnClaudeCodeProcess` 接管子进程 | 只保留直接 spawn 分支 |
| `src/main/claude/sdk-transport/claude-agent-sdk-user-message-queue.ts` | 用户消息队列 | 基本照搬 |
| `src/main/claude/sdk-transport/claude-agent-sdk-control-requests.ts` | 控制指令和超时处理 | 照搬大部分 |
| `src/main/claude-usage/transcript-record-parser.ts`、`claude-usage-dedupe-key.ts`、`claude-model-pricing.ts` | jsonl 用量解析、去重、计价 | 照搬，用于对账 |
| `src/main/rate-limits/providers/claude/claude-oauth-usage-request.ts` | 5 小时和每周额度 | 照搬 |
| `src/main/claude-accounts/sign-in/claude-pasted-code-login.ts` | 扫描授权链接、把 code 写回 stdin | 照搬，`channel` 换成管理端通道 |
| `src/main/claude-accounts/sign-in/claude-command-process.ts` | 启动 `claude auth login`、超时、拒绝检测 | 只保留 Linux 分支，去掉 Windows 和 WSL 分支 |
| `src/main/claude-accounts/sign-in/claude-sign-in-browser.ts` | 假 `BROWSER` 脚本，拦住打开浏览器 | 照搬 |

端到端加密（`src/shared/remote-runtime/e2ee/*`）不移植：已选明文转发加审计。

`node_modules/@anthropic-ai/claude-agent-sdk` 的版本跟 orca 对齐（`0.3.330`），后续跟进 Claude Code 版本。

## 4. 管理端（manager）

### 4.1 子账号和 VM

- 角色：管理员、子账号，v1 只有这两种。
- 子账号：管理员增删、停用、重置密码。停用后立刻断开该子账号的所有连接，作废票据。
- VM 的状态（单向，不会回到就绪）：

  ```
  创建中 → 待授权 → 就绪 → 已分配 → 已销毁
                      └──────────→ 已销毁（未分配就删除）
  ```

  - 创建中：管理员填 CPU、内存、磁盘，管理端用黄金镜像起 VM，等中转端连回来
  - 待授权：中转端连上后进入。由管理员在后台点"开始授权"发起 Claude 登录，后台出现授权链接。不在连上时自动发起：链接 10 分钟就过期，管理员不一定在场，自动发起没有意义
  - 就绪：授权完成，可以分配
  - 已分配：子账号登录后能连上。一台 VM 只分给一个子账号，分配后不能改给别人
  - 已销毁：见下面的"收回"
  - 另有两个标记，不是状态：`createFailed`（建 VM 失败或 15 分钟内中转端没连上，只能删除）、`destroying`（销毁进行到一半，重试删除会接着做）
- 一个子账号同一时间只有一台 VM，登录后直接连。旧的销毁后可以再分一台。
- **收回即销毁**：管理员收回 VM 时（需要输入 VM 名确认），管理端依次：标记正在销毁，这个子账号此刻起不再拥有这台 VM；以 4002 断开连着这台 VM 的使用端；中转端在线时请它退出 Claude 登录（`agent.logout`，最多等 30 秒，失败也继续）；作废这台 VM 的中转端凭据并断开中转端；关机、删除 VM 和它的差分盘、seed ISO。每一步都记进审计。VM 里的会话记录、文件和 Claude 登录凭据随磁盘一起删除。这个订阅账号要再用，就新建一台 VM 重新授权。
- 删除子账号时，分给它的 VM 全部按上面的流程销毁。停用子账号只断开连接、作废票据，VM 保留，重新启用后照常使用。
- 审计日志存在管理端，不随 VM 销毁，按保留期清理。
- 网关在建立连接和转发每条指令时都校验"这个子账号此刻是否拥有这台 VM"。

### 4.2 Claude 授权（照搬 orca 的粘贴 code 方式）

orca 给远程主机登录 Claude 用的就是这套：在远端跑登录命令，把链接交给用户，再把用户粘贴的 code 送回去。我们把"用户"换成管理后台：

1. 管理员在后台对这台 VM 点"开始授权"，管理端发 `agent.signIn.start` 给中转端。中转端在 VM 里写一个假的 `BROWSER` 脚本，它只把链接写进文件，不打开浏览器。
2. 中转端带上 `CLAUDE_CONFIG_DIR` 和这个 `BROWSER` 启动 `claude auth login --claudeai`，stdin 保持打开。
3. 扫描 stdout、stderr 和 BROWSER 写的文件，找 `claude.ai` 或 `claude.com` 下 `/oauth/authorize`（或 `/cai/oauth/authorize`）、且回调地址不是 localhost 的那条链接。这条就是"手动粘贴 code"用的授权链接。
4. 中转端把链接作为结果返回；管理端用自己的一份规则再查一遍（另外不许带用户名密码、不许非默认端口），合格才在后台显示这条链接和一个输入框。
5. 管理员在自己的浏览器里打开链接，登录这台 VM 要用的 Claude 订阅账号并授权，页面会显示一串 code。
6. 管理员把 code 粘进后台。code 不含 `#` 时后台直接提示不完整，不发给中转端；否则管理端发 `agent.signIn.submit`，中转端写进 claude 的 stdin。claude 用它换取 token，写入 VM 里的 `.credentials.json`，退出码为 0 即成功，VM 转为就绪。
7. 失败处理：10 分钟超时、授权被拒、code 不对（提交 code 后 CLI 非 0 退出）都会在后台提示，管理员重新发起即可。

- 重新授权：就绪和已分配的 VM 都可以重新授权（比如登录失效后）。对已分配的 VM，后台在链接旁提示管理员先确认授权页是自己打开的、要登录的是这台 VM 的订阅账号。
- 重复账号：同一个 Claude 账号（组织 ID 加邮箱）授权到第二台未销毁的 VM 时，后台警告。
- code 和链接不进日志、审计、数据库和错误信息。

凭据只存在 VM 里，不传回管理端；token 由 claude 自己续期。管理端定期取健康信息里的登录状态和额度，失效时后台提示重新授权。

### 4.3 转发与审计

**"明文"指哪一段**：整条链路是 使用端 → frps → frpc → 管理端 → 中转端 → claude。每一段线路上都是 TLS，中间抓包看不到内容。"明文转发"是说**管理端这一个节点**解开 TLS 后能读到内容，所以能写审计日志。与之相对的端到端加密，是使用端和中转端之间直接加密，管理端只搬运密文，也就没法审计。

由此有两条硬要求：

- **TLS 在管理端终结，不在 frps 终结**。frp 用 `tcp` 类型穿透，证书放在管理端。这样公网 VPS 上只有密文，能看到明文的只有管理端。
- 管理端到中转端这一段也走 WSS：管理端自签 CA，CA 证书在建 VM 时注入。

**记什么**：

| 类别 | 内容 |
|---|---|
| 管理操作 | 管理员登录、子账号增删和停用、VM 增删、分配和收回、Claude 授权 |
| 登录 | 子账号登录和登出、IP、客户端版本、失败次数 |
| 对话 | 用户发的每条消息、Claude 的完整回复、工具调用（命令、文件路径、参数）、审批和提问的答复（包括 `session.answer` 带的 `updatedInput`、`updatedPermissions`；批准计划时交回的整份参数，含 `allowedPrompts`）、中断、切模型 |
| exec 和文件 | 使用端发起的每条 exec 命令，含流式执行；改名、删除、建目录记路径；上传下载每个流记一条：路径、大小和哈希。哈希由管理端按自己转发的数据计算，不用中转端报的。不存文件内容。列目录、stat、realpath 不记。 |

- 来源：管理端以保留的 cid `mgr` 订阅每台 VM 的每个会话（中转端连上时订阅已有会话，转发的 `session.open` 成功后订阅新会话），按 `audit_cursors` 里的游标续订，使用端断开后的事件也记得到，同一序号只记一次。事件被挤出中转端的缓冲时记一条缺口记录。指令、exec 和文件操作在管理端转发时由路由的 observer 记下。
- 打码：记录里所有字符串值按格式给 DeepSea 自己的凭据（`deepsea_at_`、`deepsea_rt_`、`deepsea_tk_`、`deepsea_as_`）和 Claude 凭据（`sk-ant-`）打码，日志模块再过一遍同样的规则（见 8.2）。
- 外泄告警：对话、exec 的命令行和完整输入输出、文件路径、下载流里查到 Claude 凭据的格式或字面的 `.credentials.json` 时，在后台告警（见 8.1）。
- 对话只记完整消息，不记 `stream_event` 增量：增量量太大，且完整消息已经包含全部内容。
- 审计以管理端的记录为准。VM 里虽然也有会话记录，但 Claude 在 VM 里有 root，可以改也可以删。
- 存储：元数据进 SQLite 方便检索，对话正文按天追加写 JSONL 文件，只追加不修改，保留期由管理员设置。
- 只有管理员能查看审计。建议在使用端登录页写明"会话内容会被记录"。

### 4.4 其他

- **用户 API**（使用端入口，经 frp 对公网）：`POST /client/api/login`（用户名和密码换记住登录的凭据 `deepsea_rt_`，30 天）、`ticket`（换 60 秒、只能用一次的连接票据 `deepsea_tk_`）、`logout`、`password`；WSS 网关 `/client` 校验票据后接到这个子账号此刻分到的 VM。
- **管理后台**：只监听 127.0.0.1（HTTP），校验 Host 头防 DNS 重绑定，改数据的请求校验 Origin 和自定义头防 CSRF；v1 不做双因素认证，也不对内网开放。用量报表按子账号、VM、模型、日期统计输入、输出、缓存读、缓存写。
- **中转端接入**：中转端入口只有 `/agent`。每台 VM 用独立的接入凭据 `deepsea_at_`（管理端只存哈希，原文只在建 VM 时交给建 VM 的接口），只能声明自己的身份；管理端把中转端视为不可信。
- **Hyper-V 编排**（P3a 做模块，P3b 接到管理端；`manager/src/hyperv/`、`manager/hyperv/`、`manager/src/vm/hyperv-provider.ts`、`manager/src/infra/`）：
  - PowerShell 只是调 Hyper-V cmdlet 的薄层：TS 用固定的脚本路径启动它，操作名和参数编成一个 JSON 经 stdin 传入，不拼命令字符串；参数的计算和校验、seed 和路由规则的生成都在 TS 里，脚本侧按同一套规则再校验一次。
  - 黄金镜像 VHDX 由固定版本的 Ubuntu Server ISO 两阶段构建（autoinstall 装基础系统，再 provisioning 装 Node、中转端和 claude），按构建输入的内容哈希命名和缓存；每台 VM 用以它为父盘的差分盘。
  - cloud-init 的 NoCloud seed ISO 由管理端自己生成（ISO9660 加 Joliet，不依赖外部工具），注入主机名、静态网络配置、中转端配置和凭据、`deepsea-manager` 的 hosts 记录和 CA 证书。
  - seed 在中转端第一次连上后弹出并删除，配置和凭据此时已写在 VM 的磁盘上。
  - P3b：Hyper-V 的 `VmProvider` 接到 P2 的 VM 状态机。VM 名只由 vmId 生成（`deepsea-<vmId>`），管理员填的名字不到 Hyper-V；VLAN 由管理端分配；中转端 VM 和路由 VM 的 trunk 只按对象接 Private 交换机。
  - P3b：管理端启动时在后台准备镜像（缓存命中直接用，否则构建；没就绪时不能新建 VM，后台可以重新构建）和隔离网络（交换机 `deepsea-sw`、路由 VM `deepsea-router`，宿主机的公网地址进路由 VM 的丢弃名单）；防火墙只做只读检查，管理端不执行任何改防火墙的命令。
  - P3b：已分配的 VM 被关机后自动开机；和 Hyper-V 核对，对不上的只告警。
  - P3b：中转端在线升级：管理端把这份代码的中转端包分块传给中转端（`agent.upgrade.*`），VM 里的升级脚本装到新的版本目录、换符号链接、重启服务，连不回就退回；管理端只在没有对话在跑时自动升级，一次一台，连续失败 3 次告警。
- **frpc**（P3b，`manager/src/frp/`）：frpc 0.72.1 在装依赖时下载并校验 SHA-256，放进 `manager\vendor\frp`，每次启动前再校验一次。管理端按后台填写的 frps 地址、端口、token 和对外端口生成配置，token 经环境变量传给 frpc，不进配置文件和命令行；托管进程（退出后退避重启），经 frpc 的本机管理接口读连通状态。frp 只穿透使用端入口，frpc 以 PROXY v2 带上真实的来源地址：公网入口启用时，使用端入口前面加一层只监听本机、只认 PROXY v2 头的前端，登录审计和按地址限制登录都用头里的地址。

## 5. 使用端（client，claude-remote 改造）

### 5.1 切口

渲染层通过 `reference/claude-remote/src/preload.js` 暴露的 `window.api` 和主进程通信。**这个接口基本保持不变**，改动都在主进程里。

### 5.2 改动

| 部分 | 处理 |
|---|---|
| `src/ssh.js` 的 `Remote` 类 | 新写 `src/main/agent-remote.ts`，提供**同样的接口**（`ensure / exec / execStream / list / stat / upload / download / mkdirp / rename / remove / walk / homeDir / resolve / toShell`），底层走 WSS RPC。这样五十多处 exec 调用不用改 |
| 直接调用 `remote.sftp()` 的少数地方 | 改成调用上面的文件 RPC |
| `runClaude`（`main.js` 约 365–760 行） | 去掉"每轮起进程、后台安静后关输入"的逻辑，改为订阅中转端的会话事件（`src/main/session-bridge.ts`）。stream-json 解析部分保留；一轮结束按事件合成（`result` 后没有待回答的请求和后台任务、安静 3 秒）。关掉应用不停会话，下次启动自动接回 |
| `claude:input / setModel / stop / permAnswer / answer / planAnswer` | 原来写 stdin，改为发会话指令，格式不变；停止带 `stopTasks` |
| 新增 | 登录页（必须登录才能用；P1c 用固定 token，token 用系统加密存储保存）、断线重连和补发。子账号登录、选择 VM 和票据刷新 P2 做 |
| 删除 | 配置向导 `setup.js`、服务器列表（`servers.js` 改成只有一台 VM）、SSH（`ssh.js`、`hostexec.js`、`netpick.js`）、VPN（`vpn.js`、`vpn-ui.js`）、代理 `proxy.js`、本机模式 `localhost.js`、Claude 登录相关的 `setup:auth*`（改由管理员在后台完成）、快速输入、Webhook（`notify.js`）、预览插件和插件商店、软件更新（`updater.js`、`boot.js`）、额度显示（`usage.js`）、新手引导和更新说明（`tour.js`、`notes.js`）、汇率、防休眠、开机自启、读 OAuth token 的模型版本列表和额度探测。详见 p1c-desktop-client design.md 决策 11 |
| 不做 | tmux 模式和终端视图（需要中转端提供 PTY RPC）、手机遥控（`mobile/`、`relay/`、`renderer/remote.js`）。原定放 P4，用户 2026-12-24、2026-12-25 决定都不做 |
| 品牌 | 改名为 DeepSea、换图标，数据目录 `%APPDATA%\DeepSea`；只出 Windows 便携版 zip，不写注册表；不做自动更新：使用端要更新时，管理员在后台重新生成安装包再发（见 `docs/operations.md`） |
| 安全加固 | 渲染进程开 sandbox、contextIsolation，不允许新窗口和跳出应用页面；主进程只上传本次运行中经文件选择框、拖放或粘贴得到的本地路径（上传白名单）；外链只开 `http`、`https` |

## 6. 网络隔离

- 所有 VM 接一个 **Private 交换机**，每台 VM 分一个独立 VLAN（`Set-VMNetworkAdapterVlan -Access -VlanId N`，VLAN 2–4094，最多 4093 台），VM 之间二层不通。VLAN 号由调用方分配（P3b）。
- 地址按 VLAN 号 v 换算：子网是 `10.64.0.0` 加 4v 起的 /30，网络地址加 1 是路由 VM 在这个 VLAN 上的地址（VM 的网关、DNS 和 `deepsea-manager`），加 2 是 VM 的地址。全部子网都在 `10.64.0.0/18` 里，只在路由 VM 内部有意义。
- 一台**路由 VM**（Linux，用单独的路由镜像建），一张网卡 trunk 接 Private 交换机、放行 VLAN 2–4094，另一张上行网卡接 Default Switch、从它的 DHCP 取地址。不用管理员权限，不改宿主机的网卡、IP 和 NAT：
  - 做 NAT 出网；
  - 中转端口：VM 发往本 VLAN 网关地址中转端口的 TCP 连接 DNAT 到上行默认网关（宿主机）的同一端口。宿主机重启后 Default Switch 换网段，路由 VM 里的脚本每 10 秒查一次上行默认网关，变了就只替换这一个转发目标；
  - 拒绝一切去往 10/8、172.16/12、192.168/16、169.254/16、100.64/10 和宿主机其他端口的流量，丢弃 VLAN 之间的流量，不回应；
  - 防伪造源地址：每个 VLAN 只接受源地址等于这个 VLAN 的 VM 地址的包；
  - DNS 由路由 VM 提供（dnsmasq），只在 VLAN 一侧服务；
  - 路由 VM 不跑 sshd，也不开别的管理入口，从 VLAN 一侧只能用 DNS 和中转端口的转发。
- VM 一侧的网卡打开 DHCP 防护和路由器防护，关闭 MAC 地址欺骗。
- 宿主不接入这个 Private 交换机。
- 端口 ACL 方案（Internal 交换机加 Hyper-V 端口 ACL）不采用：要在宿主机上建带 IP 的虚拟网卡、配 NAT，都要管理员权限并改动宿主机网络，ACL 在 Windows 客户端版上的效果也没实测过（p3a-vm-infra design.md 决策 8）。
- 管理端的中转端入口和使用端入口分开监听（P3b 做）：中转端入口只对 VM 网络开放，frp 只穿透使用端入口（见 8.4）。
- VM 内的防火墙只算辅助：VM 里的 `deepsea` 用户有免密 sudo，Claude 能拿到 root（见 8.4）。

## 7. 分阶段计划

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0 PoC | 中转端（`query()`、消息队列、WSS 反连、补发、exec RPC）；管理端只做路由（固定 token）；命令行客户端。可以先在本机跑，不需要 VM | 发消息、流式收回复、中途中断、断线重连后补发、执行一条 exec |
| P1a 会话交互 | 中转端：会话 resume 和空闲回收、审批和提问、控制指令（切模型、effort、权限模式、停后台任务）；命令行客户端补上对应命令 | 用命令行客户端：接上一个旧会话；审批工具调用、回答提问、确认计划；切模型；会话空闲被回收后，再发消息能自动接上 |
| P1b 文件和流 | 中转端：流通道、`exec.stream`、文件 RPC；管理端：流的转发和网关流控（使用端超过限速时暂停读取，按两个方向的发送积压暂停读取或通知中转端，积压在减少的连接不判心跳超时）；中转端事件推送按积压改为按游标推送；命令行客户端补上对应命令 | 用命令行客户端：上传下载文件、流式看 exec 输出 |
| P1c 使用端 | 导入 claude-remote，写 `agent-remote.ts`，替换 `runClaude`，加登录页（先用固定 token，P2 换成子账号登录），删掉多余模块，出 Windows 便携版 zip。中转端补上附加系统提示、按对话禁用 Skill 和 MCP、分叉、思考摘要、停止时一并停后台任务、列出待回答的请求，修正轮次判定并改用 Claude Code 默认系统提示 | 原有的聊天、上传下载、审批提问、切模型都正常；关掉应用后重开能接回进行中的对话 |
| P2 管理端 | 子账号、VM 状态、分配、Claude 授权流程、审计、用量入库和报表、健康信息；中转端入口、使用端入口、管理后台三个入口分开监听（建 VM 只有测试用的假接口） | 管理员建子账号、完成授权、分配 VM，子账号登录即可使用；审计里查得到对话 |
| P3a VM 基础设施 | 黄金镜像、生成 cloud-init seed、Hyper-V 编排的 PowerShell 模块、路由 VM 和 VLAN 隔离。中转端凭据、管理端地址和 CA 证书作为参数传入，不依赖 P2 的代码 | 用脚本建一台 VM，自动起机，中转端用注入的凭据连回管理端；隔离测试通过 |
| P3b VM 接入 | 后台建 VM 走 P2 的 VM 状态机（把 P3a 的模块接到 `VmProvider`，镜像和隔离网络在启动时后台准备）；中转端入口只接受 VM 网络来的连接；托管 frpc，公网入口在后台配置，PROXY v2 取真实来源地址；按来源地址限制登录、后台和子账号的密码校验各用各的并发名额；中转端在线升级（也是 SDK 的升级办法）；agent 镜像的 claude 走 stable 通道、自动装安全补丁；使用端安装包自带连接信息；每天备份管理端的数据 | 后台建 VM 后自动起机并进入待授权；frp 只穿透使用端入口。场景测试和全量测试覆盖；真实 Hyper-V 和公网环境的端到端测试用户 2026-12-25 决定不做（见 p3b-vm-access 的 review.md） |
| P4 | 不做：手机端、终端视图、使用端自动更新都不做（用户 2026-12-24、2026-12-25），备份已在 P3b 做。P3b 之后没有计划内的变更 | — |

P1b 合回 main 后，P1c、P2、P3a 并行开发；P3b 等 P2 合回后再做。

## 8. 待定问题

新的问题记在这里。

### 8.1 子账号能拿到 VM 里的 Claude 订阅凭据（已定，2026-12-23）

订阅凭据存在 VM 里（见 4.2），由 claude 自己读取；而 claude 的工具调用和 exec RPC 也以 claude 用户身份执行。子账号只要让 Claude 执行 `cat ~/.claude/.credentials.json` 之类的命令，就能拿到订阅的 token，带到别处使用。规则和脱敏挡不住。

结论（用户 2026-12-23 选 A）：接受这个风险，加检测。

- 审计里查到 Claude 凭据的格式（`sk-ant-…`）或字面的 `.credentials.json` 时，打码并在后台告警（见 4.3）。范围是对话、exec 的命令行和完整的输入输出、`exec.stream` 的流数据、文件路径和下载流。
- 检测只对明文有效：编码、加密或拆开后再带走，查不到。
- 收回 VM 时，先请中转端退出 Claude 登录（`agent.logout`），再作废接入凭据、删 VM。
- 退出登录能不能让已经复制走的凭据失效：P2 收尾时用真实授权实测，结论补在这里。

### 8.2 审计对话正文里的凭据要不要按格式脱敏（已定，2026-12-23）

审计记录完整的明文对话（见第 1 节）。子账号可以让 Claude 把凭据打印到对话里，按字段脱敏管不到这种情况。

结论（用户 2026-12-23）：按格式打码。审计记录里所有的字符串值，`deepsea_at_`、`deepsea_rt_`、`deepsea_tk_`、`deepsea_as_` 加 43 个字符的换成 `[已打码:deepsea]`，`sk-ant-` 格式的 Claude 凭据换成 `[已打码:claude]`，代价是审计在这几处不再是完整原文。日志模块对字符串字段过同样的规则，作为第二道防线。exec 里 `mcp add-json` 的 stdin 按 JSON 解析，`env`、`headers` 下的值一律打码。

查不出来的：子账号的密码（只存 scrypt 哈希，没有固定格式）和其他没有固定格式的秘密。使用端登录页写明"会话内容会被记录"。

### 8.3 P0 留下的限速和资源问题

P0 只有一个使用端，下面几处只做了最小防护（p0-relay-poc design.md 决策 9、11，统一审查第 1 轮），有子账号之后要重新定：

- 管理端的限速按单条连接计算，另外限制了每个使用端的并发连接数。P1b 起使用端超过限速时改为暂停读取，不再 1008 关闭。P2 起令牌桶和连接数都按身份（子账号；配置文件模式下是 token）合计，同一身份的多条连接从同一个桶里取额度，各自暂停读取。
- 中转端的事件缓冲按条数限制（默认 10000 条，每条最大 16 MiB），没有按字节的上限；同时进行的会话数不设上限，每个会话一个 claude 进程，靠空闲回收释放不用的进程；休眠的会话个数也不设上限，事件缓冲一直留在内存里，有多个使用端之后再定。
- exec 的进程组在中转端被 SIGKILL 或崩溃时没人结束；命令自己 `setsid` 的话，超时也杀不到它。用 systemd 托管中转端时，默认的 `KillMode=control-group` 可以兜底。
- 非法帧每丢一帧写一行日志，日志量没有限流。
- RPC 响应不受流控（P1b）：使用端同时发出几个大输出的 `exec`，又在慢链路上，积压可能超过 32 MiB 被断开，重连后重试又断。大输出改用 `exec.stream`，P1c 的 `agent-remote.js` 对已知输出大的命令（历史记录、jsonl）用流式。
- 上传的临时文件（P1b）：中转端被 SIGKILL 或崩溃时，上传的临时文件 `.*.deepsea-*.part` 留在目标目录。名字以点开头，使用端默认过滤隐藏文件。和上面"exec 的进程组没人结束"一样，以后由中转端启动时清理。

### 8.4 VM 里能读到中转端的接入 token（已定，2026-12-21）

中转端、claude 和 exec 都以 VM 里同一个系统用户 `deepsea` 运行，`deepsea` 有免密 sudo。claude 跳过审批时能执行任意命令，`cat` 一下就能拿到中转端的接入 token。

结论：不按系统用户隔离。VM 是分给这个子账号的沙箱，VM 里的一切都按"子账号读得到"对待，防护放在 VM 外面。拿到 token 能做的事逐条处理如下：

- VM 收回后冒充它接入，收到下一个使用者的消息：不会发生。一台 VM 只分配一次，收回即销毁，同时作废这台 VM 的中转端凭据（见 4.1）。
- 冒充自己这台 VM 的中转端：管理端只把这个子账号自己的连接路由过来，碰不到别人。不处理。
- 伪造重新授权的链接，骗管理员授权：已分配的 VM 允许重新授权（比如登录失效后），这时链接来自子账号控制的 VM。授权仍由管理员在后台发起，管理端只显示 `claude.ai`、`claude.com` 下合格的授权链接；对已分配的 VM，后台在链接旁提示管理员确认授权页是自己打开的、登录的是这台 VM 的订阅账号。
- 把 token 带出 VM 使用：管理端的中转端入口单独监听，只对 VM 网络开放，不经 frp 暴露到公网（见第 6 节，P3b 实现）。

订阅凭据同样在 VM 里，属于 8.1，另行解决。

另：开发初始化脚本把 CA 私钥和中转端要用的 `ca.crt`、`agent.token` 写在同一个目录（`.dev/`）。部署开发 VM 时只拷中转端需要的文件，不要把整个目录拷进 VM：VM 按威胁模型不可信，拿到 CA 私钥就能伪造管理端证书。

### 8.5 用量统计不能全信中转端上报（已定，2026-12-23）

原计划由中转端从每轮的 `result` 消息取 usage 记录，再扫描 jsonl 对账（见 3.1 第 7 条）。中转端在 VM 里，子账号能拿到它的接入 token（见 8.4），可以伪造或少报用量。

改成管理端自己统计也不完整。对话经管理端明文转发，每轮 `result` 里的 usage 管理端看得到；但经 exec 跑的 `claude -p` 不经过会话事件，管理端看不到。claude-remote 起标题、查上下文用量、插问旁支问题都是这样跑的，子账号也能自己经 exec 跑 claude。

一台 VM 对应一个订阅，少报不会让用量超出订阅额度，只是报表不准。

结论（用户 2026-12-23）：报表以管理端统计的为准，来源是审计订阅收到的每轮 `result`，按子账号、VM、模型、日期统计。中转端扫 jsonl 上报的（`agent.usage`，含 exec 里跑的 claude）另列一栏，标题写明"VM 上报，含 exec 里跑的 claude，可能不准"。5 小时和每周额度只在后台的 VM 页显示。

## 9. 规格管理

项目用 OpenSpec（spec-driven）管理需求变更：`openspec/specs/` 放已生效的能力规格，`openspec/changes/` 放进行中的变更提案。本文是总体设计，具体到每个阶段的需求和任务走 OpenSpec 的变更流程（`/openspec-propose`）。
