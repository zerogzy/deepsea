# session-event-stream Specification

## Purpose

规定会话事件怎样编号、订阅和补发：客户端断线重连后，按最后收到的序号接着订阅，既不丢事件也不重复；超出保留范围时明确告知，而不是悄悄丢掉。

## Requirements

### Requirement: 会话事件连续编号

中转端 SHALL 给每个会话产生的每条事件分配序号 `seq`：从 1 开始，每条加 1，不跳号、不重复。事件包括 claude 产生的全部消息（含流式增量）和中转端追加的会话状态事件。

#### Scenario: 一轮回复的事件
- **WHEN** 客户端订阅一个会话后发送一条消息，这一轮正常结束
- **THEN** 客户端收到的事件序号连续递增；先收到流式增量事件，然后是完整的回复消息，最后是这一轮的 `result` 消息

### Requirement: 事件原样转发

中转端 SHALL 把 claude 产生的每条消息原样放进事件的 `msg` 字段，不改动其内容；中转端自己追加的事件 `type` 以 `moor_` 开头，不与 claude 的消息类型冲突（按线上格式合成的审批请求 `control_request` 除外，见 session-approval）。

唯一的例外：一条消息放进事件帧后超过帧大小上限，或 JSON 嵌套超过协议允许的深度时，中转端 SHALL 改为发送占位事件：超过大小上限时为 `{"type":"moor_event_omitted","reason":"too_large","bytes":<原消息编码成 JSON 后按 UTF-8 的字节数>}`；嵌套过深时为 `{"type":"moor_event_omitted","reason":"too_deep"}`，不带 `bytes`（中转端不编码过深的消息，算不出字节数）。序号照常占用，补发时也发占位事件。中转端 MUST NOT 发出会被对端按超限拒收的事件帧。

#### Scenario: 转发 claude 的消息
- **WHEN** claude 产生一条消息
- **THEN** 客户端收到的事件 `msg` 与这条消息的 JSON 内容相同

#### Scenario: 超过上限的消息换成占位事件
- **WHEN** claude 产生一条放进事件帧后超过帧大小上限的消息
- **THEN** 客户端收到这个序号的占位事件，`reason` 为 `too_large`，`bytes` 为原消息的字节数；中转端和管理端的连接不断开，之后的事件照常送达

#### Scenario: 嵌套过深的消息换成占位事件
- **WHEN** claude 产生一条 JSON 嵌套超过协议允许深度的消息
- **THEN** 客户端收到这个序号的占位事件，`reason` 为 `too_deep`，不带 `bytes` 字段，序号不跳号

#### Scenario: 合成的审批请求和 claude 的消息一样编号
- **WHEN** 一轮对话中 claude 请求批准一次工具调用
- **THEN** 合成的 `control_request` 事件和 claude 的消息按产生的先后连续编号，补发时同样补发

### Requirement: 按序号订阅并补发

中转端 SHALL 提供 `session.subscribe` RPC，参数是 `sid` 和 `afterSeq`。中转端先按顺序补发保留范围内所有序号大于 `afterSeq` 的事件，再推送之后产生的新事件；补发和实时推送之间 MUST 不丢、不重复。

#### Scenario: 从头订阅
- **WHEN** 客户端以 `afterSeq` 为 0 订阅一个刚开始、事件都还在保留范围内的会话
- **THEN** 客户端从序号 1 开始按顺序收到全部事件，之后继续收到新事件

#### Scenario: 断线重连后接着订阅
- **WHEN** 客户端收到序号 n 后断线，期间会话又产生了若干事件，客户端重连后以 `afterSeq` 为 n 订阅
- **THEN** 客户端从序号 n+1 开始收到全部事件，没有重复，也没有缺失

#### Scenario: 同一连接重复订阅
- **WHEN** 同一个客户端连接对同一个会话再次调用 `session.subscribe`
- **THEN** 以最后一次订阅为准，从新的 `afterSeq` 之后补发；该连接不会因为两次订阅而收到重复的实时事件

#### Scenario: afterSeq 超过最新序号
- **WHEN** 客户端订阅时 `afterSeq` 大于该会话的最新序号
- **THEN** 返回错误码 `BAD_REQUEST`

### Requirement: 超出保留范围时报告缺口

中转端 SHALL 在内存里为每个会话保留最近的事件，默认最多 10000 条。客户端请求的事件已经不在保留范围内时，中转端 MUST 返回 `STREAM_GAP` 错误，并在 `data.oldestSeq` 里给出当前保留的最早序号，不得只补发剩下的部分而不告知。

#### Scenario: 请求的事件太旧
- **WHEN** 会话已经产生的事件超过保留上限，客户端以早于保留范围的 `afterSeq` 订阅
- **THEN** 返回错误码 `STREAM_GAP`，`data.oldestSeq` 为当前保留的最早序号

### Requirement: 多个客户端可以同时订阅

同一个会话 SHALL 允许多个客户端连接同时订阅，每个订阅各自收到完整、有序的事件。

#### Scenario: 两个客户端同时订阅
- **WHEN** 两个客户端连接都订阅了同一个会话，会话产生新事件
- **THEN** 两个连接都收到这条事件，序号相同

### Requirement: 客户端断开后取消其订阅

客户端连接断开后，管理端 SHALL 通知中转端，中转端随即取消该连接的所有订阅，不再为它发送事件。

#### Scenario: 客户端断开
- **WHEN** 一个已订阅会话的客户端连接断开
- **THEN** 中转端取消它的订阅；会话之后产生的事件不再发往这个连接，其他订阅不受影响
