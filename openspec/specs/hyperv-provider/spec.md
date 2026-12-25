# hyperv-provider Specification

## Purpose

规定管理端怎样把 vm-lifecycle 的建 VM 接口落到 Hyper-V 上：VM 叫什么、VLAN 号怎么分、哪些规格建不出来，以及已分配的 VM 被关机、数据库和 Hyper-V 对不上时怎么办。

## Requirements

### Requirement: Hyper-V 上的 VM 名和保存的数据

管理端 SHALL 用 `deepsea-<vmId>` 作为 Hyper-V 上的 VM 名，管理员填的名字只用来显示，MUST NOT 交给 Hyper-V。建成后保存的数据是 `{v: 1, name, vlan}`，以后对这台 VM 的每个操作都按它来。

#### Scenario: 建一台 VM
- **WHEN** 管理员新建一台名字为 `张三的机器` 的 VM，管理端给它的 vmId 是 `vm-0123456789ab`
- **THEN** Hyper-V 上建出的 VM 名是 `deepsea-vm-0123456789ab`；这台 VM 保存的数据里 `name` 是这个名字，`vlan` 是 2 到 4094 的整数

#### Scenario: 之后的操作按保存的名字
- **WHEN** 对上面这台 VM 依次做弹出 seed、重启、查状态、销毁
- **THEN** 每个操作交给 Hyper-V 的名字都是 `deepsea-vm-0123456789ab`

### Requirement: VLAN 号的分配

建 VM 时，管理端 SHALL 现查 DeepSea 交换机上所有网卡已经在用的 VLAN 号，取 2 到 4094 里最小的没人用的号。同一时刻在建的几台 VM MUST 拿到不同的号。这个分配 MUST NOT 依赖数据库里的记录。

#### Scenario: 第一台
- **WHEN** 交换机上还没有任何中转端 VM，新建一台
- **THEN** 它的 VLAN 号是 2

#### Scenario: 补空号
- **WHEN** 交换机上已有 VLAN 2 和 4 的 VM，新建一台
- **THEN** 它的 VLAN 号是 3

#### Scenario: 同时建两台
- **WHEN** 同时新建两台 VM
- **THEN** 两台的 VLAN 号不同

#### Scenario: 数据库里没有记录的 VM 占着的号也避开
- **WHEN** 交换机上有一台数据库里没有记录的 VM 用着 VLAN 2，新建一台
- **THEN** 新 VM 的 VLAN 号是 3

#### Scenario: 没有空号
- **WHEN** 2 到 4094 都已被占用，新建一台
- **THEN** 这台 VM 的 `createFailed` 为 `provider_error`，Hyper-V 上没有建出新的 VM

#### Scenario: 建失败后号可以再用
- **WHEN** 一台 VM 拿到 VLAN 2 之后建失败，再新建一台
- **THEN** 新的这台拿到 VLAN 2

### Requirement: 交给 Hyper-V 的建 VM 参数

建 VM 时，管理端 SHALL 把这些交给 vm-provisioning 的建 VM：CPU、内存、磁盘、VLAN 号、`wss://deepsea-manager:<中转端入口的端口>/agent`、数据目录里的 CA 证书、这台 VM 的接入凭据、DeepSea 交换机、当前的 agent 镜像和 VM 根目录。接入凭据 MUST NOT 出现在管理端的日志和错误信息里。

#### Scenario: 参数
- **WHEN** 中转端入口监听在 8443，管理员新建 2 个 CPU、4096 MiB、64 GiB 的 VM
- **THEN** 建 VM 收到的 `managerUrl` 是 `wss://deepsea-manager:8443/agent`，`caPem` 和数据目录里 `ca.crt` 的内容相同，`token` 匹配 `^deepsea_at_[A-Za-z0-9_-]{43}$`，CPU、内存、磁盘是这三个值

#### Scenario: 建失败时日志里没有凭据
- **WHEN** Hyper-V 在建 VM 的中途报错
- **THEN** 这台 VM 的 `createFailed` 为 `provider_error`；管理端这段时间写出的日志里有操作名和错误码，没有接入凭据的任何部分

### Requirement: Hyper-V 建不出来的规格先拒绝

新建 VM 时，管理端 SHALL 在建记录之前检查 Hyper-V 的限制：CPU 不超过 64，也不超过宿主机的逻辑核数；内存是偶数；磁盘不超过 65536 GiB。不满足时返回 400，`error` 为 `bad_spec`，`field` 写明是哪一项，不建记录，不调用 Hyper-V。

#### Scenario: 内存是奇数
- **WHEN** 管理员新建 VM 时内存填 4097
- **THEN** 返回 400，`error` 为 `bad_spec`，`field` 为 `memoryMiB`；VM 列表里没有多出记录

#### Scenario: CPU 超过宿主机的核数
- **WHEN** 宿主机有 8 个逻辑核，管理员新建 VM 时 CPU 填 9
- **THEN** 返回 400，`error` 为 `bad_spec`，`field` 为 `cpuCount`

#### Scenario: 磁盘太大
- **WHEN** 管理员新建 VM 时磁盘填 65537
- **THEN** 返回 400，`error` 为 `bad_spec`，`field` 为 `diskGiB`

### Requirement: 销毁是幂等的

销毁 VM 时，Hyper-V 上已经没有这台 VM SHALL 算成功。建 VM 没成功、没有保存数据的 VM，销毁时 SHALL 按 `deepsea-<vmId>` 去删，同样不在也算成功。

#### Scenario: VM 已经不在
- **WHEN** 一台 VM 在 Hyper-V 上已经被人手动删掉，管理员在后台销毁它
- **THEN** 返回成功，VM 的 `state` 为 `destroyed`

#### Scenario: 建到一半失败的 VM
- **WHEN** 一台 VM 建失败、没有保存数据，但 Hyper-V 上留下了 `deepsea-<vmId>`，管理员销毁它
- **THEN** Hyper-V 上的 `deepsea-<vmId>` 被删掉，VM 的 `state` 为 `destroyed`

### Requirement: Hyper-V 操作到期没有结果时按失败处理

适配层交给 Hyper-V 的每个操作 SHALL 有期限（沿用 vm-provisioning 各操作的期限）。到期没有结果时，这次调用 SHALL 以失败结束，MUST NOT 让管理端一直等：新建按建失败处理，重启、销毁向管理员报失败；这台 VM 之后的操作和别的 VM 的操作照常受理。

#### Scenario: 建 VM 超时
- **WHEN** 建 VM 的 Hyper-V 操作以超时失败
- **THEN** 这台 VM 的 `createFailed` 为 `provider_error`；之后新建另一台 VM 成功

#### Scenario: 重启超时
- **WHEN** 重启的 Hyper-V 操作以超时失败
- **THEN** 后台的重启请求返回失败，`error` 为 `restart_failed`；再发一次重启，Hyper-V 收到了第二次重启

#### Scenario: 销毁超时
- **WHEN** 销毁的 Hyper-V 操作以超时失败
- **THEN** 后台的销毁请求返回失败，`error` 为 `destroy_failed`；再销毁一次成功，VM 的 `state` 为 `destroyed`

### Requirement: 已分配的 VM 被关机后自动开机

管理端 SHALL 每 60 秒检查已分配的 VM：中转端离线超过 2 分钟、Hyper-V 上的状态是已关机的，把它开机，并记一条管理审计（操作者 `system`，动作 `vm.auto_start`）。同一台 VM 1 小时内已经自动开过 3 次的，MUST NOT 再开，改为记一条告警 `vm_stopped_repeatedly`；这台 VM 重新上线之前只告警一次。没有分配的 VM 不自动开机。

#### Scenario: 关机后自动开机
- **WHEN** 一台已分配的 VM 被关机，中转端离线满 2 分钟（测试用可注入的时钟）
- **THEN** 管理端对它调用了一次开机；审计里有一条操作者为 `system`、动作为 `vm.auto_start`、对象是这台 VM 的记录

#### Scenario: 一小时内第 4 次
- **WHEN** 同一台 VM 在 1 小时内被关机 4 次，每次都离线满 2 分钟
- **THEN** 管理端只开机 3 次；第 4 次没有开机，告警列表里有一条 `vm_stopped_repeatedly`，对象是这台 VM；之后它继续关着，没有第二条同样的告警

#### Scenario: 没分配的 VM
- **WHEN** 一台 `ready`、没有分配的 VM 被关机，离线满 10 分钟
- **THEN** 管理端没有对它调用开机

#### Scenario: 中转端离线但 VM 在跑
- **WHEN** 一台已分配的 VM 中转端离线满 2 分钟，Hyper-V 上的状态是运行中
- **THEN** 管理端没有对它调用开机，也没有因此告警

### Requirement: 和 Hyper-V 对不上时只告警

管理端 SHALL 在基础设施就绪后、之后每 10 分钟，把数据库和 Hyper-V 核对一次：
- 数据库里未销毁的 VM 在 Hyper-V 上找不到：告警 `vm_missing`，每台只告警一次；
- Hyper-V 上名字以 `deepsea-vm-` 开头的 VM 在数据库里没有对应的未销毁记录：告警 `vm_orphan`，带上名字，每个名字只告警一次。

管理端 MUST NOT 因此自动删除任何 VM 或记录。

#### Scenario: 库里有、Hyper-V 上没有
- **WHEN** 一台 `ready` 的 VM 在 Hyper-V 上被手动删掉，到了核对的时间
- **THEN** 告警列表里有一条 `vm_missing`，对象是这台 VM；它在数据库里的记录和状态不变；再核对一次，没有第二条

#### Scenario: Hyper-V 上有、库里没有
- **WHEN** Hyper-V 上有一台 `deepsea-vm-ffffffffffff`，数据库里没有它，到了核对的时间
- **THEN** 告警列表里有一条 `vm_orphan`，内容里有 `deepsea-vm-ffffffffffff`；这台 VM 在 Hyper-V 上还在

#### Scenario: 别的 VM 不管
- **WHEN** Hyper-V 上有一台名字不以 `deepsea-vm-` 开头的 VM（比如 `deepsea-router`、`moor-dev`、`win11`）
- **THEN** 核对不因它告警
