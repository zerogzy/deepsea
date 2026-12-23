# p2-manager 审查记录

## 实施中自己定下的事项（记入收尾报告）

1. **心跳超时的关闭码改为 4004**（第 3 组前，提交 ef166ce）：网关原来的心跳超时用 4001，和 P2 的"账号已停用"4001 冲突。心跳超时的关闭码不在任何规格里，按补充细节改，写进 design.md 决策 5。
2. **录制脚本只比订阅登录的哈希**（任务 2.1）：tasks.md 写的是"录制前后各取一次 `~/.claude/.credentials.json` 的哈希"。实测 `claude mcp list` 每次都会改写这个文件里插件 MCP 的 `mcpOAuth` 项（2026-12-23，claude 2.1.330，只比了键名和值的哈希，没有打印内容），订阅登录 `claudeAiOauth` 不变。脚本改为只比 `claudeAiOauth`，文件其余部分变了只打印提示。
3. **录制被脚本结束的进程时，退出记录带 `killed: true`**（任务 2.1、2.4）：`auth login` 收到 SIGTERM 后以退出码 143 退出，不是以信号退出，回放分不清"自己退出"和"被结束"。录制格式加这个可省略字段，命令行回放据此决定是自己退出还是一直等到被结束。
4. **额度回应存成 `fixtures/claude-cli/manager/quota.json`，脱敏脚本加 `--json`**（任务 2.2、2.3）：额度回应不是 claude 命令行的输出，不套录制格式。写成一行 JSON：多行时扫描只能按文本看，会把模型的 `display_name` 当成账号名。
5. **扫描（findSecrets）的豁免**（任务 2.2、2.3）：只放过和 auth status 的三个固定假值完全相同的字符串，以及值恰好是 `claude.ai` 的赋值（多行的 auth status 里 `"authMethod": "claude.ai"` 按文本看是 auth 开头的赋值）。每条豁免都补了"不该被放过"的反例测试。
6. **授权链接脱敏时保留 `redirect_uri`**（任务 2.2）：回调地址不是秘密，"本机回调"的故障录制要靠它；其余查询参数换成 `moor-test-query`，再脱敏一遍不变。
7. **故障录制 `auth-logout-hang`**（任务 2.3）：去掉输出行，退出记录标成 `killed`，回放时一直不结束直到被结束进程，不用 hold。
8. **`Clock`、`VmProvider` 接口在第 2 组先写出**（任务 2.5）：假时钟和假接口要实现它们，按 design.md 决策 1、8 的签名写在 `manager/src/clock.ts`、`manager/src/vm/provider.ts`，第 4、7 组照用。
9. **P2 的命令行录制放进 `fixtures/claude-cli/manager/`**（任务 2.3）：tasks.md 写的是放进 `fixtures/claude-cli/`。放在一起时第 2 组的单项测试有一个失败：使用端的假 claude 按参数取排序后第一个匹配的录制，同参数的 `mcp-list-connectors`、`mcp-list-vm` 顶掉了 `mcp-list`（`caps-cli.int.test.ts` 的 MCP 状态断言）。改放子目录，不动使用端的测试工具；加了一条测试检查上一层没有参数相同的录制。

## 范围外发现的问题（告诉用户）

- `pnpm scan:secrets` 报了一条 `generic-api-key`，位置是 P3a 的提交 6b81347 里的 `manager/test/scenarios/vm-provisioning/params.test.ts:118`，不在本分支上（gitleaks 扫了全部引用）。推送前再看一次，仍在就告诉用户。
- `client/test/scenarios/desktop-client/caps-cli.int.test.ts` 的"删除一个 MCP 服务器"有一次超过 5 秒超时（2026-12-24，23 个测试文件一起跑时）；单独跑这个文件两次、同一批再跑一次都通过。这个测试不读 P2 的录制，先记下，全量测试时再看。
- `client/test/scenarios/desktop-client/chat-turn.int.test.ts:48`「一轮结束 / 回复结束」有一次报 `expected 2999 to be greater than or equal to 3000`（2026-12-24，第 3 组的单项测试，179 个文件一起跑）；单独跑通过。被测代码按 `setTimeout(3000)` 发 end，测试用 `Date.now()` 量间隔：计时器按单调时钟走，`Date.now()` 取整到毫秒，量出来可能差 1 毫秒。是 P1c 测试本身的问题，和本变更无关，没有改。
- `manager/test/scenarios/gateway-routing/slow-link.linux.test.ts`（`pnpm test:vm`）在第 3 组跑了 5 次，前 2 次各失败一个用例，失败点不同：一次是慢读途中连接以 1006 断开（26/42 条），一次是前提"停读时收到的帧比暂停时多"不成立；后 3 次连续通过。main（e784be2）同期跑 3 次都通过。本组对这段代码只改了常量（心跳超时的关闭码 4001 → 4004，`ws.close` 的第一个参数），判断是否断开的逻辑没动；第一次失败时 P3a 的 test:vm 可能还在同一台 VM 上跑（它的锁文件是 16:57，我这次在 17:00 左右开始）。先记下，全量测试和 CI 上再看；再出现就按 docs/review-and-testing.md 拿 main 对照。
