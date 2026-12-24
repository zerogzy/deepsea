# usage-report Specification

## Purpose

规定用量报表的两份来源和统计口径：以管理端从经过它的 `result` 统计的为准，中转端扫会话记录上报的另列一栏；按子账号、VM、模型、天统计 token 和美元，只在后台看。

## Requirements

### Requirement: 管理端自己统计用量

管理端 SHALL 从审计订阅收到的每条 `result` 统计用量：按 `modelUsage` 里的每个模型，把输入、输出、缓存读、缓存写的 token 数和美元，加到（子账号、VM、模型、UTC 日期）这一格上。子账号取这一刻 VM 分配给的子账号，没分配的记为空。同一会话的同一序号只统计一次。

#### Scenario: 一轮用了两个模型
- **WHEN** 一条 `result` 的 `modelUsage` 里有 `claude-haiku-x`（输入 100、输出 20）和 `claude-sonnet-x`（输入 300、输出 50、缓存读 1000）
- **THEN** 报表里这一天、这个子账号、这台 VM 下，两个模型各一行，数字和 `modelUsage` 一致

#### Scenario: 重新订阅不重复统计
- **WHEN** 审计订阅断开后从更早的序号重新订阅，同一条 `result` 又收到一次
- **THEN** 报表里的数字只算了一次

#### Scenario: 没有 modelUsage
- **WHEN** 一条 `result` 没有 `modelUsage`，只有 `usage` 和 `total_cost_usd`
- **THEN** 这些数字记在模型为 `unknown` 的一行上

### Requirement: 中转端上报的用量

中转端 SHALL 提供 `agent.usage`，扫描 VM 里的 claude 会话记录（含 exec 里跑的 `claude -p` 留下的），按（UTC 日期、模型）返回四类 token 和按价格表算的美元，同一条记录只算一次。管理端每小时取一次，按（VM、日期、模型）存，新的结果替换旧的。

#### Scenario: 扫到 exec 里跑的 claude
- **WHEN** VM 里有一段会话记录来自 `claude -p`，没有经过任何会话事件
- **THEN** `agent.usage` 的结果里包含它的 token；管理端自己统计的那份里没有

#### Scenario: 同一条记录出现两次
- **WHEN** 会话记录里同一条 assistant 消息因为接续写了两遍
- **THEN** `agent.usage` 只算一次

### Requirement: 用量报表

后台 SHALL 提供用量报表，可以按子账号、VM、模型和日期范围筛选。每行给出管理端统计的四类 token 和美元，另列中转端上报的同样几项，这一栏标"VM 上报，含 exec 里跑的 claude，可能不准"。使用端入口上没有用量报表的接口。

#### Scenario: 两份数字并列
- **WHEN** 管理员查某一天某台 VM 的用量
- **THEN** 每个模型一行，同时有管理端统计的和 VM 上报的数字，后者的栏目名里有"VM 上报"

#### Scenario: 按子账号筛选
- **WHEN** `alice` 和 `bob` 都有用量，管理员按 `alice` 筛选
- **THEN** 结果里只有 `alice` 名下的行
