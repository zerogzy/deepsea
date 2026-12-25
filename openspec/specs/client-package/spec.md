# client-package Specification

## Purpose

规定管理员怎样在后台生成带网关地址和 CA 证书的使用端安装包：包里放什么、地址怎么定、怎么下载，以及地址或证书变了之后怎样提示。子账号拿到这样的包，只需要填用户名和密码（使用端这一侧的行为见 desktop-client）。

## Requirements

### Requirement: 连接文件的格式

打进安装包的连接文件 SHALL 是一个 JSON：`{"v":1,"url":...,"caPem":...}`。`url` 以 `wss://` 开头、路径是 `/client`；`caPem` 里有一个或多个 `CERTIFICATE` 块，没有别的内容。打包脚本拿到不合规的连接文件 MUST 以非 0 退出，不产出安装包。

#### Scenario: 合规的连接文件
- **WHEN** 用 `url` 为 `wss://frps.example.com:18444/client`、`caPem` 为一张 PEM 证书的连接文件打包
- **THEN** 产出的包里 `resources/deepsea-connection.json` 的内容和它相同

#### Scenario: 地址不是 wss
- **WHEN** 连接文件的 `url` 是 `ws://frps.example.com:18444/client`
- **THEN** 打包脚本以非 0 退出，错误信息指出是 `url`；没有产出安装包

#### Scenario: caPem 里混进了私钥
- **WHEN** 连接文件的 `caPem` 里有 `PRIVATE KEY` 块
- **THEN** 打包脚本以非 0 退出，错误信息指出是 `caPem`，不回显它的内容

#### Scenario: 不带连接文件
- **WHEN** 不给连接文件打包
- **THEN** 产出的包里没有 `deepsea-connection.json`

### Requirement: 在后台生成安装包

后台 SHALL 提供"生成使用端安装包"：管理端把当前的网关地址和数据目录里的 CA 证书写成连接文件，打一个使用端的包，放进数据目录。地址的取法：公网入口启用时是 `wss://<frps 地址>:<对外端口>/client`；没启用时是使用端入口的第一个主机名加它的端口；两者都没有时返回 409，`error` 为 `no_address`。生成在后台进行；同一时间只能有一个生成任务，重复请求返回 409，`error` 为 `busy`。只保留最新的一个包。

#### Scenario: 公网入口启用时生成
- **WHEN** 公网入口启用，frps 地址 `frps.example.com`、对外端口 18444，管理员 `admin` 点"生成"
- **THEN** 返回 202；生成完成后 `GET /admin/api/client-package` 里 `current.url` 为 `wss://frps.example.com:18444/client`，带 CA 的指纹、使用端版本和生成时间；审计里有一条操作者为 `admin`、动作为 `client_package.build` 的记录，里面有这个地址，没有证书内容

#### Scenario: 公网入口没启用
- **WHEN** 公网入口没启用，使用端入口的主机名是 `deepsea.lan`、端口 8444，管理员点"生成"
- **THEN** 生成的包对应的地址是 `wss://deepsea.lan:8444/client`

#### Scenario: 没有可用的地址
- **WHEN** 公网入口没启用，使用端入口也没有配主机名，管理员点"生成"
- **THEN** 返回 409，`error` 为 `no_address`

#### Scenario: 正在生成
- **WHEN** 一个生成任务还没结束，管理员再点"生成"
- **THEN** 返回 409，`error` 为 `busy`；没有启动第二个任务

#### Scenario: 再生成一次
- **WHEN** 已有一个包，管理员再生成一次并完成
- **THEN** 数据目录里只有新的那一个包

#### Scenario: 打包失败
- **WHEN** 打包的子进程以非 0 退出
- **THEN** `GET /admin/api/client-package` 里状态为 `failed`，带它输出的最后几行；原来的包（如果有）还在

#### Scenario: 打包用的依赖没装
- **WHEN** 仓库里使用端的 Electron 没有下载，管理员点"生成"
- **THEN** 返回 409，`error` 为 `client_build_unavailable`，`message` 写明要先装依赖

### Requirement: 安装包过期时提示

当前的网关地址或 CA 证书和生成安装包时的不一样时，后台 SHALL 把这个包标为已过期，提示重新生成。

#### Scenario: 地址变了
- **WHEN** 已生成一个地址为 `wss://frps.example.com:18444/client` 的包，管理员把对外端口改成 18445
- **THEN** `GET /admin/api/client-package` 里 `current.outdated` 为 `true`

#### Scenario: 没变
- **WHEN** 生成之后地址和 CA 都没变
- **THEN** `current.outdated` 为 `false`

### Requirement: 下载安装包

后台 SHALL 提供 `GET /admin/api/client-package/download`，把当前的包作为附件返回。没有包时返回 404。它只在后台提供，要后台会话。

#### Scenario: 下载
- **WHEN** 已有一个包，登录的管理员请求下载
- **THEN** 返回 200，`Content-Disposition` 是附件，文件名以 `DeepSea-` 开头、以 `.zip` 结尾，内容和数据目录里的包逐字节相同

#### Scenario: 还没有包
- **WHEN** 从没生成过包，请求下载
- **THEN** 返回 404

#### Scenario: 没登录
- **WHEN** 不带后台会话请求下载
- **THEN** 返回 401

### Requirement: 安装包里没有凭据

安装包 MUST NOT 含任何凭据：没有私钥，没有 frp 的 token，没有任何 `deepsea_` 开头的凭据。包里和这次部署有关的内容只有网关地址和 CA 证书。

#### Scenario: 检查包的内容
- **WHEN** 在一个配了 frp token、建过子账号和 VM、有人登录过的测试管理端上生成安装包，解开它
- **THEN** 包里任何文件中都找不到这台管理端 CA 私钥正文的任何一行、frp 的 token、已签发的各种凭据的原文；`deepsea-connection.json` 里只有 `v`、`url`、`caPem` 三个键，`caPem` 里没有 `PRIVATE KEY`
