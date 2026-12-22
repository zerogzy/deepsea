## MODIFIED Requirements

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
