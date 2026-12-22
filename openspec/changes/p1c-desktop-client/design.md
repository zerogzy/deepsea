# Design

## Context

动机见 proposal.md 的 Why。和设计有关的现状：

- **claude-remote（9a6ab65）**：Electron 应用，纯 JS，约 1.95 万行。
  - 主进程 `src/main.js` 有 2187 行，其中 `runClaude` 每轮起一个 claude 进程，把 stream-json 翻译成自定义事件 `{sessionId, ev}` 发给渲染层。ev 的类型有 text、thinkdelta、tool、tool_result、task、ask、plan、perm、init、tokens、usage、result、files、stopped、error、end 等。一轮结束以 `end` 为准：`result` 之后安静 15 秒，没有待回答的请求、也没有在跑的任务，才关 stdin，进程退出时发 `end`。
  - 渲染层 `src/renderer/app.js` 有 3698 行，经 `src/preload.js` 暴露的 `window.api` 和主进程通信。
  - 远端操作经 `src/ssh.js` 的 `Remote` 类，大量功能靠在服务器上跑 python3 脚本完成（历史对话、能力列表、任务输出等）。
  - 没有界面自动化测试；`CR_USERDATA` 可以改数据目录。
- **中转端**：
  - `agent/src/sessions.ts` 用 `turns` 计数判断轮次：`send` 加一，`result` 减一。实测一轮进行中再发的消息会被 claude 合进同一轮，只有一个 `result`，计数从此卡在 1。
  - `query()` 没有传 `systemPrompt`，SDK 因此发出空的自定义系统提示；初始化请求里是 `systemPrompt: [""]`。
- **实测结论**：2026-12-22 在开发 VM 上用 haiku、SDK 0.3.330、claude 2.1.330 测了四批，探测脚本不进仓库。
  - 后台任务在一轮的 `result` 之后完成时，claude 自己开新的一轮，事件依次是：`task_updated` → `task_notification` → `background_tasks_changed []` → `system/init` → … → `result`。
  - 分叉：`resume` + `resumeSessionAt` + `forkSession` + `sessionId=<新 UUID>` 可用。初始化消息的 `session_id` 等于指定的新 ID，原记录不变。
  - 禁用 MCP：`disallowedTools` 里的 `mcp__<服务器>` 把这台服务器的工具从 `init.tools` 里去掉，按服务器名精确匹配。禁 `pre` 不影响 `pre_x`、`pre-y`。服务器仍显示已连接。
  - 服务器名规范化：字母、数字、`_`、`-` 以外的字符都换成 `_`。例如 `moor other.x` → `moor_other_x`，`plug:a b` → `plug_a_b`，`pre-y` 不变。
  - 禁用 Skill：`disallowedTools` 里的 `Skill(x)`，调用 x 时被权限规则拦下。
  - 思考：`thinking: {type:'adaptive', display:'summarized'}` 才有思考文本。
  - 中断只停前台，后台任务要另外用 `stopTask` 停。
  - SDK 的编码：
    - `thinking` 变成启动参数 `--thinking=adaptive`、`--thinking-display=summarized`；
    - `settingSources` 变成 `--setting-sources=a,b,c`；
    - `disallowedTools` 变成 `--disallowedTools=a,b`；
    - 分叉变成 `--resume`、`--resume-session-at`、`--fork-session`、`--session-id`；
    - preset 系统提示时，初始化请求不带 `systemPrompt`，`append` 放在 `appendSystemPrompt`。
  - `claude mcp add-json <名字> -` 从 stdin 读配置。

## Goals / Non-Goals

**Goals：**
- 渲染层基本不动，改动集中在主进程：`window.api` 的形状保持，原来写 stdin 的地方改发会话指令。
- 中转端的新行为都能在宿主机用回放测到；界面行为用 Playwright 在宿主机测到。
- 关掉应用不影响 VM 里的对话。

**Non-Goals：**
- 不重写渲染层、不换框架，也不把渲染层改成 TypeScript。
- 不做 Mac 的构建和测试，Mac 专有代码（`haptic.js`、签名等）保留不动。
- 不改命令行客户端的行为，只改断言了旧协议形状的测试。
- 不做子账号登录、VM 选择、票据刷新（P2）。

## Decisions

### 1. 导入方式和目录

- 第一个提交把 claude-remote 9a6ab65 的以下部分原样拷进 `client/`：`src/`、`build/`、`scripts/`、`assets/`、`package.json`、`LICENSE`、`CHANGELOG.md`。
  - 提交说明写明来源仓库和 commit。
  - 不拷 `android/`、`ios/`、`mobile/`、`relay/`、`vpn/`、`watch/`、`tools/`、`docs/`、`package-lock.json`、README 和 DONATE。
- 同一个提交在 `THIRD_PARTY_NOTICES` 登记 claude-remote：仓库、commit、MIT 版权声明。`client/LICENSE` 保留原文。
- 之后的改动都是小步提交，方便和上游对比。

### 2. 工程

- **工作区**：`client/` 加进 `pnpm-workspace.yaml`，包名 `@moor/client`，Electron 用 44.7.x 的最新补丁版本。
  - 依赖：`dompurify`、`marked`、`@moor/client-core`（`workspace:*`）。
  - 删掉 `ssh2`、`electron-updater`、`uiohook-napi`（快速输入的全局快捷键用它）。
  - 开发依赖：`electron`、`electron-builder`、`resedit`、`esbuild`、`playwright`，都固定版本。
  - `pnpm-workspace.yaml` 里放行 `electron` 和 `esbuild` 的构建脚本。
  - 开发 VM 上 `pnpm install` 时设 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`：`test:vm` 的远端脚本里设，VM 上不跑界面测试。
- **打包**：主进程和 preload 用 esbuild 各打成一个 CJS 文件，放在 `client/out/main.js`、`client/out/preload.js`。
  - `electron` 标为 external；`ws` 的可选原生依赖 `bufferutil`、`utf-8-validate` 也标为 external。
  - 渲染层仍是 `src/renderer/` 下的静态文件，不打包。
  - `package.json` 的 `main` 指向 `out/main.js`，删掉 `src/boot.js`（它从数据目录加载 asar，是自动更新用的）。
- **新模块**：用 TypeScript 写，放在 `client/src/main/`，例如 `agent-remote.ts`、`session-bridge.ts`、`auth-store.ts`、`upload-allowlist.ts`。
  - 原有的 `main.js` 等保持 JS，用 `require` 引用新模块，esbuild 一起打包。
  - 根 `tsconfig.json` 加上 `client/src/main/**/*.ts` 和 `client/test/**/*.ts`，`pnpm typecheck` 一起检查。
- **命令**：
  - `pnpm --filter @moor/client build`：打包主进程和 preload；
  - `start`：build 之后 `electron .`；
  - `dist`：build 之后 `electron-builder --win zip --x64`。
- **主进程测试**：新模块的单元测试放在 `client/test/` 下，写成 `*.test.ts`，在宿主机跑。

### 3. 连接和登录

- 登录页填三样：网关地址（必须 `wss://` 开头）、客户端 token、CA 证书文件（可选，用文件选择框选）。
- 连接用 client-core 的 `createClient`，CA 作为 `ca` 传入。TLS 证书校验 MUST NOT 关闭。
- 错误映射：
  - 握手被拒绝（`auth_failed`）→ 提示"token 不对"；
  - TLS 校验错误 → 提示"证书校验失败"；
  - 网关报告中转端离线 → 提示"VM 离线"。
- 保存，由 `auth-store.ts` 负责：
  - 文件是数据目录下的 `auth.json`，存网关地址、CA 证书 PEM，以及 `safeStorage.encryptString(token)` 的 base64；
  - `safeStorage.isEncryptionAvailable()` 为 `false` 时不存 token 字段；
  - 写文件后 `chmodSync(0o600)`（Windows 上无害）；
  - 退出登录时删掉 token 字段并断开连接；
  - 自动连接被拒绝时同样删掉 token，回到登录页。
- token 不进日志：主进程记日志的地方统一过一层脱敏，把已知 token 的原文替换掉（lessons「脱敏先按已知的真实秘密精确替换」）。连接错误的文字也走这层。

### 4. agent-remote：替换 SSH

- `agent-remote.ts` 导出和 `ssh.js` 的 `Remote` 同名同参的方法，底层走 RPC：
  - `ensure` → 等连接；
  - `exec` → `exec`；`execStream` → `exec.stream`；
  - `list` → `fs.list`；`stat` → `fs.stat`；`upload` → `fs.upload`；`download` → `fs.download`；
  - `mkdirp` → `fs.mkdir` 带 `recursive`；`rename` → `fs.rename`；`remove` → `fs.remove`；
  - `walk` → 递归 `fs.list`；`resolve` → `fs.realpath`；
  - `homeDir`：第一次用 `fs.realpath('.')` 取得，之后缓存；
  - `toShell`：照原样，VM 是 Linux。
- 原来直接调 `remote.sftp()` 的几处改调上面的方法。
- `exec` 返回值适配成原来的 `{out, err, code}`：
  - exec 结果的 `exitCode` 为 `null`（被信号结束）时，`code` 记为 `-1`；
  - `truncated` 为真时，在 `err` 末尾加一行说明。
- 下载到本地之前，用 client-core 的 `isUsableLocalName` 检查文件名，不能用就提示改名、不写文件。
- `servers.js` 改成只有一台 VM，原来的全局函数名保留，返回固定的这一台；没有服务器列表、添加、切换的界面。
  - 渲染层原来对这些函数的无保护调用，在 claude-remote 报告第 3.17 节列了行号，都能继续工作。
- 命令前缀沿用 claude-remote 的 `export PATH="$HOME/.local/bin:$PATH"`，再加上 `$HOME/.npm-global/bin`（开发 VM 上 claude 的位置）。不再读 `~/.claude-env`。

### 5. 会话桥接（session-bridge.ts）

**事件来源**
- 保留 `runClaude` 里"stream-json 消息 → 自定义 ev"的翻译，输入换成订阅收到的会话事件 `msg`。
- SDK 的消息和 stream-json 的行形状相同；中转端合成的 `control_request` 和 claude 线上的审批请求格式一致，原来的 ask/plan/perm 翻译直接可用。

**新增的 ev**
- `turn`：一轮不是这个窗口发起的。claude 自己开的一轮，或者接回时会话正在进行，都发这个。渲染层收到后像自己发起时那样建立 `live[sid]`。
- `settled {requestId, outcome}`：来自 `moor_request_settled`。渲染层收起卡片；不是本窗口回答的标"已在别处回答"，作废的标"已作废"。
- `notice {kind}`：
  - `kind` 为 `omitted`：来自 `moor_event_omitted`，显示"有一条消息太大没有显示"；
  - `kind` 为 `gap`：来自订阅的 `onGap` 或 `subscription_lost`，显示"有一段输出没收到"。

**一轮结束（合成 `end`）**
- 桥接记着每个对话的三样状态：是否在一轮中（看 `system/init` 和 `result`）、待回答的请求（看 `control_request` 和 `moor_request_settled`）、在跑的后台任务（看 `background_tasks_changed`）。
- 收到 `result` 后，待回答的请求和后台任务都为空时开始计时；期间每来一条事件就重新计时；满 3 秒发 `end`。
- 计时期间看到 `system/init`，就取消计时，这一轮接着算。
- `end` 之后又看到 `system/init`，就先发 `turn`。
- 不沿用 claude-remote 的 15 秒：那是为了关 stdin、等进程退出留的余量。这里请求和任务的状态都能从事件里精确知道，3 秒只用来避免界面闪动。

**指令映射**
- `claude:run`：对话在中转端没有可用的会话（从没开过、已结束、`session.list` 里没有）时，先 `session.open`，参数如下：
  - 新对话带所选设置、附加说明和禁用列表；
  - 接上带 `resume` 和本机记下的同一份附加说明、禁用列表；
  - 分叉带 `resume` 和 `forkAt`。

  然后 `subscribe(afterSeq=0)`，订阅成功后再 `session.send`。已有可用会话的直接 `session.send`。
- 其他指令：
  - `claude:input`（回复中追加）→ `session.send`；
  - `setModel` → `session.setModel`；`setEffort` → `session.setEffort`；
  - 权限模式和计划模式开关 → `session.setPermissionMode`；
  - 停止 → `session.interrupt` 带 `stopTasks: true`，返回后发 `stopped`；
  - `tasks:stop` → `session.stopTask`；`tasks:output` 仍用 exec 读输出文件。
- 卡片回答 → `session.answer`，`response` 的写法照 claude-remote 原来写进 stdin 的 `control_response.response`：
  - 提问：选了选项是 `allow`，`updatedInput` 为原参数加 `answers`；跳过是 `deny`；
  - 计划：批准是 `allow`，`updatedPermissions` 为 `setMode`，模式取这个对话的基础权限模式（自动 → `auto`、默认 → `default`、全部放行 → `bypassPermissions`）；打回是 `deny`，`message` 带意见；
  - 其他工具：总是允许时，按原来的 `alwaysRule` 生成 `addRules` 规则。
- `/fork` 和 `/subtask` 用最近一条回复的 `uuid` 作 `forkAt`，和"从这里分叉"走同一条路。

**本机记录**
- 每个对话在原来的字段之外，再存：中转端的 `sid`、`claudeSessionId`、`lastSeq`，以及开对话时用的附加说明、`disabledSkills`、`disabledMcpServers`。
- `lastSeq` 随事件更新，写盘沿用原来的 `write-queue.js`，节流写入。
- 思考文字不存盘，沿用 claude-remote 的做法。

**启动和接回**
1. 连接成功后调 `session.list`。
2. 对本机每个记着 `sid` 的对话：
   - 列表里有这个 `sid` 且未结束的，用 `lastSeq` 订阅；
   - 状态为 `running`，或 `pending > 0`，或 `backgroundTasks > 0` 的，发 `turn`；
   - `pending > 0` 的再调 `session.pendingRequests`，给每个请求发卡片，按 `request_id` 和事件流里补发来的去重；
   - 列表里没有这个 `sid` 或已结束的，清掉 `sid`，下次发消息按上面的规则重新开。
3. 重连后由 client-core 自动续订和补发，桥接只处理 `onGap`。

**缺口和重建**
- 收到缺口时，先发 `notice gap`，并给这个对话做标记。
- 这一轮 `end` 时，用原来的 `history.loadSession`（exec python 读 VM 上的会话记录）重建这个对话的消息，替换本机的显示，然后清掉标记。

**退出不停会话**
- 改掉 `window-all-closed` 和退出流程里停掉所有 run 的逻辑。退出时只断开连接，不发 `interrupt`、`close`。
- 删除对话时：先 `session.close`（会话不存在就跳过），再删本机记录。

### 6. 中转端的改动

**参数校验**放在 protocol 的 schema 里：
- `appendSystemPrompt`：字符串，不含 NUL，按 UTF-8 不超过 `MAX_APPEND_SYSTEM_PROMPT_BYTES = 32768`；
- `disabledSkills`、`disabledMcpServers`：用 `failFastArray`，最多 `MAX_DISABLED_ENTRIES = 256` 项；
  - Skill 名匹配 `^[A-Za-z0-9][A-Za-z0-9._:-]*$`，最长 128；
  - MCP 服务器名最长 128，不含控制字符（U+0000–U+001F、U+007F）；
- `forkAt`：UUID，只能和 `resume` 一起出现；
- `stopTasks`：布尔值。

MCP 名的规范化 `normalizeMcpServerName` 放在 protocol，中转端用：
- 先把 `[^A-Za-z0-9_-]` 都换成 `_`；
- 结果以 `_` 开头或结尾、或含 `__`，都判 `BAD_REQUEST`：`__` 会被 claude 当成服务器名和工具名之间的分隔。

**SessionSettings 加三个字段**：
- `appendSystemPrompt?`；
- `disallowedTools: string[]`：开会话时算好，`Skill(<名>)` 在前，`mcp__<名>` 在后；
- `fork?: {from, at}`。

**startRun 每次都传**：
- `systemPrompt: {type:'preset', preset:'claude_code', ...(append ? {append} : {})}`；
  - 不传 `snapshot`，跟随 claude 自己的默认，和命令行行为一致；
  - 每次启动带的都是同一份附加说明，snapshot 开不开都不影响结果；
- `settingSources: ['user','project','local']`：按 lessons，想要的默认值显式传；
- `thinking: {type:'adaptive', display:'summarized'}`；
- `disallowedTools`：只在非空时传。

**分叉**
- `openNew` 里查两样：`findConversation(resume, cwd)`，再查新的注入点 `findMessage(resume, forkAt, cwd)`。
  - `findMessage` 的默认实现是 SDK 的 `getSessionMessages(resume, {dir: cwd})` 里找 `uuid`；
  - 宿主机测试注入假实现。
- 任一查不到，都返回 `NO_SUCH_CONVERSATION`，错误信息里没有路径。
- 带 `forkAt` 时，不调 `liveByConversation` 接到已有会话，也不等原对话关闭中的进程：分叉不写原记录。
- 新对话 ID 由中转端 `randomUUID()` 生成。
- `conversationStarted` 为 `false` 且有 `fork` 时，启动参数用 `{resume: from, resumeSessionAt: at, forkSession: true, sessionId: 新 ID}`；为 `true` 时用 `{resume: 新 ID}`。
- 回收时多一步：旧进程退出后、启动新进程之前，如果 `conversationStarted` 为 `false` 且有 `fork`，就用 `findConversation(新 ID, cwd)` 看 claude 有没有已经写下新对话的记录。有就把 `conversationStarted` 置为 `true`，避免第二次用同一个 `--session-id` 分叉。回收本来就是异步的，这一步不影响 `send` 的同步返回。

**轮次判定**
- `ClaudeRun.turns` 改成布尔值 `inTurn`：
  - `send` 时置为 `true`；
  - 观察到 `system/init` 时置为 `true`；
  - 观察到 `result` 时置为 `false`。
- `pendingTurns` 改为 `(inTurn ? 1 : 0) + wake.length`。
- `interrupt` 的"没有进行中的轮次就直接返回"改成看 `inTurn`。

**后台任务**
- `observe` 从 `background_tasks_changed.tasks[]` 里记下非 ambient 任务的 `task_id` 列表，`backgroundTasks` 取它的长度。

**停止（`stopTasks: true`）**
1. 有进程、不在回收中、`inTurn` 时，先按原逻辑中断。
2. 再取当时的任务 ID 列表，逐个调 `control(s, 'stop_task', …)`，前一个返回或失败后再发下一个。
3. 记下第一个失败的原因；全部试完后，有失败就抛 `CONTROL_FAILED`。
- 休眠或回收中时，直接返回 `{}`。

**list**：加 `cwd`、`model ?? null`、`effort ?? null`、`permissionMode`、`backgroundTasks`。

**pendingRequests**
- `PendingRequest` 里存下发布时的 `ControlRequestEvent`；`s.pending` 是 Map，按插入顺序就是出现顺序。
- 请求事件被换成 `moor_event_omitted` 的会立即作废，不会出现在列表里。
- 休眠和已结束的会话没有待回答的请求，返回空数组。

### 7. 协议增量

- `METHODS` 加 `session.pendingRequests`。
- `MethodSpec` 的改动：
  - `session.open` 的 params 加 `appendSystemPrompt?`、`disabledSkills?`、`disabledMcpServers?`、`forkAt?`；
  - `session.interrupt` 的 params 加 `stopTasks?`；
  - `SessionInfo` 加 `cwd: string`、`model: string | null`、`effort: EffortLevel | null`、`permissionMode: PermissionMode`、`backgroundTasks: number`；
  - `session.pendingRequests`：params `{sid}`，result `{requests: ControlRequestEvent[]}`。
- 使用端解码 `session.list` 和 `session.pendingRequests` 的结果时，数组用 `failFastArray`。新 schema 要用"帧上限内塞满非法元素"测解码耗时（lessons）。
- 常量：`MAX_APPEND_SYSTEM_PROMPT_BYTES`、`MAX_DISABLED_ENTRIES`、`MAX_DISABLED_NAME_LENGTH = 128`、`SKILL_NAME_PATTERN`。
- 命令行客户端不用新字段；它的测试里断言 `session.list` 每项恰好有哪些字段的，按新形状改。

### 8. 经 exec 调用 claude 的功能

这些功能都在 VM 上跑一次 claude 命令行，不经过会话：

| 功能 | 命令 | 输入 |
|---|---|---|
| 起标题 | `claude -p --no-session-persistence --model haiku --output-format json` | 提示词走 stdin |
| `/context` | `claude -p --no-session-persistence --output-format json --resume <对话 ID>` | stdin 为 `/context` |
| 旁问 `/btw` | 用 `exec.stream`；参数照 claude-remote 的 `askBtw` | 问题走 stdin，不放在 `--tools ''` 后面（lessons「--tools 等可变参数会吞掉后面的提示词」） |
| 模型列表 | `claude -p --no-session-persistence --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` | stdin 写一条 initialize 控制请求 |
| `/status` | `claude --version` | 无 |

- 模型列表：输出经 VM 上的 python 过滤，只打印 `models`，账号字段不离开 VM。
- `/status`：只显示版本和连接状态。
- `/usage`、`/cost`：打开统计页，不发消息。
- 原来的 `claude:account`、`modelVersions`（读 OAuth token）、`usage:refresh`、`claude:update` 删掉。

### 9. 能力管理

- **Skill 添加**：本地文件夹来自文件选择框，走上传白名单，用 `fs.upload` 逐个文件传到 `~/.claude/skills/<名>/`。
- **MCP 添加**：
  - 名字照原来的 `^[A-Za-z0-9_-]{1,64}$` 检查；
  - 主进程把配置拼成 JSON（stdio：`{type:'stdio', command, args, env}`；http/sse：`{type, url, headers}`）；
  - 用 exec 运行 `claude mcp add-json -s user -- <名字> -`，JSON 作为 stdin；
  - 不再用 `-e`、`--header` 把值放上命令行。
- **MCP 列表**：原来的 `CAPS_SCRIPT` 在 VM 上读配置，改成输出前把每个服务器的 `env`、`headers` 换成只含键名的列表。
- **MCP 删除和插件**：沿用原来的 `claude mcp remove`、`claude plugin list --json`、`claude plugin <action>`，名字照原来的正则检查。
- **按对话禁用**：新建对话的设置里，列出 Skill 和 MCP 服务器的勾选框。发出第一条消息后勾选框不可改：常驻进程中途改不了禁用列表。

### 10. 用量

- **花费**：取 `result` 的 `total_cost_usd`，按模型的部分取 `modelUsage[*].costUSD`，沿用 claude-remote 的做法，不用价格表。以美元显示，删掉汇率换算。
- **统计**：`stats.days` 的键去掉服务器维度，改成 `模型|强度|对话`，值仍是 `[in, out, cw, cr, cost, turns]`。
  - 统计页按对话、按模型、按天三种视图；
  - 每行四类 token 加总数（四类之和）和花费。
- **额度**：删掉 `usage.js` 和额度条。
  - `rate_limit_event` 不显示；
  - 状态为 `rejected`，或 `result` 是额度用完的错误时，对话里显示固定的通用提示，不带重置时间。

### 11. 删除的模块

按下表逐个删，每个模块一个提交。删之前先处理别处对它的调用：渲染层对 `servers.js` 等的无保护调用，见 claude-remote 报告 3.17 节。

| 删掉 | 说明 |
|---|---|
| `ssh.js`、`hostexec.js`、`netpick.js`、`proxy.js`、`localhost.js`、`vpn.js`、`renderer/vpn-ui.js` | 被 agent-remote 取代 |
| `setup.js` 和设置里的 Claude 登录（`setup:auth*`） | 由管理员在后台完成 |
| `tmuxmode.js`、`renderer/tmux.js`、`renderer/termview.js` | v1 不做 |
| `renderer/remote.js`、`renderer/e2e.js` | 手机遥控 |
| `quick.js`、`quick.html`、`quick-preload.js`、`renderer/quick-ui.js` | 快速输入 |
| `notify.js` | Webhook；系统通知在 `renderer/notify-ui.js`，保留 |
| `plugins.js`、`plugin-protocol.js`、`renderer/plugins-ui.js` | 预览插件和商店；内置预览 `preview.js` 保留 |
| `updater.js`、`boot.js`、`scripts/make-update.js`、`dist-release.sh` | 软件更新 |
| `renderer/usage.js` | 额度 |
| `renderer/tour.js`、`renderer/notes.js` | 新手引导、更新说明 |

删除时还要处理以下几处：
- `notes.js` 里 `releaseNotes.onStart` 兼管的主题一次性切换（app.js 3646 行），挪到 `app.js` 自己的启动流程里。
- 汇率、防休眠、开机自启、模型版本列表、额度探测散在 `main.js` 和 `app.js` 里，一起删掉，`preload.js` 里对应的 `window.api` 函数也删掉。
- `check-renderer` 查不出未定义的引用：每个删除提交都跑一遍界面冒烟测试（决策 14），页面报错就算失败。

### 12. 安全加固

- **主窗口**：`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`。
  - preload 打包成单文件，只 `require('electron')`，满足 sandbox 下 preload 的限制；
  - `setWindowOpenHandler` 一律返回 `deny`；
  - `will-navigate` 阻止跳出应用页面；
  - CSP 保持 claude-remote 原来的 `index.html:5`，确认没有远程脚本来源；
  - 网页预览的 iframe 保持 `sandbox="allow-scripts"`。
- **上传白名单**（`upload-allowlist.ts`）：主进程维护本次运行的允许集合，三个来源：
  1. `files:pick` 返回的路径；
  2. preload 的 `pathForFile`：在 preload 里调 `webUtils.getPathForFile`，非空就经 IPC 登记进主进程，再返回给渲染层。渲染层自己造的 `File` 对象拿不到路径，所以经它登记的只能是真实拖放和粘贴的文件；
  3. 主进程 `saveTemp` 为粘贴内容建的临时文件。
- **上传时的检查**：
  - 对 `path.resolve` 后的路径检查，路径在集合里，或者在集合里某个文件夹之下，才允许；
  - 文件夹上传时逐个文件检查，并跳过符号链接（原 `scanFolder` 已跳过）；
  - 不通过就返回错误，不 `stat`、不读这个文件；
  - 去掉原来 `filesToPaths` 里从 `text/uri-list` 解析 `file://` 的退路：那条路径是渲染层给的，无法确认来源。
- **外链**：`shell.openExternal` 只接受 `http:`、`https:`。
- **授权链接卡片**：`AUTH_HOST_RE` 去掉 `claude.ai`、`claude.com`、`anthropic.com`。
- **日志**：主进程日志统一过决策 3 的脱敏层，MCP 配置的值本来就不进主进程日志。

### 13. 品牌、数据目录、打包、通知

- **品牌**：`productName` 和 `appId` 改为 Moor、`io.moor.client`。
  - 图标：从本变更目录的 `icon/` 拷进 `client/build/`，包括 `icon.ico`、`icon.png`（1024），`moor-icon.svg` 作为源文件；
  - 窗口图标和托盘图标用同一套；
  - `client/build/icon.icns` 保留不动，Mac 不构建。
- **数据目录**：用 `app.setPath('userData', …)` 设置。
  - 有 `MOOR_USERDATA` 时用它，取代 `CR_USERDATA`；
  - 没有时用 `path.join(app.getPath('appData'), 'Moor')`；
  - 路径计算放在一个纯函数里，单元测试测它。
- **打包**：electron-builder 的 `win.target` 为 `zip`，删掉 `nsis` 和 `publish` 配置，`files` 只含 `out/**`、`src/renderer/**`、`package.json`。
  - 主进程依赖都打进 bundle，不带 `node_modules`，避开 pnpm 的符号链接；
  - `afterPack` 沿用 resedit 写图标。
- **静态检查**：打包测试解开 asar，在主进程和 preload 的 bundle 里搜规格列出的标识符。
- **保留和去掉的系统集成**：
  - 保留单实例锁和托盘，两者都不写注册表；
  - 删掉 `setLoginItemSettings` 和开机自启设置；
  - 调用 `app.setAppUserModelId('io.moor.client')`，它只设进程属性，不写注册表。
- **通知**：发 `new Notification(...)`，监听 `failed` 事件。
  - 失败时 `win.flashFrame(true)`，并发 ev 让渲染层显示应用内提示；
  - 窗口获得焦点时 `flashFrame(false)`。
  - 便携版没有开始菜单快捷方式，Windows 很可能不显示通知，所以退路是常态，要可靠。

### 14. 新的测试手段

**录制**（任务组 2，用户已事先同意用开发 VM 的订阅额度）
- `scripts/sdk-spike.ts` 加五个场景。选项和改好后的中转端一致：preset 系统提示、`thinking`、`settingSources`。每个场景先断言进入了要测的状态，没进入就判无效、非 0 退出（lessons）。
  - `midturn`：跳过审批模式，让 claude 用 Bash 跑 `sleep 8` 再回复；跑的过程中再发一条消息。断言只有一个 `result`。
  - `bg-after`：两段，SDK 依次写入 initialize → user → user → interrupt。
    - 第一段：让 claude 后台跑 `sleep 5` 并立即回复；等 `result` 之后，任务完成，claude 自己开一轮并正常结束。
    - 第二段：再发一条消息，同样后台跑 `sleep 5`；claude 自己开的那一轮一出现 `system/init` 就中断。
  - `thinking`：要求逐步推理的算术题，断言 `assistant` 里有非空的 `thinking` 块。
  - `fork`：先后两个进程。
    - `fork-1`：一个两轮的对话；
    - `fork-2`：以 `resume` + `resumeSessionAt`（第一轮 assistant 的 `uuid`）+ `forkSession` + `sessionId` 分叉，再发一轮。
  - `stop-tasks`：两段，SDK 依次写入 initialize → user → interrupt → stop_task → stop_task → user → stop_task。
    - 第一段：claude 后台跑两个 `sleep 600`，前台再跑 `sleep 30`；前台进行中先中断，再逐个停这两个任务；
    - 第二段：再让它后台跑一个 `sleep 600`，这一轮结束后停掉它。
- 录制时一并保存这些会话在 VM 上的会话记录文件，脱敏后放进 `packages/test-kit/fixtures/transcripts/`，供历史对话、重建、分叉的界面测试用。
- claude 命令行的输出也录下来，放进 `packages/test-kit/fixtures/claude-cli/`：
  - 用 VM 的登录：起标题、`/context`、模型列表的 initialize 响应、旁问的 stream-json 输出；
  - 用临时的 `CLAUDE_CONFIG_DIR`，不改 VM 的真实配置：`claude --version`、`claude mcp add-json`、`claude mcp remove`、`claude plugin list --json`。
- 都按现有流程脱敏（`redact-recording.ts`），更新 `recordings/README.md`。

**故障脚本**（在真实录制的基础上修改，注明依据）
- `faults/stop-task-rejected`：基于 `stop-tasks`，把第一个 `stop_task` 的回应换成 `controls-reject` 里的拒绝格式。真实的 claude 不拒绝 `stop_task`。
- `faults/quota-rejected`：基于 `single`，把 `rate_limit_event` 改成 `status: 'rejected'`，带 `resetsAt`。依据是 SDK 0.3.330 `sdk.d.ts` 里 `SDKRateLimitEvent` 的类型；真实环境难以触发额度用完。

**中转端测试**
- 回放已经能拿到启动参数（`ReplayProcess.args`）和 SDK 写入的每一行（`inputs`，含 initialize 请求）。新场景直接用。
- `startTestAgent` 加 `findMessage` 注入，和 `findConversation` 一样。

**界面测试层**
- `scripts/lib/test-layers.ts`：
  - 加 `ui` 层，匹配 `*.ui.test.ts`，只在 `win32` 上收集；
  - `TEST_ROOTS` 加 `client`；
  - 单元层排除 `ui` 后缀。
- `package.json`：
  - 加 `test:ui`（`--project ui`）；
  - `test:full` 改为 `pnpm typecheck && pnpm test:host && pnpm test:ui && pnpm test:vm`。
- `ui` 层在 vitest 里串行跑，不并发启动多个 Electron；超时按单个用例 60 秒。
- `test:related` 不用改：它跑除 e2e 以外的全部层，传入的场景测试目录展开成文件，`ui` 层的场景测试照样会跑。

**界面测试脚手架**（`client/test/ui-kit/`）
- `buildOnce()`：每次运行打包一次主进程和 preload，产物放在 `moor-test-<运行编号>-*` 临时目录。
- `startUiBackend(opts)`：
  - 启动 test-kit 网关和进程内中转端，`homeDir` 指向沙箱目录，回放用 `createReplaySpawnSequence`；
  - 返回 CA、地址、token、沙箱路径；
  - 支持断开或恢复应用到网关的连接（`via` 代理），以及让中转端下线。
- **RPC 记录器**：test-kit 网关加一个选项，记下使用端发往中转端的每个 RPC 的方法和参数，供"中转端收到了什么"的断言。
- **第二个使用端**：用 client-core 直接连同一个网关，模拟"另一个使用端回答"。
- `launchMoor(opts)`：用 Playwright 的 `_electron.launch` 启动应用。
  - 环境变量 `MOOR_USERDATA` 指向本次的临时目录。每次都设，测试绝不写真实的 `%APPDATA%`；
  - 收集 `pageerror` 和 `console.error`，用例结束时有就判失败；
  - 提供 `stubs`，在主进程里替换 Electron 模块对象上的方法：`dialog.showOpenDialog`、`showSaveDialog` 返回给定路径，`shell.openExternal` 记下调用，`Notification` 模拟失败，`safeStorage.isEncryptionAvailable` 返回 `false`。
- **沙箱 shell**：test-kit 加 `sandboxShell(dir)`，返回中转端 exec 用的 `shell` 和 `shellArgs`。
  - 默认做法：用 Git 自带的 `env.exe` 包一层：`env HOME=<沙箱> USERPROFILE=<沙箱> CLAUDE_CONFIG_DIR=<沙箱>/.claude PATH=<沙箱>/bin:<原 PATH> <bash> -c <命令>`。不改中转端代码；
  - `<沙箱>/bin` 里有假的 `claude` 和 `python3`：
    - `python3` 转给 `MOOR_TEST_PYTHON` 指定的解释器，没设时用 `py -3` 找到的那个；找不到就让用例失败，提示设 `MOOR_TEST_PYTHON`，不跳过；
    - 每个依赖 python 的用例，先断言 `python3 -c "import os;print(os.path.expanduser('~'))"` 的结果落在沙箱目录里，不在就判无效。宿主机上 Python 的 `expanduser` 看 `USERPROFILE`，有读到真实 `~/.claude` 的风险。
- **假 claude 命令行**（`fake-claude.mjs`）：
  - 按参数匹配 `fixtures/claude-cli/` 里的录制输出；
  - 把每次调用的参数和 stdin 追加到沙箱里的 `claude-calls.jsonl`，供断言；
  - 匹配不到时以 2 退出，并写明参数。
- **元素标识**：主代理先写 `client/test/ui/ids.ts`，作为界面测试的接口定义，列出每个要断言的元素的 `data-testid`。实现时在 DOM 上加这些属性，写场景测试的子代理只按这张表找元素。
- **冒烟测试**：`client/test/ui/smoke.ui.test.ts`，启动应用，断言主窗口出现、没有页面错误。每个删除模块的提交都跑它。

**场景放在哪一层**（2026-12-23 按 `docs/review-and-testing.md`「测试要快」补，用户同意调整）
- 界面层慢：每个用例要启动后端、启动 Electron、登录，而且串行跑。界面层只测只有界面上才看得到的：元素渲染出来了、能点能填、页面没有报错。一条需求在界面层一般只留一两个用例。
- 主进程里的逻辑放在集成层，写成 `client/test/scenarios/desktop-client/*.int.test.ts`：
  - **桥接集成测试**：用 `startUiBackend` 起后端（网关、进程内中转端、回放），用 client-core 的 `MoorClient` 连上，直接构造 `SessionBridge`，`emit` 收进数组断言 ev 的顺序和内容；RPC 记录器断言中转端收到的参数。不启动 Electron。
  - 事件翻译、一轮结束的合成、中途插话、停止、卡片回答和"在别处结束时收起"、切换设置、后台任务、断线补发、接回和缺口重建、分叉参数，这类场景都在这一层测。
  - 经 exec 的功能（标题、旁问、`/context`、MCP 命令行）同样在主进程侧测：断言假 claude 命令行的 `claude-calls.jsonl` 和返回给渲染层的数据。
- **界面层的提速**：
  - 同一个测试文件里，不测登录、重启、断线的用例，共用一套后端和一个已登录的应用，每个用例新建对话；需要干净状态的用例自己启动。为此 `startUiBackend` 加一个按用例换 claude 回放的接口。
  - 用例之间的等待都用事件或元素出现，不用固定延时。
- **单个用例的耗时预算**：单元 0.1 秒、集成 2 秒、界面 10 秒。超出的在测试里注释写明原因。

**依赖 Linux 的部分**：VM 上跑的 python 脚本写成 `*.linux.test.ts`，在 `pnpm test:vm` 里跑：
- 读后台任务的输出文件；
- 扫 `/proc` 结束任务进程；
- MCP 列表去掉值；
- 历史对话的列表和读取；
- 模型列表过滤账号。

宿主机上跑不通的界面场景，例如查看任务输出（输出文件在 Linux 的 `/tmp` 下），在场景测试任务里写明改由这些 Linux 测试覆盖。

**打包测试**：`client/test/package.ui.test.ts` 跑 `dist`，产物放到 `moor-test-*` 临时目录，然后检查三样：zip 内容、exe 的图标资源（用 resedit 读出来和 `icon.ico` 比）、bundle 的静态检查。

### 15. 跟变更一起改的文档

- `docs/architecture.md`：
  - 3.3：方法列表加 `session.pendingRequests`，写明 `session.open` 和 `session.interrupt` 的新参数；
  - 5.2：按本设计更新改动表。删除清单按决策 11；"新增"一行去掉"分到多台 VM 时的选择页、票据刷新"，改写"P2 做"；"品牌"一行去掉"改更新源"，改写"不做自动更新（P4）"；另加 sandbox 和上传白名单；
  - 第 7 节：P1c 那行写明中转端补的能力和便携版。
- `docs/review-and-testing.md`「什么时候跑什么」：
  - 测试分层加 `*.ui.test.ts`，界面测试，宿主机 Windows，Playwright 驱动 Electron；
  - 全量基准加 `pnpm test:ui`。

  这项修改按用户 2026-12-22 定的"界面测试并入 test:full"做。

### 16. 和其他变更的关系

- 本变更改 `agent-session`、`session-approval` 两份规格，并行的 P2 MUST 避开这两份。
- P3a 不改规格，可以并行。
- 开工前 p1b-followups 必须已经合回 main：它改了 `test:vm` 的 VM 目录，本变更要在它之上给 VM 安装加 `ELECTRON_SKIP_BINARY_DOWNLOAD`。

## Risks / Trade-offs

- [Playwright 对 Electron 44 的支持] → 选一个声明支持 Electron 44 的 Playwright 版本固定下来。`_electron.launch` 启动不了时，先查版本对应关系；仍不行就报告用户，不改用别的驱动方式。
- [一轮结束后 3 秒内 claude 自己开了新一轮，界面先显示结束再显示进行中] → `turn` 事件重新建立 live 状态，只是多闪一次，不丢输出。
- [`result` 和 claude 处理下一条排队消息之间的短暂空隙里会话显示 `idle`，这时点停止不会中断] → claude 不回显用户消息，中转端没法知道消息有没有被合进上一轮。只能往 `idle` 判：往 `running` 判会重现永远卡住的 bug。窗口很短，用户可以再点一次停止。
- [规范化后同名的 MCP 服务器会一起被禁，例如 `a b` 和 `a_b`] → 接受，claude 自己也用这个规则起工具名。
- [被禁的 MCP 服务器进程照样启动、显示已连接] → 用户已接受。界面上把"禁用"写成"这个对话不用它的工具"。
- [旧录制是用旧选项（没有 preset 系统提示和思考）录的] → 回放只比消息类型，不比启动参数，旧录制照常可用；新场景用新录制。claude 或 SDK 升级时全部重录。
- [删模块后渲染层残留对已删函数的调用，静态检查查不出来] → 每个删除提交都跑界面冒烟测试，页面报错就失败；功能组的界面测试也都检查页面报错。
- [分叉后还没发消息就休眠，claude 是否已经写了新对话的记录，没有实测] → 回收时用 `findConversation` 现查，两种情况都覆盖；端到端测试实际跑一遍。
- [system prompt 的 snapshot 在灰度中，行为可能随 claude 版本变] → 每次启动都带同一份附加说明，结果不受 snapshot 影响。
- [exec 的 stdin 带着添加 MCP 时的凭据，P2 的审计可能记下它] → proposal 写明，交给 P2 设计审计时处理。

## Migration Plan

- 新应用，没有旧数据要迁移。claude-remote 的数据目录不读，也不改。
- 中转端协议只加可选参数和结果字段，旧的命令行客户端照常可用。
- 要撤掉整个变更时，回退合回 main 的那个合并提交。
