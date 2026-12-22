# Tasks

每组是一个功能：组内先由子代理按规格写场景测试，再写实现和单元测试，单项测试（`pnpm test:related <改动的文件...> <本组的场景测试目录>`）通过后一起提交，tasks.md 的勾选随这次提交，然后接着做下一组，不逐组审查；全部完成后在第 9 组统一审查。审查记录写进本变更目录的 `review.md`。标"需用户"的任务要先经用户同意或由用户完成。

## 1. 设计文档、录制和 SDK 行为确认（需要用户参与；不写场景测试：这一组是设计文档和测试数据）

- [x] 1.1 按 design.md 决策 12 修改 `docs/architecture.md`：3.1 第 5 条、3.2 的回收规则、3.3 删掉磁盘事件日志并列出 P1a 的 RPC 方法、8.3 的会话数上限，单独提交；验证：这次提交只改了 `docs/architecture.md`；3.2 的回收规则和 `specs/session-idle-reclaim` 一致；3.3 不再提磁盘事件日志，列出的方法和 design.md 决策 8 一致
- [x] 1.2 `scripts/sdk-spike.ts` 增加 design.md 决策 11 表里的录制场景（每个场景固定的提示词和回答；`resume-1`、`resume-2` 是先后两个进程；`background-stop` 先停一个不存在的任务 ID；另有决策 11 表里后来补的 `controls-reject`、`bypass-check`），`query()` 带 `canUseTool`，按场景回答；验证：`pnpm typecheck` 通过；带一个不存在的场景名运行时退出码不为 0，用法提示里列出全部新场景
- [x] 1.3 需用户：经用户同意后，在开发 VM 用 VM 自己的 Claude 登录录制 1.2 的全部场景，并确认 design.md 决策 11 列出的五件事；有和设计不一致的，停下按 `CLAUDE.md`「设计变更」处理，先改设计和规格；验证：VM 的 `~/moor-recordings-raw` 下每个场景都有录制文件，最后一行是 `exit` 记录；`packages/test-kit/recordings/README.md` 里五件事各有结论
- [x] 1.4 在开发 VM 用 `scripts/redact-recording.ts` 脱敏，复制到 `packages/test-kit/recordings/`，在 README 的表里登记每个文件的场景；脱敏扫描报出残留时，先补脱敏规则和对应的单元测试（同时补"不该被豁免"的反例）；验证：`pnpm test:related packages/test-kit/test/recordings.test.ts` 通过，查不到邮箱和 token 形式的字符串；README 的表列出全部新录制

## 2. 回放扩展（不写场景测试：测试工具）

- [x] 2.1 test-kit 的 `replay.ts` 实现 design.md 决策 11 的回放扩展：`createReplaySpawnSequence`、每次启动的 `spawns[i].args`、按启动参数替换会话 ID、核对审批回答的 `behavior`、按顺序记录 SDK 写入的 `inputMessages`；在 `recordings/faults/` 加"控制指令被拒绝"和"控制指令回应前延迟"两个故障脚本，依据写 `controls-reject` 里录到的拒绝格式；验证：单元测试用 1.4 的录制驱动真实的 SDK `query()`，确认这几件事：
  - 用 `perm-allow` 回答允许能跑完；回答拒绝时回放记下错误、以 1 退出；
  - `resume-1`、`resume-2` 按顺序两次启动，第二次的 `args` 含 `--resume=<ID>`（SDK 写成 `--name=<值>`）；
  - 事件里的 `session_id` 等于启动参数里的 ID；
  - 启动次数超出录制份数时以 1 退出；
  - 两个故障脚本分别让控制指令以 claude 拒绝和超时失败

## 3. 协议包（wire-protocol，新方法和类型）

- [x] 3.1 主代理写接口定义：在 `packages/protocol` 的 `METHODS`、`MethodSpec` 里加 design.md 决策 8 的新方法和 `session.open`、`session.list` 的新字段；`SessionState` 加 `dormant`；`SessionStateEvent` 加 `dormant` 和 reason；新增 `RequestSettledEvent`、`ControlRequestEvent`、权限模式和 effort 的取值常量、三个新错误码。新方法的参数和结果 schema 先写成拒绝一切的占位，不含实现；验证：`pnpm typecheck` 通过
- [x] 3.2 派子代理按 `specs/wire-protocol` 补充 `packages/protocol/test/scenarios/wire-protocol/` 的场景测试（「客户端认得新增的错误码」）；验证：测试能运行，并且因为还没有实现而失败
- [x] 3.3 实现新方法的参数和结果 schema（`session.answer` 的 `response` 按 design.md 决策 6 严格校验，`updatedPermissions` 用 `failFastArray`）、错误码，补单元测试；验证：
  - 单项测试（协议包相关的单元测试加 wire-protocol 场景测试）全部通过；
  - 单元测试覆盖每个新方法的合法参数，以及缺字段、取值不对、多余字段被去掉；
  - 用"帧上限内塞满非法元素的 `updatedPermissions`"测解码耗时，和 P0 的同类测试用一样的上限
- [x] 3.4 （实施时补的：协议包改了 `session.open`、`session.list` 的结果形状和错误码列表以后，P0 场景测试里写死旧形状的断言都失败，要在本组一起改，本组的提交才能过单项测试）派子代理按 MODIFIED 的规格（wire-protocol「错误响应使用统一的错误码」、agent-session「开会话」「列出会话」）只改这些断言和公共辅助函数，不补新场景；主代理改自己写的单元测试和测试替身（`codec.test.ts`、`client.int.test.ts`、`packages/cli/test/fake-agent.ts`、`sanitize.int.test.ts`）里的旧形状；验证：协议包、agent、cli、client-core 的相关测试全部通过

## 4. 打开和接上会话（agent-session）

- [x] 4.1 主代理写接口定义：`SessionManagerOptions` 和 `AgentOptions` 加 `findConversation`、`reclaim`、`controlTimeoutMs`；test-kit 的中转端脚手架（`src/agent.ts`）透传这些选项，并能接收 `createReplaySpawnSequence` 的结果；验证：`pnpm typecheck` 通过
- [x] 4.2 派子代理按 `specs/agent-session` 修改和补充 `agent/test/scenarios/agent-session/` 的场景测试：
  - 按 MODIFIED 修改「开会话」「多轮对话复用同一个 claude 进程」「中断当前轮次」「关闭会话」「列出会话」的测试；
  - 删掉 REMOVED「P0 会话不经过工具审批」的测试；
  - 新增「接上一个旧对话」「同一个对话同时只有一个会话」「按会话选择权限模式」的测试。
  
  测试用 `createReplaySpawnSequence` 断言启动参数，注入 `findConversation`。有两类场景不在本组测：
  - 放到第 5 组：「默认模式下执行命令要先批准」和「列出会话 / 有待回答的请求」，要等审批实现以后才能测；
  - 放到第 6 组：「休眠时中断」「关闭休眠的会话」「列出会话」里的 `dormant`、「打开一个已休眠的对话」。
  
  验证：测试能运行，并且因为还没有实现而失败
- [x] 4.3 实现 design.md 决策 1、2、3：
  - `sid` 和 `claudeSessionId` 分开，新对话用 `sessionId`、接上用 `resume`；
  - 去掉 `persistSession: false`；
  - `findConversation` 默认用 SDK 的 `getSessionInfo`；
  - 接上而不另起进程；
  - `session.list` 的新字段；
  - `permissionMode` 默认 `auto`，加上 `allowDangerouslySkipPermissions: true`；
  - `effort`。
  
  验证：本组负责的 agent-session 场景测试全部通过；单元测试确认 `NO_SUCH_CONVERSATION` 的 `message` 里不含工作目录的路径

## 5. 审批和提问（session-approval，含 agent-session、session-event-stream 里和审批有关的场景）

- [x] 5.1 派子代理按 `specs/session-approval` 写场景测试，放在 `agent/test/scenarios/session-approval/`；一并写第 4 组放过来的两个 agent-session 场景，以及 `specs/session-event-stream` 新增的「合成的审批请求和 claude 的消息一样编号」，后者放在 `agent/test/scenarios/session-event-stream/`。
  - 测试用 `perm-allow`、`perm-deny`、`perm-interrupt`、`ask-question`、`plan-approve` 录制，用回放的 `inputMessages` 断言交给 claude 的回答；
  - 日志场景用捕获输出的 logger。
  
  有两个场景放到第 6 组：「没人订阅满上限后休眠」里的作废通知，以及「同一会话的请求 ID 不重复」，两者都要休眠。验证：测试能运行，并且因为还没有实现而失败
- [x] 5.2 实现 design.md 决策 6：
  - `canUseTool` 登记待回答的请求，合成 `control_request` 事件；
  - `session.answer` 构造 `PermissionResult`，`allow` 没给 `updatedInput` 时补上原参数；
  - 请求在 `signal` 触发、关闭、claude 退出时作废；
  - `moor_request_settled` 事件；
  - `session.list` 的 `pending`；
  - 日志只记会话 ID、请求 ID、工具名和结果。
  
  验证：
  - 本组负责的场景测试全部通过；
  - 单元测试确认，回答和作废同时发生时，只有一个生效，也只发出一条 `moor_request_settled`；
  - 单元测试确认，日志里没有工具参数和回答的内容

## 6. 空闲回收（session-idle-reclaim，含 agent-session、session-approval 里和休眠有关的场景）

- [x] 6.1 派子代理按 `specs/session-idle-reclaim` 写场景测试，放在 `agent/test/scenarios/session-idle-reclaim/`；一并写第 4、5 组放过来的场景，放进各自能力的场景目录。测试手段：
  - 时长用几十到几百毫秒的配置，只断言下限；
  - 接上用 `resume-1`、`resume-2` 的启动序列；
  - 待回答状态用 `perm-allow` 停在审批请求上；
  - 后台任务用 `background-stop`；
  - "轮次进行中长时间没有事件"用 `delay` 故障；
  - 「配置的值不合法」用中转端的配置读取测。
  
  验证：测试能运行，并且因为还没有实现而失败
- [x] 6.2 实现配置项 `reclaim`：`agent/src/config.ts` 的校验，传到 `AgentOptions`；验证：配置的单元测试覆盖负数、小数、超过 2147483647 时报错，报错信息只写字段路径，省略时取默认值
- [x] 6.3 实现 design.md 决策 4、5：
  - 活动时间和空闲计时器；
  - 后台任务集合，只看 `background_tasks_changed`，`ambient` 不算，进程重新启动时清空；
  - `SessionEvents` 在订阅者数变化时回调；
  - 无人值守的截止时间；
  - 回收步骤和 `dormant` 事件；
  - 唤醒：resume，并沿用当前的模型、effort、权限模式；
  - 回收进行中收到消息的处理。
  
  验证：
  - session-idle-reclaim 的全部场景测试通过，第 4、5 组放到本组的场景也全部通过；
  - 单元测试确认，回收进行中收到消息时，同一时刻最多只有一个 claude 进程；
  - 单元测试确认，回收的读循环结束不被当作 `claude_exited`
  - 「有活动时重新计时」和「有后台任务时不休眠」的后半段（任务结束后再安静满 T）要用 `session.setModel`、`session.stopTask`，测试放在 `session-idle-reclaim/idle-controls.int.test.ts`，随第 7 组提交、在 7.2 验证

## 7. 控制指令（session-control）

- [x] 7.1 派子代理按 `specs/session-control` 写场景测试，放在 `agent/test/scenarios/session-control/`。测试手段：
  - 用 `controls`、`controls-reject`、`background-stop` 录制；
  - claude 拒绝和不回应用 2.1 的两个故障脚本；
  - "批准计划切换的模式在接上时沿用"用 `plan-approve` 加第二次启动，断言第二次启动的 `args`。
  
  验证：测试能运行，并且因为还没有实现而失败
- [x] 7.2 实现 design.md 决策 7：
  - 四个方法；
  - 错误映射到 `CONTROL_FAILED` 和 `SESSION_ENDED`；
  - 休眠时只记下设置；
  - 会话当前设置的来源，包括 claude 报告的权限模式。
  
  验证：session-control 的全部场景测试通过；单元测试确认 `CONTROL_FAILED` 的 `message` 里不含 claude 返回的原文

## 8. 命令行客户端（cli-client）

- [x] 8.1 派子代理按 `specs/cli-client` 修改和补充 `packages/cli/test/scenarios/cli-client/`：
  - 按 MODIFIED 修改「交互式对话」「列出会话」的测试；
  - 新增「回答审批和提问」「控制指令行」的测试。
  
  测试以子进程方式运行 CLI，连 test-kit 启动的管理端、中转端和模拟 claude。中转端注入 `findConversation` 和短的回收时长。输出格式以 design.md 决策 10 为准。验证：测试能运行，并且因为还没有实现而失败
- [x] 8.2 实现 design.md 决策 10：
  - `chat` 的新参数；
  - 会话提示；
  - 待回答请求的队列和回答解析；
  - 控制指令行和 `::` 转义；
  - 休眠提示；
  - `sessions` 的新字段。
  
  同时更新 `packages/cli/src/main.ts` 的文件头约定。验证：cli-client 的全部场景测试通过；`args` 的单元测试覆盖新参数，非法的权限模式和 effort 以退出码 2 结束

## 9. 收尾

- [x] 9.1 派子代理在 P0 的端到端测试上补 design.md 决策 11 列出的几项：
  - 空闲回收后接上；
  - `default` 模式下允许一次 Bash；
  - 回答一次 AskUserQuestion；
  - 切模型；
  - resume 一个不存在的对话，得到 `NO_SUCH_CONVERSATION`。
  
  这些测试同时覆盖 `findConversation` 的默认实现。验证：测试在 `MOOR_E2E=1` 下能运行，不设时不运行
- [x] 9.2 统一审查：按 `docs/review-and-testing.md`「审查循环」做功能审查和安全审查，改动从提案提交算起（`git diff <提案提交>..HEAD`），量大时按模块拆给多个审查子代理（protocol、agent、test-kit 和录制、cli）。记录写进 `review.md`。安全审查除了必查项，还要查：
  - 日志和错误响应里没有工具参数、回答内容、路径和 claude 返回的原文；
  - 新方法和 P0 的方法一样，只按绑定关系路由，网关里没有为它们开例外；
  - `session.answer` 的数组字段解码不会因为塞满非法元素而卡住。
  
  验证：本轮没有采纳的意见（实际：返工 3 轮后第 4 轮仍有 4 条不加分支的可采纳意见，按规则报告用户，用户确认采纳后结束审查，见 review.md 第 4 轮）
- [x] 9.3 用 merge 把最新的 main 合进分支，再跑 `pnpm test:full`；验证：全部通过
- [ ] 9.4 需用户：经用户同意后，在开发 VM 加真实 claude 的环境下跑 `MOOR_E2E=1 pnpm test:e2e`，会用到订阅额度；验证：全部通过。发现问题要改代码的，改完再过单项测试和审查
- [ ] 9.5 向用户报告：完成了哪些功能、全量测试和端到端测试的结果、审查记录的位置、过程中改过的设计；验证：用户回复确认

## Workflow follow-up

- 用户确认后，在分支上归档变更（`/openspec-archive-change`），再用 `git merge --no-ff` 合回 main。
- 合并提交的说明写明：变更名、包含的功能、全量测试和端到端测试的结果，以及审查记录的位置。
