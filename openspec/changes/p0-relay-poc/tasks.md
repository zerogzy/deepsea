# Tasks

每组是一个功能，按 `CLAUDE.md` 的开发流程走：子代理先按规格写场景测试，再写实现和单元测试，单项测试通过后提交，然后做功能审查和安全审查，审查记录写进本目录的 `review.md`。标"需用户"的任务要先经用户同意或由用户完成。

## 1. 脚手架和测试框架（简化流程：不写场景测试，仍要审查）

- [x] 1.1 建 pnpm 工作区和各包骨架（`agent`、`manager`、`packages/protocol`、`packages/client-core`、`packages/cli`、`packages/test-kit`），统一 tsconfig（`strict`、`erasableSyntaxOnly`）；验证：`pnpm install` 成功，`pnpm typecheck` 通过
- [x] 1.2 `.gitignore` 加上 `.dev/`、`node_modules/` 和录制原始文件目录；验证：`git check-ignore` 对这几个路径都命中
- [x] 1.3 配置 vitest 分层（单元、集成、Linux 专有、端到端）和根目录命令 `test:related`、`test:full`、`test:vm`、`test:e2e`；验证：用 vitest 的 `list` 确认各命令只收集到对应层，在 Windows 上收集不到 Linux 专有测试，未设置 `MOOR_E2E=1` 时端到端测试不运行
- [x] 1.4 test-kit 实现运行编号、`moor-test-<运行编号>-*` 临时目录和 pid 文件、子进程登记和按 PID 清理、全局准备阶段清理残留；验证：单元测试覆盖"进程已不在的残留目录被删除、进程还在的不碰"
- [x] 1.5 需用户：把测试命令和设计决策 3、4、5 的结论回填到 `CLAUDE.md` 的测试规则（改 `CLAUDE.md` 先经用户同意）；验证：`CLAUDE.md` 里的命令与 `package.json` 的脚本一致
- [x] 1.6 功能审查和安全审查通过，记录写进 `review.md`

## 2. 开发 VM、SDK 验证和录制（需要用户参与）

- [x] 2.1 写 `docs/dev-vm.md`：建 VM、非 root 用户、装 Node 和 pnpm 和 claude、sshd 只允许密钥登录、宿主机防火墙规则、宿主机地址用 `mshome.net` 或 IP；验证：用户照着文档能完成 2.2
- [x] 2.2 需用户：按文档建好开发 VM，并在 VM 里登录 Claude 订阅；验证：宿主机能用密钥 ssh 登录 VM，VM 里 `claude --version` 输出文档写明的版本
- [x] 2.3 实现 `pnpm test:vm`：把工作区同步到开发 VM、按需装依赖、在 VM 里跑 Linux 专有测试；验证：宿主机运行 `pnpm test:vm`，在 VM 里收集到 Linux 专有测试层并全部通过
- [x] 2.4 test-kit 实现录制旁路（包装真实的 claude 子进程，把双方 stdio 逐行记成 JSONL），以及 `scripts/redact-recording.ts`；验证：单元测试覆盖脱敏后邮箱、组织 ID、会话 ID 和形似 token 的字符串都被替换
- [x] 2.5 需用户：写 `scripts/sdk-spike.ts`，经用户同意后在开发 VM 里用 SDK 0.3.330 加消息队列跑两轮对话和一次中断，同时录制；验证：脚本在 VM 里运行成功，跳过审批模式需要的选项和 claude 的版本搭配写进 design.md 和 `docs/dev-vm.md`。跑不通就停下报告用户
- [x] 2.6 需用户：经用户同意后录制设计决策 15 列出的 4 个场景，脱敏后提交到 test-kit 的录制目录；验证：新增的单元测试扫描全部已提交的录制文件，查不到邮箱和 token 形式的字符串
- [x] 2.7 功能审查和安全审查通过，记录写进 `review.md`

## 3. 协议包（wire-protocol）

- [x] 3.1 按设计决策 7 修改 `docs/architecture.md` 3.3：上行指令改为 RPC，单独提交；验证：3.3 与 design.md 的 RPC 方法列表一致
- [x] 3.2 派子代理按 `specs/wire-protocol` 写场景测试，放在 `packages/protocol/test/scenarios/wire-protocol/`；验证：测试能运行，并且因为还没有实现而失败
- [x] 3.3 实现帧的 schema 和校验、RPC 方法和 `ctl` 类型的定义、错误码、帧大小上限，补单元测试；验证：单项测试（相关单元测试加 wire-protocol 场景测试）全部通过
- [x] 3.4 功能审查和安全审查通过，记录写进 `review.md`

## 4. 管理端网关（gateway-routing）

- [x] 4.1 实现管理端的 CA 和服务器证书生成，以及 `scripts/dev-init.ts`（生成 `.dev/` 下的证书、各端 token 和只存哈希的 `manager.json`）；验证：单元测试确认生成的证书能通过 Node 的 TLS 校验、SAN 包含给定主机名；dev-init 写出的文件都在 `.gitignore` 范围内
- [ ] 4.2 test-kit 实现网关测试脚手架：临时 CA、随机端口、临时配置，以及模拟中转端和客户端的测试连接；验证：用它启动管理端并完成一次握手的单元测试通过
- [ ] 4.3 派子代理按 `specs/gateway-routing` 写场景测试，放在 `manager/test/scenarios/gateway-routing/`；同时按 `specs/wire-protocol` 写管理端连接层面的场景测试，放在 `manager/test/scenarios/wire-protocol/`（非法帧后连接保持、带 id 的非法请求收到错误响应、超大帧关闭发送方连接而其他连接照常服务）；验证：测试能运行并失败
- [ ] 4.4 实现 HTTPS 加 WebSocket 服务、两个接入路径的鉴权（哈希加固定时间比较）、日志脱敏，ws 的 `maxPayload` 设为协议包的 `MAX_FRAME_BYTES`；转发前按实际编码结果检查改写后的帧不超过 `FORWARDED_FRAME_MAX_BYTES`（设计决策 7）；验证：鉴权相关的单元测试和场景测试通过，另有单元测试用写满 `1e20` 的 16 MiB 请求和响应确认：重新编码后超限的请求回 `BAD_REQUEST`、响应回 `INTERNAL`，都不转发，中转端和使用端的连接不断
- [ ] 4.5 实现路由：连接 ID、请求 ID 改写、事件投递检查、`client_gone`、`agent_status`、`AGENT_OFFLINE`、同一中转端重复连接替换、管理端侧心跳；处理帧时的未预料异常回 `INTERNAL`，不带异常内容；每条连接的接收限速（设计决策 11：解码前计数，使用端超限 1008 关闭，中转端超限暂停读取、按序排队、暂停期间不判心跳超时，`limits` 配置校验）；验证：gateway-routing 和管理端的 wire-protocol 场景测试全部通过，另有单元测试确认异常带路径和堆栈时响应里没有这些内容，令牌桶和 `limits` 校验的单元测试通过，限速日志里没有帧内容
- [ ] 4.6 功能审查和安全审查通过，记录写进 `review.md`

## 5. 中转端连接（agent-connection）

- [ ] 5.1 派子代理按 `specs/agent-connection` 写场景测试，放在 `agent/test/scenarios/agent-connection/`（"中转端不开放端口"放在第 9 组的端到端测试里）；验证：测试能运行并失败
- [ ] 5.2 实现中转端配置读取（管理端地址、CA、token 文件、claude 路径、shell）、WSS 连接和 CA 校验、退避重连、心跳、RPC 方法分发（`maxPayload` 和解码上限设为 `FORWARDED_FRAME_MAX_BYTES`，发出的帧不超过 `MAX_FRAME_BYTES`；方法处理抛出的未预料异常回 `INTERNAL`，不带异常内容）；验证：退避算法的单元测试和 agent-connection 场景测试通过，另有单元测试确认非法帧后连接保持、处理方法抛出带路径和堆栈的异常时响应是 `INTERNAL` 且不含这些内容
- [ ] 5.3 功能审查和安全审查通过，记录写进 `review.md`

## 6. exec（agent-exec）

- [ ] 6.1 派子代理按 `specs/agent-exec` 写场景测试，放在 `agent/test/scenarios/agent-exec/`，"超时后整组结束"写成 Linux 专有测试；验证：测试能运行并失败
- [ ] 6.2 实现 exec：检查 cwd、用独立进程组启动、超时整组结束、输出上限和 UTF-8 解码，以及设计决策 10 的两处截短（解码后超过 8 MiB、整条响应超过帧上限）；验证：宿主机上的单项测试通过，`pnpm test:vm` 里的 Linux 专有测试通过
- [ ] 6.3 功能审查和安全审查通过，记录写进 `review.md`

## 7. 模拟 claude 回放（不写场景测试）

- [ ] 7.1 test-kit 实现回放：假子进程、按脚本应答、`request_id` 等动态字段替换、故障注入（在某行退出、在某行前延迟、把某行换成编码后超过帧上限或嵌套超过协议深度的消息，供 session-event-stream 的两个占位事件场景使用），注入故障的脚本在文件头注明依据；验证：单元测试用 2.6 的录制驱动真实的 SDK `query()` 跑完单轮和两轮对话
- [ ] 7.2 功能审查和安全审查通过，记录写进 `review.md`

## 8. 中转端会话和事件流（agent-session、session-event-stream）

- [ ] 8.1 摘用 orca 的用户消息队列和中断超时处理，按 `CLAUDE.md` 标注来源，新建 `THIRD_PARTY_NOTICES`；验证：队列 push、fail、end 的单元测试通过
- [ ] 8.2 派子代理按 `specs/agent-session` 和 `specs/session-event-stream` 写场景测试，分别放在 `agent/test/scenarios/` 下对应的目录；验证：测试能运行并失败
- [ ] 8.3 实现事件编号、超限消息换成 `moor_event_omitted` 占位事件、内存环形缓冲、`session.subscribe` 的补发和实时推送、`STREAM_GAP`、多个订阅、收到 `client_gone` 后取消订阅；验证：环形缓冲和订阅的单元测试通过
- [ ] 8.4 实现 `session.open`、`send`、`interrupt`、`close`、`list`，状态转换，claude 进程退出的处理，跳过审批模式；验证：agent-session 和 session-event-stream 全部场景测试通过
- [ ] 8.5 功能审查和安全审查通过，记录写进 `review.md`

## 9. client-core 和命令行客户端（cli-client）

- [ ] 9.1 派子代理按 `specs/cli-client` 写场景测试，放在 `packages/cli/test/scenarios/cli-client/`，以子进程方式运行 CLI，连 test-kit 启动的管理端、中转端和模拟 claude；验证：测试能运行并失败
- [ ] 9.2 实现 client-core：连接和退避重连（鉴权失败不重连）、带超时的 RPC、订阅和最后序号、重新订阅、`STREAM_GAP` 回调，`maxPayload` 和解码上限设为 `FORWARDED_FRAME_MAX_BYTES`，发出的帧不超过 `MAX_FRAME_BYTES`；验证：client-core 单元测试通过，其中包括：收到非法帧和二进制消息时丢弃、连接保持；收到超大帧时关闭连接；用 `parseResult` 和 `parseStreamGapData` 校验 result 和 data，不合格的不进回调
- [ ] 9.3 实现命令行客户端：`chat`、`exec`、`sessions` 三个子命令，token 只从环境变量或文件读取，Ctrl+C 的中断和退出，显示去重；验证：cli-client 全部场景测试通过
- [ ] 9.4 功能审查和安全审查通过，记录写进 `review.md`

## 10. 全量测试和端到端验收

- [ ] 10.1 跑全量基准测试 `pnpm test:full`（包括 `pnpm test:vm`）；验证：全部通过
- [ ] 10.2 派子代理按 P0 验收项（发消息、流式收回复、中途中断、断线重连后补发、执行一条 exec）和"中转端不开放端口"写端到端测试；验证：测试能在 `MOOR_E2E=1` 下运行
- [ ] 10.3 需用户：经用户同意后，在开发 VM 加真实 claude 的环境下跑端到端测试；验证：`pnpm test:e2e` 全部通过
- [ ] 10.4 功能审查和安全审查通过，记录写进 `review.md`

## Workflow follow-up

- 全量测试和端到端测试都通过后，向用户报告；用户确认后在分支上归档变更，再用 `git merge --no-ff` 合回 main。
- 合并提交的说明写明：变更名、包含的功能、全量测试和端到端测试的结果，以及审查记录的位置。
