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

`test/recordings.test.ts` 扫描这里的全部 `.jsonl`，查不到邮箱和 token 形式的字符串。
