# session-idle-reclaim Specification

## Purpose

规定中转端什么时候结束会话的常驻 claude 进程、会话怎样进入休眠，以及休眠后怎样在下一条消息时自动接上，让空闲的进程不一直占着 VM 内存，对话和事件也不丢。

## Requirements

### Requirement: 空闲的会话安静一段时间后休眠

会话没有进行中的轮次、没有待回答的请求、也没有在跑的后台任务（`ambient` 的不算），并且距最后一次活动满空闲时长（默认 30 分钟）时，中转端 SHALL 结束它的 claude 进程，会话转为 `dormant`，事件流追加 `{"type":"deepsea_session_state","state":"dormant","reason":"idle"}`。有没有使用端订阅不影响这条规则。活动指会话产生事件，或者收到对它的 `send`、`answer`、`interrupt` 和控制指令。

#### Scenario: 空闲满时长后休眠
- **WHEN** 空闲时长配置为 T，会话的一轮对话结束后再没有活动
- **THEN** claude 进程退出，事件流出现 `{"type":"deepsea_session_state","state":"dormant","reason":"idle"}`，时间不早于这一轮最后一条事件之后 T；`session.list` 里这个会话的状态为 `dormant`

#### Scenario: 有订阅者照样休眠
- **WHEN** 空闲时长配置为 T，一个使用端一直订阅着空闲的会话
- **THEN** 满 T 后会话照样休眠，订阅者收到休眠事件，订阅不断开

#### Scenario: 有活动时重新计时
- **WHEN** 空闲时长配置为 T，会话空闲了不到 T 时客户端调用了 `session.setModel`
- **THEN** 会话不在原来的时刻休眠，休眠时间不早于这次 `session.setModel` 之后 T

#### Scenario: 轮次进行中不休眠
- **WHEN** 空闲时长配置为 T，一轮对话进行中有一段超过 T 的时间没有产生事件
- **THEN** 会话不休眠，claude 进程不退出，这一轮照常结束

#### Scenario: 有后台任务时不休眠
- **WHEN** 空闲时长配置为 T，一轮对话结束时 claude 还有一个后台任务在跑
- **THEN** 后台任务结束之前会话不休眠；任务结束后再安静满 T，会话才休眠

### Requirement: 只在等回答时的等待上限

会话只在等审批或提问的回答（有待回答的请求，没有在跑的后台任务）时，中转端 MUST NOT 按空闲时长回收。没有使用端订阅这个会话时，从最后一个订阅者离开起（从来没有订阅者的，从会话打开或被接上时起）满等待上限（默认 24 小时），中转端 SHALL 作废待回答的请求、结束 claude 进程，会话转为 `dormant`，事件流追加 `{"type":"deepsea_session_state","state":"dormant","reason":"unattended"}`。管理端的审计订阅（cid 为 `mgr`）不算订阅者。中转端 MUST NOT 替用户回答。

#### Scenario: 有人订阅时一直等
- **WHEN** 空闲时长和等待上限都配置得很短，会话有一个待回答的请求，一个使用端一直订阅着
- **THEN** 超过这两个时长后，会话仍不休眠，claude 进程不退出；这时回答请求，这一轮照常继续并结束

#### Scenario: 没人订阅满上限后休眠
- **WHEN** 等待上限配置为 U，会话有一个待回答的请求，最后一个订阅者断开
- **THEN** 断开满 U 之后，事件流依次出现这个请求的 `{"type":"deepsea_request_settled","request_id":<请求 ID>,"outcome":"cancelled"}` 和 `{"type":"deepsea_session_state","state":"dormant","reason":"unattended"}`，claude 进程退出；之后回答这个请求返回 `NO_SUCH_REQUEST`

#### Scenario: 订阅者回来后不再计时
- **WHEN** 等待上限配置为 U，会话有一个待回答的请求，最后一个订阅者断开后不到 U，又有一个使用端订阅了这个会话
- **THEN** 断开满 U 时会话不休眠，请求仍可回答

#### Scenario: 离开时还没有请求
- **WHEN** 等待上限配置为 U，最后一个订阅者离开时轮次还在进行、没有待回答的请求，离开超过 U 之后才出现一个请求
- **THEN** 请求出现后，会话立即按无人值守休眠，这个请求被作废

#### Scenario: 只有审计订阅时照样计时
- **WHEN** 等待上限配置为 U，会话有一个待回答的请求，最后一个使用端订阅者断开，管理端以 cid `mgr` 的订阅一直在
- **THEN** 断开满 U 之后，会话按无人值守休眠，这个请求被作废

### Requirement: 休眠的会话收到消息时自动接上

休眠的会话 SHALL 照常接受 `session.send`：中转端以接续该会话 Claude 对话的方式启动新的 claude 进程，再把消息交给它。会话的 `sid` 不变，事件序号接着休眠前的继续编，事件缓冲保留休眠前的事件。新进程沿用会话当前的模型、effort 和权限模式（见 session-control）。

#### Scenario: 休眠后发消息
- **WHEN** 客户端向一个已休眠的会话发送一条消息
- **THEN** RPC 返回成功；中转端启动一个新的 claude 进程，接续这个会话的 Claude 对话；事件序号接着休眠事件往后编，这一轮正常回复并以 `result` 结束

#### Scenario: 休眠后从头订阅
- **WHEN** 客户端以 `afterSeq` 为 0 订阅一个已休眠、事件都还在保留范围内的会话
- **THEN** 依次收到休眠前的全部事件和休眠事件，序号连续

#### Scenario: 回收进行中收到消息
- **WHEN** 会话正在因空闲被回收、旧的 claude 进程还没退出时，客户端发送一条消息
- **THEN** RPC 返回成功；旧进程退出后启动新进程处理这条消息，任何时刻最多只有一个 claude 进程在为这个会话运行；这一轮正常回复

### Requirement: 回收时长可以配置

空闲时长和等待上限 SHALL 能在中转端配置里分别设置，单位毫秒，取值为 0 到 2147483647 的整数，0 表示永不按这条规则回收；不在配置里的取默认值：空闲时长 30 分钟，等待上限 24 小时。管理端 SHALL 在中转端连上时和管理员修改设置时，用 `agent.setReclaim` 下发后台设置的两项时长；中转端收到后立即对所有会话按新值重算到期时刻。配置里的值只作还没收到下发时的默认值。

#### Scenario: 空闲时长为 0
- **WHEN** 空闲时长配置为 0，会话一轮对话结束后一直没有活动
- **THEN** 会话一直不休眠

#### Scenario: 等待上限为 0
- **WHEN** 等待上限配置为 0，会话有一个待回答的请求，没有任何订阅者
- **THEN** 会话一直不休眠，请求一直可以回答

#### Scenario: 配置的值不合法
- **WHEN** 中转端配置里的空闲时长或等待上限是负数、小数或超过 2147483647
- **THEN** 中转端启动失败，错误信息写明是哪个字段不合法，不连接管理端

#### Scenario: 下发更短的空闲时长
- **WHEN** 中转端配置的空闲时长为 30 分钟，一个会话已经空闲了 2 分钟，管理端下发空闲时长 1 分钟
- **THEN** `agent.setReclaim` 返回 `{}`；会话立即休眠，事件流出现 `reason` 为 `idle` 的休眠事件

#### Scenario: 下发的值不合法
- **WHEN** 管理端下发的空闲时长为 -1
- **THEN** `agent.setReclaim` 返回 `BAD_REQUEST`；之后仍按原来的时长回收

#### Scenario: 连上时下发
- **WHEN** 后台设置的空闲时长为 5 分钟，中转端连上管理端
- **THEN** 管理端发出一次 `agent.setReclaim`，参数里 `idleMs` 为 300000
