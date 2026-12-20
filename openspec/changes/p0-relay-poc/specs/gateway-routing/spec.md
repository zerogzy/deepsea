# Spec Delta

## Purpose

规定管理端网关怎样接入和转发：中转端和客户端两类连接分别鉴权，客户端只能碰到它被绑定的那台中转端，管理端不信任中转端发来的路由信息。P0 用配置文件里的固定 token，P2 换成子账号和分配关系。

## ADDED Requirements

### Requirement: 网关只提供 TLS 连接

管理端 SHALL 只以 WSS 提供服务，使用配置的证书和私钥，TLS 在管理端终结。管理端 MUST NOT 提供不加密的 WebSocket 服务。

#### Scenario: 用不加密的方式连接
- **WHEN** 有人用不加密的 `ws://` 连接管理端端口
- **THEN** 连接失败，不会建立 WebSocket 会话

### Requirement: 中转端连接鉴权

管理端 SHALL 在中转端接入地址上校验握手时出示的 token：匹配配置里某台中转端的 token 才接受，并把连接登记为那台中转端；不匹配则以鉴权失败拒绝握手。token 比较 MUST 用与内容无关的固定时间算法。

#### Scenario: token 错误
- **WHEN** 中转端用错误的 token 连接
- **THEN** 握手被拒绝，返回鉴权失败，不建立 WebSocket 会话

#### Scenario: 同一台中转端重复连接
- **WHEN** 一台中转端已经在线，又有一条使用同一 token 的新连接成功接入
- **THEN** 管理端关闭旧连接，以新连接为准

### Requirement: 客户端连接鉴权和绑定

管理端 SHALL 在客户端接入地址上校验握手时出示的 token。每个客户端 token 在配置里绑定且只绑定一台中转端；不匹配任何客户端 token 的握手以鉴权失败拒绝。中转端 token 不能用于客户端接入地址，反之亦然。

#### Scenario: token 错误
- **WHEN** 客户端用错误的 token 连接
- **THEN** 握手被拒绝，返回鉴权失败

#### Scenario: 拿中转端 token 连客户端接入地址
- **WHEN** 有人用一台中转端的 token 连接客户端接入地址
- **THEN** 握手被拒绝，返回鉴权失败

### Requirement: 客户端只能访问绑定的中转端

管理端 SHALL 把客户端的每个请求只转发给该客户端绑定的中转端，客户端无法通过帧里的任何字段改变目标。客户端 MUST 收不到其他中转端的任何响应或事件。

#### Scenario: 两台中转端各绑一个客户端
- **WHEN** 中转端 A 绑定客户端 a，中转端 B 绑定客户端 b，两边同时对话
- **THEN** a 的请求只到达 A，a 只收到 A 的响应和事件；b 同理

#### Scenario: 客户端在帧里伪造路由字段
- **WHEN** 客户端 a 发出的请求帧里带有指向中转端 B 或其他客户端连接的字段
- **THEN** 这些字段被忽略，请求仍只转发给 A，B 收不到任何东西

### Requirement: 不信任中转端给出的路由

中转端发来的响应和事件，管理端 SHALL 只投递给连到这台中转端、并且确实发过对应请求或订阅了对应会话的客户端连接。指向其他目标的帧 MUST 被丢弃。

#### Scenario: 中转端试图把事件发给别的客户端
- **WHEN** 中转端 B 发出一帧，声称要送给绑定在中转端 A 上的客户端 a
- **THEN** 管理端丢弃这一帧，a 收不到

#### Scenario: 中转端回复不存在的请求
- **WHEN** 中转端发来一个 RPC 响应，其 `id` 不对应任何发往它、尚未完成的请求
- **THEN** 管理端丢弃这个响应

### Requirement: 中转端离线时明确告知客户端

客户端绑定的中转端不在线时，管理端 SHALL 对该客户端的请求返回 `AGENT_OFFLINE`。中转端上线和离线时，管理端 SHALL 向绑定它的客户端发送 `{"ch":"ctl","type":"agent_status","online":true|false}`。中转端断线时尚未完成的请求 SHALL 以 `AGENT_OFFLINE` 结束。

#### Scenario: 中转端不在线时发请求
- **WHEN** 客户端绑定的中转端不在线，客户端发出一个 RPC 请求
- **THEN** 立即收到错误码 `AGENT_OFFLINE`

#### Scenario: 请求进行中中转端掉线
- **WHEN** 客户端的请求已转给中转端、还没有收到响应，中转端断线
- **THEN** 客户端收到该请求的 `AGENT_OFFLINE` 错误，以及 `online` 为 false 的状态通知

#### Scenario: 中转端重新上线
- **WHEN** 中转端重新连上管理端
- **THEN** 绑定它的客户端收到 `online` 为 true 的状态通知

### Requirement: 日志不记录凭据

管理端的日志 SHALL 记录鉴权失败的时间、来源地址和接入地址，MUST NOT 记录收到的 token 或配置里的 token。

#### Scenario: 鉴权失败的日志
- **WHEN** 有人用错误的 token 连接管理端
- **THEN** 日志里有这次失败的记录，但不包含收到的 token，也不包含任何配置的 token
