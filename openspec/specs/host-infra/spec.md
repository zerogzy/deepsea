# host-infra Specification

## Purpose

规定管理端启动后怎样自己把建 VM 需要的东西准备好：黄金镜像、隔离网络、路由 VM 的丢弃名单，以及没准备好时新建 VM 怎么回应、管理员在后台能看到什么。

## Requirements

### Requirement: 启动时准备镜像

管理端启动后 SHALL 在后台检查镜像缓存里有没有当前输入对应的 agent 镜像和路由镜像：有就直接用；没有就自动构建。构建 MUST NOT 挡住三个入口的启动。构建失败时状态为 `failed`，记一条告警 `image_build_failed`，不自动重试。

#### Scenario: 缓存里已有镜像
- **WHEN** 镜像缓存里已有当前输入对应的两个镜像，启动管理端
- **THEN** `GET /admin/api/infra` 里镜像的状态变为 `ready`，带 agent 镜像的 claude 版本和构建时间；没有启动任何构建 VM

#### Scenario: 没有镜像时自动构建
- **WHEN** 镜像缓存是空的，启动管理端
- **THEN** 后台能登录；`GET /admin/api/infra` 里镜像的状态是 `building`，带当前在构建哪个镜像、哪个阶段和开始时间；构建完成后状态变为 `ready`

#### Scenario: 构建失败
- **WHEN** 构建在第二阶段失败
- **THEN** 镜像的状态为 `failed`，带错误信息；告警列表里有一条 `image_build_failed`；管理端没有自己再构建一次

#### Scenario: 不在 git 检出里
- **WHEN** 管理端不在 git 检出的目录里运行（列不出中转端包的文件）
- **THEN** 镜像的状态为 `failed`，错误信息写明管理端要在 git 检出的仓库里运行

### Requirement: 没准备好时不能新建 VM

镜像或网络没有就绪时，新建 VM SHALL 返回 503，`error` 说明缺什么：`image_building`、`image_failed`、`network_not_ready`、`hyperv_unavailable`。这时 MUST NOT 建记录，也不调用 Hyper-V。

#### Scenario: 镜像在构建
- **WHEN** 镜像的状态是 `building`，管理员新建 VM
- **THEN** 返回 503，`error` 为 `image_building`；VM 列表里没有多出记录

#### Scenario: 镜像构建失败
- **WHEN** 镜像的状态是 `failed`，管理员新建 VM
- **THEN** 返回 503，`error` 为 `image_failed`

#### Scenario: 网络没装好
- **WHEN** 镜像已就绪，网络的状态是 `installing` 或 `failed`，管理员新建 VM
- **THEN** 返回 503，`error` 为 `network_not_ready`

#### Scenario: 都就绪以后
- **WHEN** 镜像和网络都是 `ready`，管理员新建 VM
- **THEN** 返回 201

### Requirement: 重新构建镜像

后台 SHALL 提供"重新构建"：上一次构建失败时，照原样再构建一次；上一次成功时，构建一个新的 agent 镜像（文件名和原来不同），里面是构建当时的 claude 和补丁。正在构建时返回 409，`error` 为 `busy`。新镜像就绪后新建的 VM 用它；已有的 VM 和旧镜像 MUST NOT 被改动或删除。

#### Scenario: 成功之后重新构建
- **WHEN** 镜像已就绪，管理员点"重新构建"，构建完成
- **THEN** 镜像缓存里多出一个文件名不同的 agent 镜像；原来的 agent 镜像还在、内容没变；`GET /admin/api/infra` 里当前镜像是新的那个；之后新建的 VM 以新镜像为父盘

#### Scenario: 失败之后重新构建
- **WHEN** 镜像的状态是 `failed`，管理员点"重新构建"，这一次构建成功
- **THEN** 镜像的状态变为 `ready`

#### Scenario: 正在构建
- **WHEN** 镜像的状态是 `building`，管理员点"重新构建"
- **THEN** 返回 409，`error` 为 `busy`；没有启动第二次构建

#### Scenario: 重新构建记审计
- **WHEN** 管理员 `admin` 点"重新构建"
- **THEN** 审计里有一条管理操作：操作者 `admin`，动作 `infra.image_rebuild`

### Requirement: 同一个镜像缓存同一时间只构建一次

管理端 SHALL 在构建期间在镜像缓存目录里留一个带进程号的锁。缓存目录已经被另一个还活着的进程锁住时，MUST NOT 构建，镜像的状态为 `failed`，错误信息写明锁被哪个进程占着。持有锁的进程已经不在时，接管这个锁。

#### Scenario: 另一个进程在构建
- **WHEN** 镜像缓存里有一个锁，里面的进程号是一个还活着的进程，启动管理端并需要构建
- **THEN** 没有启动构建 VM；镜像的状态为 `failed`，错误信息里有那个进程号

#### Scenario: 锁是上次留下的
- **WHEN** 镜像缓存里有一个锁，里面的进程号已经不存在，启动管理端并需要构建
- **THEN** 照常构建，构建期间锁里是管理端自己的进程号，构建结束后锁被删掉

### Requirement: 启动时准备网络

镜像就绪后，管理端 SHALL 检查隔离网络：路由 VM 不在，或者它的配置（路由镜像、中转端口、丢弃名单里的宿主机地址）和现在要的不一样，就重新安装；路由 VM 在、配置一样但关着，就把它开机。安装失败时状态为 `failed`，记一条告警 `network_failed`。因为没有权限建交换机而失败时，状态里 SHALL 带上要以管理员身份运行的命令。

#### Scenario: 第一次启动
- **WHEN** Hyper-V 上没有 DeepSea 的交换机和路由 VM，启动管理端，镜像就绪
- **THEN** 建出 Private 交换机 `deepsea-sw` 和路由 VM `deepsea-router`；网络的状态变为 `ready`

#### Scenario: 已经装好
- **WHEN** 交换机和路由 VM 都在、路由 VM 在运行、配置和上次一样，重启管理端
- **THEN** 没有删除或重建路由 VM；网络的状态变为 `ready`

#### Scenario: 路由 VM 关着
- **WHEN** 路由 VM 在但已关机，配置和上次一样，启动管理端
- **THEN** 管理端把路由 VM 开机；没有重建它

#### Scenario: 中转端口改了
- **WHEN** 管理员把中转端入口的端口从 8443 改成 9443 并重启管理端
- **THEN** 路由 VM 被重建，新的路由 VM 转发的是 9443；中转端 VM 仍接在交换机上

#### Scenario: 没有权限建交换机
- **WHEN** 建交换机以权限错误失败
- **THEN** 网络的状态为 `failed`；`GET /admin/api/infra` 里带一条要以管理员身份运行的命令，里面有 `install-network-admin.ps1` 和 `deepsea-sw`；告警列表里有一条 `network_failed`

#### Scenario: 重新安装网络
- **WHEN** 管理员 `admin` 在后台点"重新安装网络"
- **THEN** 路由 VM 被删掉重建；审计里有一条管理操作：操作者 `admin`，动作 `infra.network_reinstall`

### Requirement: 宿主机的公网地址进丢弃名单

管理端 SHALL 把宿主机网卡上的公网 IPv4 地址（不在路由 VM 丢弃的私有和保留网段里的地址）写进路由 VM 的丢弃名单。这些地址变了、并且连续两次检查的结果相同时，管理端 SHALL 重建路由 VM，并记一条管理审计（操作者 `system`，动作 `infra.router_rebuilt`，带新旧地址）。两次重建之间至少隔 5 分钟。

#### Scenario: 宿主机有公网地址
- **WHEN** 宿主机的一张网卡上有地址 `203.0.114.7`（测试里注入网卡列表），安装网络
- **THEN** 交给网络安装的丢弃地址里有 `203.0.114.7`；`GET /admin/api/infra` 的网络状态里列出了它

#### Scenario: 只有私有地址
- **WHEN** 宿主机的网卡上只有 `192.168.1.10`、`172.20.0.1` 和 `127.0.0.1`
- **THEN** 交给网络安装的丢弃地址是空的

#### Scenario: 公网地址变了
- **WHEN** 宿主机的公网地址从 `203.0.114.7` 变成 `203.0.114.8`，之后连续两次检查都是 `203.0.114.8`
- **THEN** 路由 VM 被重建一次，新的丢弃地址是 `203.0.114.8`；审计里有一条操作者为 `system`、动作为 `infra.router_rebuilt` 的记录，里面有这两个地址

#### Scenario: 地址来回变
- **WHEN** 一次检查看到 `203.0.114.8`，下一次又是原来的 `203.0.114.7`
- **THEN** 路由 VM 没有被重建

#### Scenario: 刚重建过
- **WHEN** 路由 VM 因地址变化重建后 1 分钟，地址又变了并且连续两次检查相同
- **THEN** 管理端等到距上次重建满 5 分钟才再重建

### Requirement: 防火墙只检查不修改

管理端 SHALL 只读地检查宿主机防火墙有没有放行中转端口的入站规则，把结果放进基础设施的状态里；没有放行时带上管理员要运行的命令。管理端 MUST NOT 修改防火墙。

#### Scenario: 没有放行
- **WHEN** 防火墙里没有放行中转端口的入站规则（测试里注入查询结果）
- **THEN** `GET /admin/api/infra` 里防火墙一项为没有放行，带一条要运行的命令；管理端没有执行任何修改防火墙的命令

#### Scenario: 已经放行
- **WHEN** 防火墙里有放行中转端口的入站规则
- **THEN** `GET /admin/api/infra` 里防火墙一项为已放行

### Requirement: 基础设施的状态只给管理员看

`GET /admin/api/infra` SHALL 返回镜像、网络、宿主机公网地址、防火墙检查和中转端包版本的状态。它只在后台提供，没有后台会话时返回 401。

#### Scenario: 没登录
- **WHEN** 不带后台会话请求 `GET /admin/api/infra`
- **THEN** 返回 401

#### Scenario: 使用端入口上没有
- **WHEN** 在使用端入口上请求 `/admin/api/infra`
- **THEN** 返回 404
