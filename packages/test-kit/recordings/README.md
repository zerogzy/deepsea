# 模拟 claude 的录制

真实 claude 的 stdio 录制，供回放（任务 7.1）使用。格式见 `src/recording.ts` 的文件头，脱敏规则见 `src/redact.ts` 和 design.md 决策 15。

- 录制时间：2026-12-21，在开发 VM 里用 VM 自己的 Claude 登录，经用户同意。
- 版本：`@anthropic-ai/claude-agent-sdk` 0.3.330，claude 2.1.330，模型 `haiku`（claude-haiku-5-5）。升级 SDK 或 claude 后要重新录制。
- 生成方式：`scripts/sdk-spike.ts --scenario <场景>` 录下原始文件，在开发 VM 里用 `node scripts/redact-recording.ts --claude-json ~/.claude.json --credentials ~/.claude/.credentials.json <原始录制> <输出>` 脱敏（第一层按录制账号的真实值替换），再复制到这里，没有手工修改。

| 文件 | 场景 |
|---|---|
| `single.jsonl` | 单轮纯文本回复（"pong"） |
| `two-turn.jsonl` | 两轮对话 |
| `interrupt.jsonl` | 回复中途中断，之后再发一轮 |
| `bash.jsonl` | 调用 Bash 工具的一轮（跳过审批模式） |

P1a 的录制（p1a-session-interaction design.md 决策 11，任务 1.3、1.4）：2026-12-21 在开发 VM 里录制，经用户同意，版本和生成方式同上。新对话的启动参数带 `--session-id=<ID>`，接上的带 `--resume=<ID>`，脱敏后都是占位 UUID。

| 文件 | 场景 |
|---|---|
| `perm-allow.jsonl` | `default` 模式，claude 请求批准一条 Bash（`mkdir moor-perm-dir && echo moor-perm-ok`），允许 |
| `perm-deny.jsonl` | 同上，以 `denied by user` 拒绝 |
| `perm-interrupt.jsonl` | 同上，收到审批请求后中断，不回答；这一轮以 `error_during_execution` 结束 |
| `ask-question.jsonl` | `default` 模式，claude 用 AskUserQuestion 问一个两选一的问题（red / blue），回答第 2 个选项 |
| `plan-approve.jsonl` | `plan` 模式，claude 用 ExitPlanMode 请求批准，以 `updatedPermissions: [{type:'setMode', mode:'acceptEdits', destination:'session'}]` 批准，之后报告权限模式 `acceptEdits` |
| `controls.jsonl` | 一轮之后依次 `setModel('sonnet')`、`applyFlagSettings({effortLevel:'low'})`、`setPermissionMode('acceptEdits')`，再发一轮 |
| `controls-reject.jsonl` | 一轮之后 `setModel('moor-no-such-model')`，claude 拒绝（`control_response` 的 `subtype` 为 `error`），再发一轮 |
| `background-stop.jsonl` | 跳过审批模式，claude 后台跑 `sleep 600`；先停不存在的任务 ID `moor-no-such-task`（claude 回成功），再停真的那个，出现 `status: stopped` 的 `task_notification` |
| `resume-1.jsonl`、`resume-2.jsonl` | 同一个工作目录先后两个进程：第一个跑一轮后关闭，第二个以 `resume` 接上再跑一轮 |
| `auto-default.jsonl` | 显式传 `permissionMode: 'auto'`（中转端不带权限模式时的做法），跑一条 Bash，分类器直接放行，没有调用 canUseTool |

回放时 SDK 要按下面的顺序写入（回放只比类型、控制请求的 subtype 和审批回答的 `behavior`，用户消息的正文不比；顺序不对或多写一行，回放记错误、以 1 退出）。`answer:allow` 是对录制里审批请求的回答：

| 录制 | SDK 依次写入 | 审批请求的工具 | stdin 结束后的退出码 |
|---|---|---|---|
| `perm-allow` | initialize → user → answer:allow | Bash | 0 |
| `perm-deny` | initialize → user → answer:deny | Bash | 0 |
| `perm-interrupt` | initialize → user → interrupt → answer:deny（claude 先发 `control_cancel_request` 撤回请求，SDK 触发 signal，回答方回一个 deny） | Bash | 1 |
| `ask-question` | initialize → user → answer:allow | AskUserQuestion | 0 |
| `plan-approve` | initialize → user → answer:allow | ExitPlanMode | 0 |
| `controls` | initialize → user → set_model → apply_flag_settings → set_permission_mode → user | | 0 |
| `controls-reject` | initialize → user → set_model（被拒绝）→ user | | 0 |
| `background-stop` | initialize → user → stop_task → stop_task（第二次的回应之前出现 `task_notification` 和空的 `background_tasks_changed`） | | 0 |
| `resume-1`、`resume-2` | initialize → user | | 0 |
| `auto-default` | initialize → user | | 0 |

故障脚本 `faults/control-rejected`、`faults/control-delayed` 基于 `controls`，写入顺序和它相同。

录制时确认的五件事（design.md 决策 11）：

- **`auto` 模式能用**：能用，但要显式传。显式传 `permissionMode: 'auto'` 时初始化消息报告 `auto`，Bash 由分类器放行；不传时 claude 以 `default` 启动。和设计"不带即 auto"的前提不一致，已改设计：中转端不带权限模式时显式传 `auto`（用户确认，2026-12-21）。
- **`bypassPermissions` 下 AskUserQuestion 和 ExitPlanMode 仍调用 `canUseTool`**：是。只为确认的 `bypass-check` 场景（不提交）里两者都调用了。SDK 启动时会打印 `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` 警告，说 bypass 下不调用 canUseTool，实际这两个工具仍会调用。批准计划后 claude 报告的权限模式回到 `bypassPermissions`。
- **中断会触发待回答请求的 `signal`**：会。`perm-interrupt` 里中断后 `signal` 立即触发。
- **resume 后初始化消息的 `session_id` 不变**：不变，等于 `resume` 的 ID。
- **会发出 `background_tasks_changed`**：会。后台任务启动时发一条（含这个任务），停掉后发一条空集合。

另外一处和设计不一致：claude 不校验 `stop_task` 的任务 ID，不存在的 ID 也回成功。已按实际行为改规格（session-control「任务不存在」回 `{}`），拒绝格式改从 `controls-reject` 取（用户确认，2026-12-21）。

## P1c 的录制

p1c-desktop-client design.md 决策 14「录制」，任务 2.1、2.2：2026-12-22 在开发 VM 里用 VM 自己的 Claude 登录录制，经用户同意（2026-12-22），版本同上，模型 `haiku`。`scripts/sdk-spike.ts --scenario <场景> --transcript-dir <目录>` 录下原始文件和会话记录。

这五个场景的选项和改好后的中转端一致：preset 系统提示（初始化请求里没有 `systemPrompt`）、`thinking: {type:'adaptive', display:'summarized'}`（启动参数 `--thinking=adaptive`、`--thinking-display=summarized`）、`settingSources: ['user','project','local']`（`--setting-sources=user,project,local`）。前台等待用 `python3 -c "import time; time.sleep(N)"`。

| 文件 | 场景 |
|---|---|
| `midturn.jsonl` | 跳过审批模式，claude 用 Bash 在前台等 8 秒；看到这次工具调用、`result` 还没到时再发一条消息。claude 把两条合进同一轮，只有一个 `result`，回复 `waited` 和 `extra` |
| `bg-after.jsonl` | 两段。第一段 claude 后台跑 `sleep 10` 并回复 `started`；`result` 之后任务完成，依次出现 `task_updated` → `task_notification` → 空的 `background_tasks_changed` → `system/init`，claude 自己开一轮并以 `success` 结束。第二段再发一条，同样后台跑 `sleep 10`；claude 自己开的那一轮一出现 `system/init` 就中断，这一轮以 `error_during_execution` 结束 |
| `thinking.jsonl` | 要求逐步推理的乘法题，`assistant` 里有非空的 `thinking` 块（338 个字符） |
| `fork-1.jsonl`、`fork-2.jsonl` | 同一个工作目录先后两个进程。`fork-1` 两轮对话（先记 walnut，再记 maple）；`fork-2` 以 `resume` + `resumeSessionAt`（第一轮 `assistant` 的 `uuid`）+ `forkSession` + `sessionId` 分叉，启动参数带 `--resume=`、`--resume-session-at=`、`--fork-session`、`--session-id=`，再发一轮，回复只有 walnut |
| `stop-tasks.jsonl` | 两段。第一段 claude 后台跑 `sleep 600`、`sleep 601`，前台等 30 秒；前台进行中、两个任务都在跑时中断（`error_during_execution`），再逐个 `stop_task`。第二段后台跑 `sleep 602`，这一轮结束后停掉它 |

claude 每一轮开始时都发一条 `system/init`，不只在进程启动时发；`bg-after` 第二段用户发起的那一轮也有。

| 录制 | SDK 依次写入 | 审批请求的工具 | stdin 结束后的退出码 |
|---|---|---|---|
| `midturn` | initialize → user → user | | 0 |
| `bg-after` | initialize → user → user → interrupt | | 1 |
| `thinking` | initialize → user | | 0 |
| `fork-1` | initialize → user → user | | 0 |
| `fork-2` | initialize → user | | 0 |
| `stop-tasks` | initialize → user → interrupt → stop_task → stop_task → user → stop_task | | 0 |

`test/recordings-replayable.test.ts` 按这张表写入，检查回放吐完全部输出、以表里的退出码结束。

录制时确认的事项（任务 2.2，探测脚本里都有断言，没进入要测的状态就判这次录制无效）：

- `midturn` 只有一个 `result`：是。之后安静 15 秒没有新的 `result`。
- `bg-after` 第一段 claude 自己开的一轮正常结束、第二段被中断：是。第一段 `success`，第二段 `error_during_execution`。
- `thinking` 的思考文本非空：是，338 个字符。
- `fork-2` 的 `session_id` 等于指定的 ID：是。`fork-1` 的会话记录在分叉前后大小和哈希都不变。
- `stop-tasks` 两个任务都出现 `stopped`：是，第二段的任务也是 `stopped`。

脱敏：五个场景的录制、它们的会话记录和 claude 命令行的录制在一次 `redact-recording.ts` 里处理（会话记录用 `--transcript`），共用一套占位符，同一个 UUID 在录制和会话记录里是同一个占位 UUID。录制里账号同步下来的连接器和插件落在 `mcp_servers`、`tools`、`commands` 里，按原有规则去掉。

## 会话记录和 claude 命令行

- `../fixtures/transcripts/`：上面五个场景在 VM 上的会话记录（`~/.claude/projects/<目录>/<对话 ID>.jsonl`），文件名同录制名，供历史对话、重建、分叉的界面测试用。脱敏时只保留 `user`、`assistant`、`ai-title`、`last-prompt` 四类条目，其余条目（`attachment`、`api-request*`、`session-owner`、`cost-state` 等）整条去掉：加载 user 设置后，它们带着账号同步下来的插件和技能列表、claude.ai 连接器、会话上下文（含账号邮箱）和整份系统提示，和对话内容无关。去掉的条目在 `parentUuid` 链上时，留下的条目接到最近的保留祖先，SDK 的 `getSessionMessages` 照样读得出完整的对话（`fork-1` 读出两轮，第一轮回复的 `uuid` 就是 `fork-2` 的分叉点）。规则见 `src/redact.ts` 的 `filterTranscriptEntries`。
- `../fixtures/claude-cli/`：使用端经 exec 调用的 claude 命令行的输出，`scripts/record-claude-cli.ts` 在 VM 上录制（任务 2.3），格式和录制旁路相同，meta 行另带 `command`（命令行）、`recordedAt`（录制时间）、`claudeVersion`（版本）、`config`（`vm-login` 用 VM 的登录，`temp` 用临时的 `CLAUDE_CONFIG_DIR`）。

  | 文件 | 命令 | stdin | 配置 |
  |---|---|---|---|
  | `title.jsonl` | `-p --no-session-persistence --model haiku --output-format json` | 起标题的提示词 | vm-login |
  | `context.jsonl` | `-p --no-session-persistence --output-format json --resume <对话 ID>` | `/context` | vm-login |
  | `models.jsonl` | `-p --no-session-persistence --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio` | 一条 initialize 控制请求 | vm-login |
  | `btw.jsonl` | 旁问：照 claude-remote `askBtw` 的参数，加 `--resume <对话 ID> --fork-session --model haiku` | 问题 | vm-login |
  | `version.jsonl` | `--version` | | temp |
  | `mcp-add.jsonl` | `mcp add-json -s user -- moor-mcp -` | 带 env（`API_KEY=moor-mcp-secret`，假凭据）的 stdio 配置 | temp |
  | `mcp-list.jsonl` | `mcp list` | | temp |
  | `mcp-remove.jsonl` | `mcp remove -s user moor-mcp` | | temp |
  | `plugin-list.jsonl` | `plugin list --json` | | temp |

  `context` 和 `btw` 接的是脚本先用 `-p --session-id` 开的一轮对话（不录）。录制前后 VM 上 `~/.claude.json` 的 `mcpServers` 相同（脚本检查）。`models` 的初始化响应里账号邮箱已换成占位符，`commands` 按账号列表规则清空。

`test/recordings.test.ts` 扫描这里的全部 `.jsonl` 和上面两个目录，查不到邮箱和 token 形式的字符串。

## P2 的 claude 命令行录制

p2-manager design.md 决策 18「录制」，任务 2.1–2.3：2026-12-23 在开发 VM 上用 `node scripts/record-claude-cli.ts --out-dir <目录> p2` 录制，经用户事先同意（2026-12-23），claude 2.1.330。用临时配置目录的四项不登录成功；用 VM 登录的三项只读，不耗额度。脚本对 `auth login` 先断言出现了合格的授权链接；录制前后 VM 登录的 `.credentials.json` 里订阅登录（`claudeAiOauth`）不变（脚本检查）。实测 `claude mcp list` 每次都会改写同一个文件里插件 MCP 的 `mcpOAuth` 项，和订阅登录无关，脚本只比 `claudeAiOauth`。

这些录制放在 `../fixtures/claude-cli/manager/`，不和上一层 P1c 的放在一起：使用端测试的假 claude（`client/test/ui-kit/fake-claude.mjs`）读上一层，按参数取排序后第一个匹配的录制，同参数的 `mcp-list-vm`、`mcp-list-connectors` 排在 `mcp-list` 前面，会把它顶掉。`test/recordings.test.ts` 检查上一层没有两份参数相同的录制。

| 文件 | 命令 | 写入 | 配置 | 结束 |
|---|---|---|---|---|
| `auth-login-incomplete.jsonl` | `auth login --claudeai` | 看到链接后写 `moor-test-incomplete`（不含 `#`） | temp | stderr 出现 "That doesn't look like the full code…" 后由录制脚本结束进程，退出记录带 `killed: true` |
| `auth-login-rejected.jsonl` | `auth login --claudeai` | 看到链接后写 `moor-test-AbCd#EfGh` | temp | stderr "Couldn't log in: That code wasn't accepted…"，退出码 1 |
| `auth-status-logged-out.jsonl` | `auth status --json` | | temp | `loggedIn` 为 `false`，退出码 1 |
| `auth-logout.jsonl` | `auth logout` | | temp | 没登录时也打印 "Successfully logged out…"，退出码 0 |
| `auth-status.jsonl` | `auth status --json` | | vm-login | `loggedIn` 为 `true`，退出码 0 |
| `mcp-list-vm.jsonl` | `mcp list`（环境里去掉 `ENABLE_CLAUDEAI_MCP_SERVERS`） | | vm-login | 列出 `claude.ai Moor Test Docs` 和 `plugin:` 条目（名字和地址换成假的，见下面），退出码 0 |
| `quota.json` | 额度接口 `GET https://api.anthropic.com/api/oauth/usage`（请求头照 orca） | | vm-login | 状态 200，存成一行 JSON：`{kind:'quota', status, body, ...}` |

授权链接在 stdout 里，形式是 `https://claude.ai/oauth/authorize?<不透明 ID>`；claude 打印链接后还会打 `Paste code here if prompted > `（不带换行，录到退出时才成一行）。`auth status --json` 是缩进 2 格的多行 JSON。

脱敏（`scripts/redact-recording.ts`，额度用 `--json`）：除了原有的两层规则，`auth status` 的 `email`、`orgId`、`orgName` 换成固定假值 `moor-test@example.invalid`、全零的 UUID、`Moor Test Org`；授权链接的查询部分换成 `moor-test-query`，原有的 `redirect_uri` 保留。原有规则把 `consoleProfileSignInOffered`、`storedClaudeAiLogin` 两个键名当成了 token（换成 `REDACTED_<n>`），这两个键回放时用不到，没有改规则。

账号数据换成假的（依据 P0 的用户决定：archive/2026-12-21-p0-relay-poc/design.md「账号的配置也不进仓库（用户决定，2026-12-21）」，用量百分比换成 0，账号的插件、连接器名单不进仓库；p2-manager 第 1 轮审查 E1、E3 查出最初的录制带着真实值，推送前改写了历史）：

- 用量百分比：`quota.json` 里键名含 `utilization` 或 `percent`（不分大小写，如 `utilization_precise`、`percent_precise`、`percent_of_limit`、`used_percent_of_weekly`）的数值都是 0，脱敏规则也按这个键名规则换（`src/redact.ts`）。录制里这些值为 0 是脱敏造成的，不是 claude 的真实回应；测试要两个字段不同的回应时在录制上派生（`agent/test/scenarios/vm-health/quota.int.test.ts`）。
- 插件：`mcp list` 的录制里只有编的 `plugin:moor-test:alpha`、`beta`、`hex`，有地址的是 `example.invalid`。
- 连接器：只有编的 `claude.ai Moor Test Docs`（地址 `example.invalid`）和故障录制里手加的 `claude.ai Gmail`。

`test/recordings.test.ts` 自动检查：管理端录制里 `plugin:` 条目只能以 `plugin:moor-test:` 开头，`claude.ai ` 开头的连接器名只能是上面两个；`quota.json` 和所有录制（含 `line` 里嵌着的 JSON）里键名含 `utilization`、`percent` 的数值都是 0。新录制要先换成假值再提交，否则这些用例失败。

在真实录制上改出的故障录制（meta 的 `basis` 写明依据）：

| 文件 | 基于 | 改了什么 |
|---|---|---|
| `auth-login-link-localhost.jsonl` | `auth-login-rejected` | 链接换成带本机回调 `redirect_uri=http://localhost:54545/callback` 的。真实的 `--claudeai` 不打这种链接 |
| `mcp-list-connectors.jsonl` | `mcp-list-vm` | 多一条已连上的 `claude.ai Gmail` |
| `auth-logout-hang.jsonl` | `auth-logout` | 去掉输出和自己退出的那一行，退出记录标成 `killed`：回放时一直不结束，直到被结束进程 |

回放用 `createCliReplay`（`src/replay.ts`）：按启动参数选第一份 `meta.args` 相同的录制，err 行写到 stderr；输入收齐、输出吐完后，自己退出的录制按退出码退出，`killed` 的一直等到被结束；每次启动记下环境变量。`test/recordings-replayable.test.ts` 逐个检查这些录制能回放完。
