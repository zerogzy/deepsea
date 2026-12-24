## MODIFIED Requirements

### Requirement: 停止时一并停掉后台任务

`session.interrupt` 的参数 SHALL 可带 `stopTasks`，取布尔值，不带时为 `false`。为 `false` 时行为不变。

为 `true` 时，中转端按顺序做两件事：
1. 先中断进行中的轮次，没有进行中的轮次就跳过；
2. 再对会话当前每个在跑的后台任务（`ambient` 的不算）发出停止指令，每条指令都等 claude 回应后再发下一条，全部发完后返回 `{}`。

中断或某个任务的停止指令被 claude 拒绝或超时，中转端 MUST 照样做完其余的步骤，最后返回 `CONTROL_FAILED`：`data.reason` 取第一个失败的原因，`data.step` 是它发生在哪一步（`interrupt` 或 `stop_task`）。会话已休眠时没有后台任务，返回 `{}`，不启动 claude 进程。

#### Scenario: 回复进行中停止
- **WHEN** claude 正在回复，另有两个后台任务在跑，客户端以 `stopTasks` 为 `true` 调用 `session.interrupt`
- **THEN** RPC 返回 `{}`；claude 先收到中断请求，再依次收到两个任务的停止指令；事件流出现这一轮的 `result` 和两个任务 `status` 为 `stopped` 的结束通知；之后 `session.list` 里这个会话的 `backgroundTasks` 为 0

#### Scenario: 空闲时停掉后台任务
- **WHEN** 一轮已经结束、claude 还有一个后台任务在跑，客户端以 `stopTasks` 为 `true` 调用 `session.interrupt`
- **THEN** RPC 返回 `{}`；claude 没有收到中断请求，只收到这个任务的停止指令；事件流出现这个任务 `status` 为 `stopped` 的结束通知

#### Scenario: 停止指令被拒绝
- **WHEN** 会话有两个在跑的后台任务，claude 拒绝了第一个任务的停止指令，客户端是以 `stopTasks` 为 `true` 调用的 `session.interrupt`
- **THEN** claude 仍收到第二个任务的停止指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `rejected`，`data.step` 为 `stop_task`

#### Scenario: 中断被拒绝
- **WHEN** claude 正在回复，另有一个后台任务在跑，claude 拒绝了中断请求，客户端是以 `stopTasks` 为 `true` 调用的 `session.interrupt`
- **THEN** claude 仍收到这个任务的停止指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `rejected`，`data.step` 为 `interrupt`

#### Scenario: 中断超时
- **WHEN** claude 正在回复，另有一个后台任务在跑，claude 对中断请求一直不回应，客户端是以 `stopTasks` 为 `true` 调用的 `session.interrupt`
- **THEN** 中断等满超时后，claude 仍收到这个任务的停止指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `timeout`，`data.step` 为 `interrupt`

#### Scenario: 不带 stopTasks 时中断失败
- **WHEN** claude 正在回复，另有一个后台任务在跑，claude 拒绝了中断请求，客户端调用 `session.interrupt` 时没带 `stopTasks`
- **THEN** claude 没有收到停止任务的指令；RPC 返回错误码 `CONTROL_FAILED`，`data.reason` 为 `rejected`，`data.step` 为 `interrupt`

#### Scenario: 休眠时停止
- **WHEN** 客户端对一个已休眠的会话以 `stopTasks` 为 `true` 调用 `session.interrupt`
- **THEN** RPC 返回 `{}`，会话仍为 `dormant`，没有启动 claude 进程

#### Scenario: stopTasks 不是布尔值
- **WHEN** 客户端调用 `session.interrupt`，`stopTasks` 为字符串 `yes`
- **THEN** 返回错误码 `BAD_REQUEST`，不向 claude 发出任何请求
