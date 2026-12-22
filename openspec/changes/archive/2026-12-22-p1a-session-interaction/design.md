# Design

## Context

P0 的中转端会话做法如下（`agent/src/sessions.ts`，p0-relay-poc design.md 决策 8、9）：
- 每个会话一个用户消息队列、一次 `query()`、一个读循环；
- 固定 `permissionMode: 'bypassPermissions'`，`persistSession: false`；
- 会话 ID `sid` 由中转端随机生成，事件按 `sid` 编号，存在内存环形缓冲里；
- 状态只有 `idle`、`running`、`ended`；
- 控制指令只有中断，超时处理摘自 orca（`agent/src/sdk/control.ts`）。

管理端网关按方法名原样转发 RPC（`manager/src/router.ts`）。新方法加进协议包的 `METHODS` 以后，网关不用改。

claude-remote 实际怎样用控制通道，决定了本变更的范围：
- 回答审批、提问和计划确认，是往 stdin 写 `control_response`，`response` 就是 SDK 的 `PermissionResult`（`reference/claude-remote/src/main.js` 的 `answerAsk`、`answerPlan`、`answerPerm`）；
- 切模型走 `set_model`，切 effort 走 `apply_flag_settings` 的 `effortLevel`，停后台任务走 `stop_task`；
- 模型列表、上下文用量、起标题是经 exec 另起 `claude -p` 获取的，不走会话的控制通道。

空闲回收按 orca 的做法：
- 应用里的回收：`reference/orca/src/main/native-chat/agent-session-wire/termination/structured-agent-session-idle-sweep.ts`，默认时长在 `src/shared/native-chat/settings/native-chat-idle-stop.ts`；
- 没有客户端连着时的上限：`src/main/daemon/provider-relay/provider-relay-detached-cap.ts` 和 `provider-relay-idle-stop.ts`。

## Goals / Non-Goals

**Goals:**
- 中转端的会话能力够 P1c 替换 claude-remote 的 `runClaude` 和几个 `claude:*` 处理函数，使用端解析事件的代码基本不用改。
- 回收和接续对使用端透明：`sid` 和事件序号不变，回收只结束 claude 进程。
- 每项新行为都能用模拟 claude 在宿主机上测，端到端测试只用来确认真实 claude 和模拟一致。

**Non-Goals:**
- 不处理中转端重启后的会话恢复：重启后内存里的会话都没了，使用端用 `resume` 重新打开。
- 不做 SDK 的 `onUserDialog`：claude-remote 不处理 `request_user_dialog`。不提供这个回调时，SDK 不回答，由 CLI 按自己的期限采用默认行为。
- 不限制休眠会话的个数（见 Risks）。

## Decisions

### 1. `sid` 和 Claude 对话 ID 分开

- `sid` 仍由中转端随机生成，标识中转端里的一个会话对象和它的事件序列。
- `claudeSessionId` 是 Claude 自己的对话 ID：
  - 开新对话时，中转端生成一个 UUID，通过 SDK 的 `sessionId` 选项交给 claude；
  - 接上旧对话时，中转端把它作为 `resume` 选项交给 claude。
  
  SDK 文档写明，不带 `forkSession` 的 resume 会接着用原来的对话 ID，任务 1.3 在开发 VM 上确认。
- **接上而不是另起进程**：`session.open` 带 `resume` 时，先在未结束（`idle`、`running`、`dormant`）的会话里找 `claudeSessionId` 相同的那个。找到就返回它的 `sid` 和 `attached: true`，不启动进程，也忽略这次带的其他参数。两个进程同时写同一个会话记录文件会把它写坏。已结束的会话不挡：关闭后再 resume 会得到一个新的 `sid`。`resume` 按小写比较和交给 claude（claude 生成的对话 ID 都是小写），免得大小写不同的同一个 ID 另起一个进程。查完会话记录之后再找一次，查记录期间另一个 `open` 可能已经开出了这个对话。返回的 `claudeSessionId` 是 `resume` 的小写形式（用户确认，2026-12-22）。
- **关闭中的会话也挡**：会话关闭后对外立即是 `ended`，但旧进程最多还要 `closeTimeoutMs` 才退出。这期间以它的 `claudeSessionId` 再 `open`，中转端先等旧进程退出，再查会话记录、再找一次、再启动，不会同时有两个进程（统一审查第 1 轮功能-A1）。
- 备选：直接用 `claudeSessionId` 当 `sid`。不选，原因是中转端重启后，同一个 `sid` 会对应一条从 1 重新编号的事件序列。使用端手里的 `afterSeq` 可能小于新的最新序号，于是把新事件当成旧事件的接续，悄悄显示错乱。分开以后，重启后旧 `sid` 一律回 `NO_SUCH_SESSION`，使用端知道要重新打开。

### 2. claude 的会话记录写进磁盘

`persistSession` 改回 SDK 的默认值 `true`。resume 和 claude-remote 的历史记录都靠 `~/.claude/projects` 下的会话记录。P0 关掉它，是为了防止"VM 再分配后留给下一个人"；已定决策是 VM 只分配一次、收回即销毁，这条理由不再成立。

### 3. resume 之前先查会话记录

- 带 `resume` 打开时，先用 SDK 的 `getSessionInfo(resume, { dir: cwd })` 查这个工作目录下有没有这个对话的记录。没有就回 `NO_SUCH_CONVERSATION`，不启动 claude。错误信息不带路径。
- 这个查找做成 `SessionManager` 的可注入选项 `findConversation(id, cwd)`，默认用 SDK：
  - 宿主机上的场景测试注入一个只认得录制里那几个对话 ID 的假实现；
  - 默认实现由端到端测试用真实 claude 覆盖（任务 9.1）。
- 备选：不查，直接让 claude 带着 `resume` 启动，找不到时它自己报错退出。不选：使用端只能看到会话以 `claude_exited` 结束，分不清是对话不存在还是 claude 出了问题。

### 4. 会话状态和"有没有事在做"

```
           send                     result（且没有别的事）
  idle ------------> running ----------------------------> idle
   |                    |
   | 空闲满时长          | 只在等回答、没人订阅、满等待上限
   v                    v
 dormant <--------------+
   |
   | send：以 resume 启动新进程
   v
 running

 close、claude 意外退出：任何状态 --> ended（dormant 关闭时不需要结束进程）
```

- 状态：
  - `pendingTurns > 0` 为 `running`，和 P0 一样；
  - 没有 claude 进程、但会话对象还在的是 `dormant`；
  - 回收中的会话对外仍显示原来的状态，直到旧进程退出。
- 中转端为每个会话记录三类在做的事，回收规则按 session-idle-reclaim 的规格判断：
  - **轮次**：`pendingTurns`；
  - **待回答的请求**：决策 6 的登记表；
  - **后台任务**：最近一条 `system`/`background_tasks_changed` 消息里 `ambient` 不为 `true` 的任务。按 SDK 的说明，这是一个"水平信号"，每次用整条消息替换集合。claude 进程重新启动时清空，因为新进程不会主动报告当前集合。
- 活动时间：会话发布一条事件，或者收到对它的 `send`、`answer`、`setModel`、`setEffort`、`setPermissionMode`、`stopTask`、`interrupt` 时更新。只订阅不算活动，和 orca 的"independent of viewers"一致。
- 计时器：每个会话一个空闲计时器和一个无人值守计时器，都用 `unref`。
  - 空闲计时器在活动时间变化时重新安排，到点时再按当前状态判断一次，不满足条件就不动。
  - 无人值守的截止时间是"没有订阅者的起始时刻 + 等待上限"。起始时刻取最后一个订阅者离开的时刻；从来没有订阅者时，取会话打开、被接上或被唤醒的时刻（唤醒时待回答的请求已经清空，不重置的话新进程的第一个请求会立即被回收）；有过订阅者的，接上和唤醒都不改变起始时刻（统一审查第 1 轮功能-A4、第 2 轮功能-A2-3）。只在"有待回答的请求、没有后台任务、没有订阅者"时生效。已经过了截止时间的立即回收，和 orca 的 `ProviderRelayDetachedCap` 一样。
  - 订阅者数从 `SessionEvents` 取（实时订阅和补发中的都算），它在订阅者数变化时回调 `SessionManager`。
- 回收的步骤：
  1. 标记"回收中"，免得读循环结束时被当作 `claude_exited`；
  2. 无人值守的回收先作废待回答的请求，发出各自的 `moor_request_settled`（`cancelled`）；
  3. 结束队列，等进程退出，最多等 `closeTimeoutMs`，超时调用 `q.close()`，和 `closeSession` 相同；
  4. 发出 `moor_session_state`（`dormant`，`reason` 为 `idle` 或 `unattended`），清空后台任务集合；
  5. 状态转为 `dormant`。
- 回收进行中收到 `send`：消息照常进新队列，RPC 照常返回；等旧进程退出后，立即以 resume 启动新进程。不丢消息，也不会同时有两个进程。
- 回收和关闭的区别：关闭的会话进入 `ended`，按 P0 的规则最多保留 16 个；休眠的不算已结束，不受这个上限约束。

### 5. 休眠后接上，以及设置的保留

- 唤醒时新开一个队列和一次 `query()`，`options` 带 `resume: claudeSessionId`、`cwd`，以及会话当前的 `model`、`effort`、`permissionMode`。新读循环把事件发布到同一个 `SessionEvents`，序号接着编。
- 会话当前设置的来源：
  - 打开会话时的参数；
  - 成功的 `setModel`、`setEffort`、`setPermissionMode`；
  - claude 自己报告的权限模式：`system` 消息里的 `permissionMode` 字段，包括初始化和状态变化。例如批准计划时 `updatedPermissions` 带了 `setMode`，claude 就会报告新模式。
- 休眠时收到的 `setModel`、`setEffort`、`setPermissionMode` 只更新记录、返回 `{}`，不启动进程。和 orca 的 `keptModeOwed` 是同一个思路：设置先欠着，下次启动时带上。

### 6. 审批和提问：`canUseTool` 合成为事件，`session.answer` 回答

- 每个会话的 `query()` 都带 `canUseTool` 和 `allowDangerouslySkipPermissions: true`。带上后者，以后才能切到 `bypassPermissions`。中转端对任何工具都不自己回答，跳过审批由 claude 按权限模式自己处理。
- `canUseTool(toolName, input, opts)` 被调用时：
  1. 生成请求 ID（UUID，满足 `ID_PATTERN`）。不用 SDK 给的 ID：中转端要保证格式，而且请求 ID 在一个会话的多个进程之间不能重复。
  2. 登记待回答的请求：会话、原始 `input`、Promise 的 resolve、`opts.signal`。
  3. 发布事件：
     ```
     {"type":"control_request","request_id":"<请求 ID>",
      "request":{"subtype":"can_use_tool","tool_name":<toolName>,"input":<input>,
                 "tool_use_id":<opts.toolUseID>, "permission_suggestions":<opts.suggestions，有才带>,
                 "decision_reason":<有才带>, "blocked_path":<有才带>}}
     ```
     字段名和 claude stream-json 线上一致，claude-remote 的解析代码可以直接用。
- `session.answer({ sid, requestId, response })`：
  - `response` 严格校验：`behavior` 只能是 `allow` 或 `deny`；`updatedInput` 是对象；`updatedPermissions` 用 `failFastArray`，每项是带字符串 `type` 的对象，内容原样交给 SDK；`deny` 必须带字符串 `message`，`interrupt` 是布尔值。多余字段去掉。
  - `allow` 没给 `updatedInput` 时，中转端填上原始 `input`。
  - 中转端用这些字段构造 `PermissionResult` resolve 掉，登记表删掉这一项，发布 `{"type":"moor_request_settled","request_id":...,"outcome":"answered"}`，回 `{}`。
- 作废：发布 `outcome: "cancelled"`。
  - `opts.signal` 触发，即 claude 撤回请求，例如这一轮被中断；
  - 会话关闭；
  - claude 进程退出；
  - 无人值守回收。
  
  作废时 resolve 一个 `deny`。claude 撤回请求时 SDK 已不再需要它；关闭、claude 进程退出、无人值守回收时进程可能还活着，这几种作废的 `deny` 带 `interrupt: true`，让这一轮立即停下，免得 claude 把它当作用户拒绝了这次调用、在没人看着时换别的工具继续做（统一审查第 1 轮功能-A3，用户确认，2026-12-22）。
- 合成的 `control_request` 发布时被换成 `moor_event_omitted`（`input` 超过深度或帧上限）：使用端看不到请求 ID、没法回答，中转端立即按上面的方式作废它，记一条不带参数的警告（统一审查第 1 轮安全-4）。
- 会话关闭中或回收中（已经作废了待回答的请求、正在等旧进程退出）claude 又发来审批请求：不登记、不发事件，直接交给 claude 带 `interrupt: true` 的 `deny`，记一条不带参数的警告。否则对外已经是 `ended` 的会话上还挂着一个能被批准的请求（统一审查第 2 轮安全2-5）。登记表保证每个请求只结束一次：先删登记、再发事件。所以后到的回答、重复的作废，都找不到它。
- 日志只记 `sid`、请求 ID、工具名和结果，不记 `input` 和回答内容，里面可能有命令和文件内容。
- 备选：为允许、拒绝、回答提问、批准计划各设一个方法。不选：claude-remote 已经按 `PermissionResult` 构造回答，原样传更省事，也不会因为方法各管一部分而漏掉字段。

### 7. 控制指令

| 方法 | 交给 SDK | 休眠时 |
|---|---|---|
| `session.setModel({sid, model?})` | `q.setModel(model)`，不带 `model` 表示恢复默认 | 只更新记录 |
| `session.setEffort({sid, effort})` | `q.applyFlagSettings({ effortLevel })`，`effort` 为 `low`、`medium`、`high`、`xhigh`、`max` 或 `null` | 只更新记录 |
| `session.setPermissionMode({sid, mode})` | `q.setPermissionMode(mode)` | 只更新记录 |
| `session.stopTask({sid, taskId})` | `q.stopTask(taskId)` | `CONTROL_FAILED`，`reason: "no_process"` |

- 超时用 `runClaudeControl`，默认 30 秒，可配置为 `controlTimeoutMs`，测试里调小。
- 指令在途时会话被回收（`q.close()` 让在途请求失败）：按休眠处理，前三个只记下设置、回 `{}`，`stopTask` 回 `no_process`；只有会话已关闭或结束时才回 `SESSION_ENDED`（统一审查第 1 轮功能-A2）。这只针对"没等到 claude 的回答"（请求因 query 关闭而失败，或超时）；回收途中收到的是 claude 的拒绝时，照常回 `CONTROL_FAILED`（`rejected`），不记设置（统一审查第 2 轮功能-A2-1）。回收途中 claude 进程异常退出（崩溃、被信号结束）让在途请求失败的，SDK 的错误不属于上面两种，也按 `rejected` 报：只在回收恰好碰上崩溃时出现，使用端重试即可，不靠 SDK 错误的措辞去区分（统一审查第 3 轮功能-A3-1）。
- 错误映射：
  - 超时：`CONTROL_FAILED`，`data: {reason:"timeout"}`；
  - claude 拒绝（SDK 抛出其他错误）：`CONTROL_FAILED`，`data: {reason:"rejected"}`；
  - 调用期间会话结束（`isClaudeQueryClosed` 或已 `ended`）：`SESSION_ENDED`。
  
  `message` 是固定文字，不带 claude 返回的原文，免得把路径之类带进错误响应。
- `effort` 只开放 `effortLevel` 这一个键，不把 `applyFlagSettings` 整个暴露出去。
- 成功的设置更新会话记录（决策 5）。

### 8. 协议的增量

- `session.open` 的参数增加 `resume`（UUID）、`permissionMode`（`default`、`acceptEdits`、`bypassPermissions`、`plan`、`dontAsk`、`auto`）、`effort`。结果为 `{ sid, claudeSessionId, attached }`。
- 不带 `permissionMode` 时，中转端显式把 `permissionMode: 'auto'` 交给 SDK。SDK 在没有这个选项时不一定用 `auto`：任务 1.3 实测，开发 VM 上不传时 claude 以 `default` 启动，显式传 `auto` 才是 `auto`（用户确认默认用 `auto`，2026-12-21）。
- 新方法：`session.answer`、`session.setModel`、`session.setEffort`、`session.setPermissionMode`、`session.stopTask`，结果都是 `{}`。
  - `model` 用 P0 的 `safeText`；
  - `taskId` 是非空、不含 NUL、最长 256 个字符的字符串；
  - `requestId` 用 `idSchema`。
- `session.list` 的每一项增加 `claudeSessionId` 和 `pending`（待回答的请求数）。`SessionState` 增加 `dormant`。
- `SessionStateEvent` 的 `state` 增加 `dormant`。`reason` 在 `ended` 时为 `closed` 或 `claude_exited`，在 `dormant` 时为 `idle` 或 `unattended`。
- 新事件：`control_request`（决策 6）、`moor_request_settled`。
- 新错误码：`NO_SUCH_CONVERSATION`、`NO_SUCH_REQUEST`、`CONTROL_FAILED`。

### 9. 配置

中转端配置文件增加：

```
"reclaim": { "idleMs": 1800000, "unattendedMs": 86400000 }
```

- 两项都可以省略，省略时取上面的默认值；
- 取值为 0 到 2^31-1 的整数，0 表示永不（和管理端的 `MAX_TIMER_MS` 同一个上限）；
- 不合法时中转端启动失败，错误信息只写字段路径。

`AgentOptions` 对应增加 `reclaim` 和 `controlTimeoutMs`，供测试注入。P2 以后由管理员在后台修改。

### 10. 命令行客户端

在 `packages/cli/src/main.ts` 的文件头约定里补充，具体输出格式也写在那里，场景测试按它判断：
- **参数**：`chat` 增加 `--resume <对话 ID>`、`--permission-mode <模式>`、`--effort <级别>`。
- **会话提示**：开好或接上会话后，提示 `moor: session <sid> conversation <claudeSessionId>`，接上已有会话时末尾加 ` (attached)`。
- **待回答的请求**：在标准错误打印，每个请求一段，按收到的顺序排队。队首请求的提示打印之后输入的下一行就是它的回答；提示打印之前已经输入、还在排队的行仍作为普通消息，排在后面发送，免得用户没看到的请求被预先输入的内容回答（统一审查第 1 轮安全-1、功能-C4，用户确认，2026-12-22）。第一次打印队首请求的提示时如果有这样的行，先打印一行 `moor: <N> earlier line(s) will be handled after this request, not as its answer`，让用户知道它们没被当作回答、之后才处理（统一审查第 2 轮安全2-3，用户确认，2026-12-22；措辞按第 3 轮安全3-3、功能-C3-3 改，因为其中的控制指令行不作为消息发出，用户确认，2026-12-22）。重问和下一题不再打印这行：
  - **审批**：先打印 `moor: allow <工具名>? [y/n]`，再完整打印参数的 JSON（缩进格式，每行缩进两格，免得某一行伪造成 `moor:` 提示），最后再打印一次 `moor: allow <工具名>? [y/n]`。不截短：用户要看全才能决定（统一审查第 1 轮安全-2，用户确认，2026-12-22）。末尾的那行和下面「等回答时的输出」一起保证最后看到的提示一定是真的：字符串里的长串空白能借终端的自动折行让伪造的内容顶格出现，前面再填几屏还能把开头的真提示推出屏幕；所以 JSON 字符串里连续超过 8 个的空白字符也写成 `\uXXXX` 转义（统一审查第 2 轮安全2-1，用户确认，2026-12-22）；显示成空白或几乎看不见的盲文空白 U+2800、组合符号（Unicode 类别 M）和未分配的码位（Cn，不少终端缺字形时显示成空白）也算在这串里，免得夹在空白中间把串断开（第 3 轮安全3-2、功能-C3-1；Cn 按第 4 轮安全4-1 补，用户确认，2026-12-22）。私用区（Co）不算：Nerd Font 等图标字体的图标在那里，是看得见的。输入 `y` 允许，`n` 拒绝，拒绝的 `message` 为 `denied by user`。
  - **计划**：先打印计划正文，再打印 `moor: approve plan? [y/n]`。输入 `y` 允许，`n` 拒绝，拒绝的 `message` 为 `plan rejected by user`。
  - **提问**：逐题打印题目和编号后的选项。每题读一行：输入编号就选对应选项的 `label`，多选题用逗号分隔几个编号，其他内容当作自己写的回答。全部题目读完后，以 `{...input, answers: {题目: 回答}}` 允许（`updatedInput` 替换原参数，不带原来的 `questions` 时 claude 拿不到题目）。
  - **在别处结束**：收到队首或队中请求的 `moor_request_settled` 时，提示 `moor: request <ID> settled elsewhere`，把它移出队列。
  - **等回答时的输出**：claude 的回复文字是顶格输出的，被注入的 claude 可以让不需要审批的子代理在提示之后输出一段格式一样的假提示。所以队首请求的提示打印之后，到读到用户的有效回答（不等 `session.answer` 返回；回答失败放回队首时重新打印提示、重新开始存）、请求在别处结束、会话休眠或结束、客户端退出之前，回复文字先存着不写出，之后一次写出，写在下一个提示之前。存着的超过 256 KiB（按 UTF-16 码元计）时只留开头和末尾各一半，写出时在两段中间提示 `moor: <N> characters of output omitted while waiting for an answer`（统一审查第 3 轮安全3-1，用户确认，2026-12-22；时机的措辞按第 4 轮安全4-3、功能4-5 改准）。
- **显示内容的过滤**：请求里的内容（工具名、参数、计划、题目和选项）来自 claude，可能被提示注入。在 P0 的「终端输出的过滤」之上，写进 `moor:` 提示行的还去掉不可见的字符：格式字符（Unicode 类别 Cf，含双向控制字符 U+061C、U+200E、U+200F、U+202A–U+202E、U+2066–U+2069，零宽字符 U+200B–U+200D、U+FEFF，U+2060–U+2064、软连字符 U+00AD、标签字符 U+E0000–U+E007F）、行、段分隔符（Zl、Zp，即 U+2028、U+2029）、其他默认可忽略的字符（Default_Ignorable_Code_Point，如 U+034F、U+180E、变体选择符 U+FE00–U+FE0F）和显示成空白的韩文填充符（U+115F、U+1160、U+3164、U+FFA0）；多行的正文（计划、回复文字）去掉双向控制字符，免得把显示的内容倒过来排，让用户看到的和实际批准的不一样，其余的在正文里保留（零宽连接符、变体选择符是组合 emoji 的一部分）。审批参数的 JSON 不去掉这些字符，而是和 DEL、C1 控制字符一样写成 `\uXXXX` 转义，让用户看得见参数里藏了什么（统一审查第 1 轮安全-3；第 2 轮安全2-2 按类别扩大，用户确认，2026-12-22）。
- **控制指令行**：`:model <模型>`、`:effort <级别>`、`:mode <模式>`、`:stop <任务 ID>`。
  - 成功打印 `moor: ok`，失败打印 `moor: <错误码>`，客户端不退出；
  - 以 `::` 开头的行，去掉一个冒号后当作普通消息发送。
- **休眠提示**：收到 `dormant` 事件时提示 `moor: session dormant (<reason>)`。
- **`sessions` 子命令**：每行输出 `sid`、状态、`lastSeq`、`claudeSessionId`、`pending`。

### 11. 新的测试手段

- **录制**：`scripts/sdk-spike.ts` 增加下列场景，在开发 VM 里用 VM 自己的 Claude 登录录制（需用户），模型 `haiku`，SDK 0.3.330，claude 2.1.330：

  | 录制 | 内容 |
  |---|---|
  | `perm-allow` | `default` 模式，让 claude 跑一条 Bash，允许 |
  | `perm-deny` | 同上，拒绝 |
  | `perm-interrupt` | 同上，等到审批请求后中断 |
  | `ask-question` | 让 claude 用 AskUserQuestion 问一个两选一的问题，回答其中一个 |
  | `plan-approve` | `plan` 模式，claude 写完计划后用 ExitPlanMode 请求批准，以 `setMode: acceptEdits` 批准 |
  | `controls` | 依次 `setModel`、`applyFlagSettings({effortLevel})`、`setPermissionMode`，再发一轮 |
  | `controls-reject` | 一轮之后 `setModel` 一个不存在的模型，取得 claude 拒绝控制指令的格式，再发一轮 |
  | `background-stop` | 让 claude 用后台方式跑 `sleep 600`，先停一个不存在的任务 ID（claude 2.1.330 回成功，见下），再停真的那个 |
  | `resume-1`、`resume-2` | 第一个进程跑一轮后关闭，第二个进程用 resume 接上再跑一轮 |
  | `auto-default` | 显式传 `permissionMode: 'auto'`（中转端不带权限模式时的做法，决策 8），跑一条 Bash |
  | `bypass-check` | 只为确认下面第二件事，不进回放：`bypassPermissions` 下用 AskUserQuestion，再切到 `plan` 用 ExitPlanMode |

  录完按 P0 决策 15 的两层规则脱敏后提交。录制时顺带确认下面几件事，结果写进 `packages/test-kit/recordings/README.md`：
  - `auto` 模式能用；
  - AskUserQuestion 和 ExitPlanMode 在 `bypassPermissions` 下仍会调用 `canUseTool`；
  - 中断会触发待回答请求的 `signal`；
  - resume 后初始化消息的 `session_id` 不变；
  - 会发出 `background_tasks_changed`。
  
  和本设计不一致的，先改设计和规格，再继续（按 `CLAUDE.md`「设计变更」）。
- **回放扩展**（test-kit 的 `replay.ts`）：
  - `createReplaySpawnSequence(scripts)`：第 n 次启动用第 n 份录制。启动次数超出时记错误，并让这个假进程以 1 退出，测试会明确失败。返回的对象带 `spawns` 数组，记录每次启动的 `args`，测试据此断言 `--resume`、`--session-id`、`--permission-mode`、`--model` 的值。
  - 会话 ID 替换：录制里的会话 ID（脱敏后是占位 UUID），在吐出时换成这次启动参数里 `--session-id` 或 `--resume` 的值。这样中转端生成的 `claudeSessionId` 和事件里的 `session_id` 一致。
  - 审批回答核对：SDK 写入的 `control_response` 回答的是录制里的 `can_use_tool` 请求时，比对 `response.response.behavior` 和录制是否相同，不同就记错误、以 1 退出。
  - `inputMessages`：按顺序记下 SDK 写入的每一行（解析后的对象；P0 的 `inputs` 仍是原始行），测试据此断言回答里的 `answers`、`updatedPermissions`，以及 `set_model` 的模型名。
  - 启动参数的形式：SDK 0.3.330 写成 `--session-id=<ID>`、`--resume=<ID>`、`--permission-mode=<模式>`、`--model=<模型>`，回放和测试按 `--name=<值>` 和 `--name <值>` 两种都认。
  - 故障脚本可以把 `control_response` 换成 `controls-reject` 里录到的拒绝格式，或者在它之前加延迟。依据写在脚本文件头。用于"claude 拒绝"和"超时"的场景。
- **时长**：测试把 `reclaim.idleMs`、`reclaim.unattendedMs`、`controlTimeoutMs` 设成几十到几百毫秒，不用假时钟，因为 SDK 内部用真实计时器。断言只用下限（"不早于"），等待用足够长的超时，不对上限做紧的断言，免得时好时坏。
- **会话记录查找**：场景测试注入 `findConversation`（决策 3）。
- **端到端**：在 P0 的端到端测试上补几项，用开发 VM 里的真实 claude：
  - 空闲回收后接上：中转端配置把 `idleMs` 调小；
  - `default` 模式下允许一次 Bash；
  - 回答一次 AskUserQuestion；
  - 切模型；
  - resume 一个不存在的对话，得到 `NO_SUCH_CONVERSATION`。

### 12. 跟变更一起改的总体设计

`docs/architecture.md`：
- 3.2 的回收规则改成决策 4 的做法；
- 3.3 删掉"同时追加写到磁盘的事件日志"，P1a 的 RPC 方法列进去；
- 3.1 第 5 条注明 P1a 只做 `canUseTool`；
- 8.3 的"同时进行的会话数没有上限"改为"不设上限，靠空闲回收"。

单独提交（任务 1.1）。

## Risks / Trade-offs

- [`auto` 模式在开发 VM 的订阅上不可用，或被策略拒绝] → 任务 1.3 已确认：显式传 `auto` 能用，不传时 claude 用 `default`。用户确认默认显式传 `auto`（2026-12-21）。
- [claude 不校验 `stop_task` 的任务 ID：任务 1.3 实测，claude 2.1.330 对不存在的任务 ID 也回成功] → 中转端原样转达，回 `{}`，不按自己记下的后台任务集合拦截（集合里不一定有前台任务和子代理任务，会误拦）。使用端看不到任务结束通知就知道没停到。用户确认按 claude 的实际行为改规格（2026-12-21）。
- [中断不触发待回答请求的 `signal`，请求一直挂着] → 任务 1.3 确认。如果不触发，改为在 `session.interrupt` 成功后作废这个会话主线程的待回答请求（没有 `agent_id` 的那些），先改设计再实现。
- [休眠的会话一直留在内存里：每个会话的事件缓冲最多 1 万条，个数不设上限] → 本变更接受。可以参照"已结束的会话最多保留 16 个"，对休眠的会话设上限，释放后使用端用 `resume` 重新打开。和 `docs/architecture.md` 8.3 一起，在有多个使用端之后再定。
- [中转端重启后休眠的会话全部丢失] → 使用端拿到 `NO_SUCH_SESSION` 后用 `claudeSessionId` 重新打开。会话记录在磁盘上，上下文不丢。
- [回放只能核对回答是允许还是拒绝，核对不到 claude 对回答内容的反应] → 回答内容用 `inputMessages` 断言是否按原样交给了 SDK；claude 的反应由端到端测试确认。
- [计时相关的测试在慢机器上时好时坏] → 只断言下限，等待留足余量；时好时坏的按 `docs/review-and-testing.md` 当作失败处理，不加重试。
- [无人值守的截止时间从最后一个订阅者离开时算，用户离开超过上限后才出现的请求会被立即回收] → 照搬 orca 的做法。用户回来后看到 `unattended` 的休眠事件，再发一条消息就能接着做。

## Migration Plan

只影响开发环境：P0 的命令行客户端不带 `--permission-mode` 时，默认模式从跳过审批变成 `auto`。中转端配置的新字段都可以省略。回退的办法是丢弃 `change/p1a-session-interaction` 分支。
