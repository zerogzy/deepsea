# 审查记录

按 `docs/review-and-testing.md` 记录每轮每条意见、采纳与否、理由和对应的提交。按 tasks.md，P1a 不逐组审查，第 9 组统一审查一次。意见编号：「功能-A」中转端，「功能-C」命令行客户端和端到端测试，「功能-P」协议、test-kit、脚本和文档，「安全」安全审查。

## 统一审查（任务 9.2）

### 第 1 轮

审查范围：`git diff c427779..f77a775`（任务 1.1–9.1）。四个只读审查子代理：功能-A、功能-C、功能-P、安全。

| 意见 | 内容 | 处理 | 理由 | 提交 |
|---|---|---|---|---|
| 功能-A1 | 会话关闭中、旧进程还没退出时，以同一对话 resume 会另起一个 claude，两个进程同时写会话记录（审查员用脚本复现） | 采纳 | 违反决策 1。设计补"关闭中的会话也挡"，resume 先等旧进程退出再查、再启动 | 18b65be、65f089d |
| 功能-A2 | 控制指令或打断在途时会话被回收，回收超时的 `q.close()` 让在途请求失败，回 SESSION_ENDED，设置也没记下（审查员复现） | 采纳 | 会话只是休眠了。决策 7 补"在途时被回收按休眠"：设置类指令只记设置回 `{}`，stopTask 回 no_process，interrupt 回 `{}` | 18b65be、df0fdf5 |
| 功能-A3 | 关闭、无人值守回收时作废交给 claude 的 deny 不带 interrupt，进程还活着，claude 可能在没人看着时换别的工具继续做 | 采纳（用户确认，2026-12-22） | 决策 6 改为作废带 interrupt；claude 撤回（signal）时仍不带 | 18b65be、7827c77 |
| 功能-A4 | 接上和唤醒时只要没有订阅者就重置无人值守的起点，不订阅的 open 能一直推迟回收 | 采纳 | 和决策 4"起点取最后一个订阅者离开的时刻"不一致，改代码 | f03100e |
| 功能-A5、功能-P3 | 规格写 claudeSessionId"等于 resume"，实现按小写，传大写 UUID 时字面不等 | 采纳（用户确认，2026-12-22） | 规格写明按小写，claudeSessionId 是 resume 的小写形式 | 18b65be |
| 功能-A6 | 跳过审批的场景测试改写时去掉了 `/permission/i` 那半句断言 | 采纳 | 不该削弱已有测试 | 106eb4b |
| 功能-A7 | `approval_order_unavailable` 只在 openNew 里记，唤醒时不记 | 采纳 | 只挪一行日志，不加分支 | 6c7bb28 |
| 功能-A8 | 回收途中 close、answer、控制指令没有测试 | 采纳 | 补回收中 close、无人值守回收中 answer、回收中控制指令三条 | 0e6134e、7348158 |
| 功能-C1、功能-C9 | 控制指令进行中到达的请求不打印提示；settled 和回答的 finally 可能重复打印同一提示 | 采纳 | 提示统一由 pump 打印，记下已打印的请求 ID | ee14834 |
| 功能-C2 | session.answer 失败后请求已出队，再也没法回答；NO_SUCH_REQUEST 时不提示已在别处结束 | 采纳 | 失败时放回队首重答；NO_SUCH_REQUEST 提示 settled elsewhere | ee14834 |
| 功能-C3 | 端到端测试的 Bash 提示是只读的 echo，claude 可能不经审批直接执行 | 采纳 | 改成 `mkdir -p /tmp/moor-test-<随机>-e2ebash && echo`，确认目录已建，收尾删除 | d9164af |
| 功能-C4、安全-1 | 请求到达前已经输入、还在排队的行被当作回答，用户没看到的请求被预先输入的内容回答 | 采纳（用户确认，2026-12-22） | 决策 10、规格 cli-client 改为只认提示打印之后的行，之前的行仍是普通消息；新增场景「提示之前输入的行不算回答」 | 18b65be、ee14834 |
| 功能-C5 | pump 的交错（控制指令中来请求、多个请求、队中 settled、EOF、回答失败）没有测试 | 采纳 | 新增 chat-requests.int.test.ts（假中转端），每处修复做了变异检查 | ee14834 |
| 功能-C6 | 正常回答的测试没有断言"不提示 settled elsewhere" | 采纳 | 批准、拒绝、提问三条补断言 | c737d20 |
| 功能-C7 | 决策 10 写回答为 `{answers}`，实现和文件头是 `{...input, answers}` | 采纳 | 补细节，实现是对的（updatedInput 替换原参数） | 18b65be |
| 功能-C8 | 端到端测试前一步失败后，后面几步照样发消息耗额度、等到超时；claude 多调一次工具时这一轮卡住 | 采纳 | 会话 A 的各步前面失败就直接失败；等 result 时把没处理过的审批请求拒绝 | d9164af |
| 功能-C10 | control_request 不把 turnActive 置为真，STREAM_GAP 恰好丢掉这一轮开头时 Ctrl+C 会被当作空闲退出 | 不采纳 | 请求之前必有 assistant 或 stream_event；要丢得恰好只剩请求才会出现，且后果只是退出客户端、会话不受影响 | — |
| 功能-C11 | 自己按 Ctrl+C 打断导致的作废也提示 settled elsewhere | 不采纳 | 提示内容属实（请求不是本连接回答的），只是措辞；改要加分支，第 1 轮先不扩大审查面 | — |
| 功能-C12 | 测试帮助函数 `sessionId()` 的匹配比会话提示的格式宽 | 不采纳 | 它只用来取 sid，提示格式由 `sessionPrompt()` 严格判断 | — |
| 功能-P1 | sdk-spike 的场景中途失败时不结束队列、不关 query，claude 进程留在 VM 里，脚本挂住 | 采纳 | try/finally 里 queue.end() 和 q.close()。要在 VM 上用真实 claude 才能走到，没有运行 | 24ce82a |
| 功能-P2 | sdk-spike 的未知选项、缺值、多余位置参数以 1 退出、不打印用法 | 采纳 | 统一以 2 退出并打印用法，几种错误输入实际跑过 | aecaeae |
| 功能-P4 | tasks.md、design.md Risks 里还写着 `inputs` 和 `--resume <ID>` | 采纳 | 改成 inputMessages 和 `--resume=<ID>` | 18b65be |
| 功能-P5 | 回放替换会话 ID 时不核对启动方式（--resume 还是 --session-id） | 不采纳 | 场景测试都显式断言了启动参数里的 --resume（dormant、resume-attach、wake、session-control/dormant），收紧回放不增加覆盖 | — |
| 功能-P6 | 超出启动次数时回放的 abort 分支被"录制结束后的输入"抢先，没有独立测试 | 不采纳 | 超出时以 1 退出并记错误，行为正确；abort 是兜底 | — |
| 功能-P7 | 故障脚本 control-rejected 说格式取自真实回应，但少了 model 字段 | 采纳 | basis 写明只保留的四个字段 | d72ffb1 |
| 安全-2 | 审批提示只显示参数 JSON 的前 500 字符，危险的部分可以藏在后面 | 采纳（用户确认完整显示，2026-12-22） | 先打印提示行，再完整打印缩进格式的 JSON，每行缩进两格；不可见字符写成 \uXXXX 转义 | 18b65be、927cd0a、c737d20 |
| 安全-3 | 终端过滤没有去掉双向控制字符和零宽字符，参数可以被倒过来显示 | 采纳 | 决策 10 补「显示内容的过滤」：提示行去掉双向控制、零宽和分隔符字符，正文去掉双向控制字符（保留零宽连接符）。属于收紧已定的过滤，最终报告里请用户确认 | b81b913、4f5dcc7 |
| 安全-4 | 审批请求事件超过上限被换成 moor_event_omitted 时，请求仍挂着、没人能回答 | 采纳 | 被换掉时立即作废、交给 claude 带 interrupt 的 deny，记 warn | 7827c77 |
| 安全-5 | session.answer 的 updatedInput、updatedPermissions 可以改工具参数、加持久规则、切到跳过审批的模式 | 不采纳（代码），转给 P2 | 同一个子账号本来就能 exec，不越权；P2 做审计时要记下 updatedInput 和 updatedPermissions，最终报告里告诉用户 | — |
| 安全-6 | architecture.md 还写着 claude 以跳过审批的模式启动，P1a 已改为默认 auto | 采纳 | 改文档 | 18b65be |
