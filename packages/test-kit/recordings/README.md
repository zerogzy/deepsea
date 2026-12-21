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

`test/recordings.test.ts` 扫描这里的全部 `.jsonl`，查不到邮箱和 token 形式的字符串。
