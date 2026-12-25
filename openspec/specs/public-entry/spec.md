# public-entry Specification

## Purpose

规定管理端怎样托管 frpc 把使用端入口开到公网：frpc 从哪来、怎样校验、在后台怎么配置、状态怎么看，以及启用之后使用端入口只接受经 frp 进来的连接、并从中取得真实的来源地址。

## Requirements

### Requirement: frpc 是固定版本并经过校验

管理端用的 frpc SHALL 是写死在代码里的版本（0.72.1），下载的压缩包和解出的可执行文件都用写死的 SHA-256 校验。校验不通过的文件 MUST NOT 留在安装位置，也 MUST NOT 被启动。设置里 MUST NOT 有指定 frpc 路径的选项。

#### Scenario: 下载的压缩包哈希不对
- **WHEN** 下载脚本拿到的压缩包和写死的 SHA-256 不同
- **THEN** 脚本以非 0 退出，错误信息写明是压缩包校验失败；安装位置里没有 `frpc.exe`

#### Scenario: 已经装好
- **WHEN** 安装位置里已有哈希正确的 `frpc.exe`，再跑一次下载脚本
- **THEN** 脚本退出码为 0，没有发起下载

#### Scenario: 装依赖时下载失败不挡住安装
- **WHEN** 下载脚本带 `--best-effort` 运行，下载失败
- **THEN** 打印一条警告，退出码为 0

#### Scenario: 启用时 frpc 不在或被换过
- **WHEN** 安装位置里没有 `frpc.exe`，或者它的 SHA-256 和写死的不同，管理员启用公网入口
- **THEN** 没有启动任何 frpc 进程；公网入口的状态为 `invalid_binary`；告警列表里有一条 `frpc_invalid`

### Requirement: 在后台配置公网入口

后台 SHALL 提供公网入口的表单：frps 的地址、frps 的端口、token、对外端口、启用开关。规则：
- 地址是主机名或 IPv4，只含字母、数字、`.` 和 `-`；
- 两个端口是 1 到 65535 的整数；
- token 是 1 到 256 个字符，只含字母、数字和 `_.~+/=-`。

不合规返回 400，`error` 为 `bad_setting`，`field` 写明是哪一项。token 保存后 MUST NOT 再返回给页面，只能重填；不重填时沿用已有的。

#### Scenario: 保存配置
- **WHEN** 管理员填地址 `frps.example.com`、端口 7000、token `deepsea-test-frp-token`、对外端口 18444，点保存
- **THEN** 返回 200；`GET /admin/api/public-entry` 里有这三个值、`tokenSet` 为 `true`、`publicUrl` 为 `wss://frps.example.com:18444/client`；响应里没有 `deepsea-test-frp-token`

#### Scenario: 不重填 token
- **WHEN** 已保存过 token，管理员只把对外端口改成 18445，不带 token 保存
- **THEN** 返回 200；frpc 用的仍是原来的 token

#### Scenario: 没填过 token 就启用
- **WHEN** 从没保存过 token，管理员启用公网入口
- **THEN** 返回 400，`error` 为 `bad_setting`，`field` 为 `token`

#### Scenario: 地址里有引号
- **WHEN** 管理员把地址填成 `a"\nx = "b`
- **THEN** 返回 400，`error` 为 `bad_setting`，`field` 为 `serverAddr`；原来的配置不变

#### Scenario: token 里有引号或空白
- **WHEN** 管理员把 token 填成 `ab"cd` 或 `ab cd`
- **THEN** 返回 400，`error` 为 `bad_setting`，`field` 为 `token`；响应里没有填的 token

### Requirement: frp 的 token 不落到别处

frp 的 token SHALL 只存在数据目录里一个单独的文件里，只经环境变量交给 frpc。它 MUST NOT 出现在：数据库、frpc 的配置文件、frpc 的命令行、管理端的日志、审计记录、后台的任何响应。

#### Scenario: 配置文件和命令行
- **WHEN** 用 token `deepsea-test-frp-token` 启用公网入口
- **THEN** 管理端写出的 frpc 配置文件里没有 `deepsea-test-frp-token`；启动 frpc 的命令行参数里没有它；数据库文件里搜不到它

#### Scenario: 日志和审计
- **WHEN** 用 token `deepsea-test-frp-token` 保存配置、启用、等 frpc 连上、再停用
- **THEN** 管理端这段时间的日志和审计文件里都搜不到 `deepsea-test-frp-token`；审计里有一条 `public_entry.update`，写着 token 改过，没有它的值

#### Scenario: token 文件的权限
- **WHEN** 保存 token
- **THEN** token 文件在数据目录下；在支持权限位的平台上它的权限是只有所有者可读写

### Requirement: 托管 frpc 进程

启用公网入口时，管理端 SHALL 启动 frpc 并一直看着它：进程退出了就按退避重新启动（从 1 秒起，每次翻倍，最长 60 秒）；停用、改配置或管理端退出时结束它。管理端只结束自己启动的那个进程。

#### Scenario: 启用后连上
- **WHEN** 本机有一个 frps 在跑，管理员按它的地址、端口和 token 启用公网入口
- **THEN** 公网入口的状态先是 `starting`，随后变为 `connected`

#### Scenario: frpc 被结束
- **WHEN** 公网入口是 `connected`，frpc 进程被外部结束
- **THEN** 管理端重新启动了一个 frpc；状态回到 `connected`

#### Scenario: 停用
- **WHEN** 管理员停用公网入口
- **THEN** 管理端启动的 frpc 进程已经不在；状态为 `disabled`

#### Scenario: 管理端退出
- **WHEN** 公网入口启用着，管理端收到退出信号并退出
- **THEN** 它启动的 frpc 进程已经不在

### Requirement: 公网入口的状态和原因

管理端 SHALL 定期读 frpc 的状态，在后台显示公网入口是 `disabled`、`invalid_binary`、`starting`、`connected` 还是 `disconnected`。`disconnected` 时带上原因，取自 frpc 最近的一条警告或错误日志，按纯文本显示。frps 恢复后 frpc 自己重连，管理端不需要人工操作。

#### Scenario: frps 不在
- **WHEN** 启用公网入口时 frps 没有在跑
- **THEN** 状态为 `disconnected`，带一条不为空的原因；frpc 进程还在

#### Scenario: frps 恢复
- **WHEN** 状态是 `disconnected`，这时把 frps 启动起来
- **THEN** 不做任何操作，状态在 30 秒内变为 `connected`

#### Scenario: token 不对
- **WHEN** 管理员填的 token 和 frps 的不一样
- **THEN** 状态为 `disconnected`，原因里没有任何一方的 token

### Requirement: 启用后使用端入口只接受经 frp 进来的连接

启用公网入口时，使用端入口 SHALL 只监听 `127.0.0.1`，每条连接 MUST 以 PROXY protocol v2 的头开始；没有头、头不合规，或 3 秒内没发完头的连接，管理端直接断开，不进行 TLS 握手。没有启用时，使用端入口照原来的监听地址直接接受连接。

#### Scenario: 经 frp 进来
- **WHEN** 公网入口是 `connected`，使用端连 frps 的对外端口，按使用端入口的证书做 TLS 握手并登录
- **THEN** 登录成功

#### Scenario: 不带头直连
- **WHEN** 公网入口启用着，本机的一个客户端直接连使用端入口的端口并发起 TLS 握手
- **THEN** 握手不成功，连接被管理端断开

#### Scenario: 只监听本机
- **WHEN** 公网入口启用着，使用端入口的设置是监听 `0.0.0.0`
- **THEN** 使用端入口实际监听的地址是 `127.0.0.1`

#### Scenario: 头不合规
- **WHEN** 连接先发来 PROXY v1 的文本头，或者签名对、版本命令字节不是 `0x21` 的头，或者地址段长度写成 60000 的头
- **THEN** 每一种连接都被断开，没有进行 TLS 握手

#### Scenario: 头发了一半
- **WHEN** 连接只发来 PROXY v2 头的前 8 个字节，之后不再发
- **THEN** 3 秒后连接被断开

#### Scenario: 头和握手数据在同一个包里
- **WHEN** 连接把合规的 PROXY v2 头和 TLS 的 ClientHello 一次发来
- **THEN** TLS 握手成功

### Requirement: 来源地址取自 PROXY 头

启用公网入口时，管理端记录和使用的来源地址 SHALL 是 PROXY 头里的地址，不是 frpc 的本机地址。登录审计、连接日志和按地址的登录限制都用它。

#### Scenario: 登录审计里的地址
- **WHEN** 一个使用端从地址 `127.0.0.5` 连 frps 的对外端口并登录（frps 在本机，测试把出站连接绑在 `127.0.0.5` 上）
- **THEN** 这次登录的审计记录里来源地址是 `127.0.0.5`，不是 `127.0.0.1`

### Requirement: 启用、停用和改配置立即生效

保存公网入口的配置后，管理端 SHALL 不重启就按新配置运行：切换使用端入口的监听方式，按新配置重启 frpc。使用端入口的证书 SHALL 包含 frps 的地址，保存时用同一个 CA 重签并立即换上。切换时已有的使用端连接会断开。

#### Scenario: 启用时切换
- **WHEN** 公网入口没启用，一个使用端直接连着使用端入口；管理员启用公网入口
- **THEN** 那条连接被断开；之后不带 PROXY 头的直连被拒绝，经 frps 进来的连接成功；管理端进程没有重启

#### Scenario: 停用时切回
- **WHEN** 公网入口启用着，管理员停用它
- **THEN** 使用端入口回到设置里的监听地址，直连成功

#### Scenario: 证书带上 frps 的地址
- **WHEN** 管理员把 frps 的地址存成 `frps.example.com`
- **THEN** 之后在使用端入口上握手拿到的证书的 SAN 里有 `frps.example.com`，签发它的是数据目录里的同一个 CA
