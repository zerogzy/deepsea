# Proposal

## Why

P1c 要把 claude-remote 导入成使用端。claude-remote 依赖的几项会话能力，P0 的中转端都还没有：
- 接上一个旧对话（resume）；
- 审批工具调用、回答提问、确认计划；
- 切模型、切 effort、切权限模式、停后台任务。

另外，已定决策里的"空闲 30 分钟回收 claude 进程，之后用 resume 接续"也还没实现。现在直接导入使用端，原计划 P1 的验收项有一半没法验，所以先在中转端补齐这些能力，用命令行客户端验收（`docs/architecture.md` 第 7 节 P1a）。

## What Changes

- 会话可以接上旧对话：
  - `session.open` 可以带 `resume`（Claude 对话 ID）、权限模式和 effort；
  - 返回值增加 `claudeSessionId`；
  - 同一个 Claude 对话同时只有一个 claude 进程：打开一个正在运行的对话时直接接上，不另起进程。
- claude 的会话记录写进 VM 磁盘：P0 关掉它，是为了防止 VM 再分配后记录留给下一个人；已定决策是 VM 只分配一次，这个理由不再成立。
- 空闲回收，规则照搬 orca：
  - 轮次或后台任务在跑时不回收；
  - 什么都没在做，安静 30 分钟后结束 claude 进程，会话转为休眠，事件缓冲保留；
  - 只在等审批或提问时：有人订阅就一直等；没人订阅的话，最后一个订阅者离开满 24 小时后结束进程，不自动拒绝；
  - 休眠后的下一条消息自动用 resume 接上；
  - 两个时长都可以在中转端配置里改，填 0 表示永不回收。
- 审批和提问：
  - 中转端提供 SDK 的 `canUseTool` 回调，把每个请求按 claude stream-json 的线上格式合成为 `control_request` 事件；
  - 使用端用新的 `session.answer` RPC 回答；
  - 多个使用端同时订阅时，先回答的生效；
  - 请求被回答或作废后，追加 `moor_request_settled` 事件，所有订阅者都能收到。
- 控制指令：新增 `session.setModel`、`session.setEffort`、`session.setPermissionMode`、`session.stopTask`。会话休眠时，切模型、effort 和权限模式先记下，下次接上时生效。
- **BREAKING**（只影响 P0 的命令行客户端和测试）：
  - 会话不再固定跳过审批，权限模式由使用端按会话选择，默认 `auto`，和 claude-remote 一致；
  - `session.list` 的状态增加 `dormant`（已休眠）；
  - `moor_session_state` 事件增加 `dormant` 状态；
  - 新增错误码 `NO_SUCH_CONVERSATION`、`NO_SUCH_REQUEST`、`CONTROL_FAILED`。
- 命令行客户端：
  - 新增参数 `--resume`、`--permission-mode`、`--effort`；
  - 对话中能回答审批、提问和计划确认；
  - 以冒号开头的行作为控制指令（`:model`、`:effort`、`:mode`、`:stop`）；
  - 会话列表显示 Claude 对话 ID 和待回答的请求数。
- 测试手段：
  - 新录一组真实 claude 的场景：审批、提问、计划、控制指令、后台任务、resume；
  - 回放支持按顺序给多次启动各配一份录制、核对审批回答是允许还是拒绝、替换会话 ID。

不在本变更范围内：
- 文件 RPC、`stream` 通道、`execStream`（P1b）；
- 使用端导入（P1c）；
- SDK 的 `onUserDialog` 对话框；
- 模型列表、上下文用量、MCP 状态（claude-remote 本来就经 exec 获取）；
- 中转端重启后自动恢复会话：使用端从会话记录重新加载历史，再用 resume 接上；
- 磁盘事件日志：不做，从 `docs/architecture.md` 3.3 删掉。

## Capabilities

### New Capabilities

- `session-approval`：审批和提问。请求怎样合成为事件、怎样回答、先回答的生效、请求作废时的通知。
- `session-idle-reclaim`：空闲回收。什么时候回收 claude 进程、休眠状态、等待回答时的上限、休眠后自动接上。
- `session-control`：会话控制指令。切模型、切 effort、切权限模式、停后台任务，以及会话休眠时这些设置的保留。

### Modified Capabilities

- `agent-session`：
  - 开会话增加 resume、权限模式和 effort，返回 Claude 对话 ID，同一对话不重复起进程；
  - "复用同一个 claude 进程"改为只在回收之前成立；
  - 关闭和列出会话要处理休眠状态，列表增加 Claude 对话 ID 和待回答请求数；
  - 删除"P0 会话不经过工具审批"，改为按会话选择权限模式。
- `session-event-stream`：中转端追加的事件 `type` 以 `moor_` 开头，例外是按线上格式合成的 `control_request`。
- `wire-protocol`：错误码增加 `NO_SUCH_CONVERSATION`、`NO_SUCH_REQUEST`、`CONTROL_FAILED`。
- `cli-client`：对话模式增加 resume、权限模式和 effort 参数，能回答审批、提问和计划，有控制指令行；会话列表增加字段。

## Impact

- 代码：
  - `packages/protocol`：新方法的类型和参数 schema、错误码、事件类型；
  - `agent/src/sessions.ts`：会话状态机、resume、回收计时、审批登记、控制指令；
  - `agent/src/agent.ts`、`agent/src/config.ts`：新 RPC 的分发，回收时长的配置项；
  - `packages/cli`：新参数、提示和控制指令；
  - `packages/test-kit`：回放的多次启动、回答核对、会话 ID 替换，新的录制文件；
  - `scripts/sdk-spike.ts`：新的录制场景。
- `manager/`：不用改，网关按方法名原样转发，新方法加进协议包后自动可用。
- 设计文档，跟变更分支一起改：
  - `docs/architecture.md` 3.2：回收规则改成 orca 的做法；
  - 3.3：删掉磁盘事件日志，列出 P1a 的 RPC 方法；
  - 8.3："同时进行的会话数没有上限"改为"不设上限，靠空闲回收"。
- 订阅额度：新录制和端到端测试会用到开发 VM 的订阅额度，每次都先经用户同意。
- 依赖：不新增，SDK 仍是 0.3.330。
