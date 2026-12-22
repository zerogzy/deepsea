# 故障脚本

在真实录制的基础上注入故障，用来测试真实环境难以触发的路径（`docs/review-and-testing.md`「测试怎么写」：允许在真实录制基础上修改，注明依据）。格式和故障种类见 `src/replay.ts` 的文件头。

每个文件：

```json
{ "recording": "<recordings 下的录制名>", "basis": "<为什么这样改、依据是什么>", "faults": [ ... ] }
```

`basis` 必填，`loadFaultScript` 读不到依据就报错。行号指录制文件里的行号。

| 文件 | 基于 | 故障 |
|---|---|---|
| `crash-mid-reply.json` | `single` | 回复中途（完整的 assistant 消息之前）进程以退出码 1 退出 |
| `too-large-message.json` | `single` | assistant 消息加一个大字段，编码后超过帧上限 |
| `too-deep-message.json` | `single` | assistant 消息加一个嵌套超过协议深度的字段 |
| `control-rejected.json` | `controls` | `set_model` 的成功回应换成 claude 拒绝的格式（取自 `controls-reject`） |
| `control-delayed.json` | `controls` | `apply_flag_settings` 的成功回应之前等 3000 毫秒 |
| `stop-task-rejected.json` | `stop-tasks` | 第一个任务 `stop_task` 的成功回应换成 claude 拒绝的格式（取自 `controls-reject`）；真实的 claude 不拒绝 `stop_task` |
| `quota-rejected.json` | `single` | `rate_limit_event` 的状态改成 `rejected`、带 `resetsAt`（依据 SDK 0.3.330 `sdk.d.ts` 的 `SDKRateLimitEvent`）；真实环境难以触发额度用完 |
