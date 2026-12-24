## MODIFIED Requirements

### Requirement: 管理端专用的方法和保留的 cid

以下方法 SHALL 只由管理端发给中转端，请求的 cid 固定为保留值 `mgr`：`agent.signIn.start`、`agent.signIn.submit`、`agent.signIn.cancel`、`agent.logout`、`agent.health`、`agent.usage`、`agent.setReclaim`、`agent.upgrade.begin`、`agent.upgrade.chunk`、`agent.upgrade.commit`、`agent.upgrade.abort`。管理端分配给使用端连接的 cid MUST NOT 是 `mgr`。中转端收到 cid 不是 `mgr` 的这类请求，SHALL 回 `UNKNOWN_METHOD`，不执行。

#### Scenario: cid 不对的管理端方法
- **WHEN** 中转端收到 `{"ch":"rpc","id":"m1","method":"agent.logout","params":{},"cid":"c3"}`
- **THEN** 回 `id` 为 `m1`、错误码为 `UNKNOWN_METHOD` 的响应；没有执行退出登录

#### Scenario: 管理端发来的方法
- **WHEN** 中转端收到 cid 为 `mgr` 的 `agent.health` 请求
- **THEN** 照常执行并回结果

#### Scenario: 使用端连接的 cid
- **WHEN** 管理端接受了 100 条使用端连接
- **THEN** 这些连接的 cid 都不是 `mgr`

#### Scenario: 使用端调不到升级的方法
- **WHEN** 中转端收到 cid 为 `c3` 的 `agent.upgrade.begin`、`agent.upgrade.chunk`、`agent.upgrade.commit` 或 `agent.upgrade.abort` 请求
- **THEN** 每一个都回 `UNKNOWN_METHOD`；暂存目录里没有建任何文件，升级脚本没有被调用

#### Scenario: 管理端不转发使用端发来的升级方法
- **WHEN** 一个使用端向管理端发 `agent.upgrade.begin` 请求
- **THEN** 管理端回 `UNKNOWN_METHOD`，没有转发给中转端

## ADDED Requirements

### Requirement: P3b 新增的错误码

在已有的错误码之外，P3b SHALL 新增 `UPGRADE_FAILED`：中转端升级失败，`data.reason` 为 `unsupported`、`busy`、`bad_offset`、`too_large`、`bad_package`、`not_started`、`script_failed` 之一（见 agent-upgrade）。格式和其余错误码相同，MUST NOT 含升级包的内容。

#### Scenario: 管理端认得 UPGRADE_FAILED
- **WHEN** 管理端收到中转端回的错误码为 `UPGRADE_FAILED`、`data` 为 `{"reason":"bad_package"}` 的响应
- **THEN** 该响应通过校验，调用方拿到错误码 `UPGRADE_FAILED` 和原因 `bad_package`

#### Scenario: 原因不在列表里
- **WHEN** 管理端收到错误码为 `UPGRADE_FAILED`、`data.reason` 为 `whatever` 的响应
- **THEN** 调用方拿到错误码 `UPGRADE_FAILED`，原因按未知处理，这次升级记为失败

### Requirement: 升级方法的参数

`agent.upgrade.begin` 的参数 SHALL 是 `{version, size, sha256}`：`version` 是 16 个小写十六进制字符，`size` 是 1 到 67108864 的整数，`sha256` 是 64 个小写十六进制字符。`agent.upgrade.chunk` 的参数是 `{offset, data}`：`offset` 是非负整数，`data` 是 base64 字符串，解出来 1 到 1048576 字节，结果是 `{received}`。`agent.upgrade.commit`、`agent.upgrade.abort` 的参数和结果都是 `{}`。不合规的参数回 `BAD_REQUEST`。

#### Scenario: chunk 太大
- **WHEN** 中转端收到 `data` 解出来超过 1048576 字节的 `agent.upgrade.chunk`
- **THEN** 回 `BAD_REQUEST`，已收到的字节数不变

#### Scenario: data 不是 base64
- **WHEN** 中转端收到 `data` 为 `***` 的 `agent.upgrade.chunk`
- **THEN** 回 `BAD_REQUEST`

#### Scenario: 合规的 chunk
- **WHEN** `begin` 之后中转端收到 `offset` 为 0、`data` 解出来 262144 字节的 `agent.upgrade.chunk`
- **THEN** 回 `{"received":262144}`
