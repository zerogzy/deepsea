# vm-lifecycle Specification

## Purpose

规定 VM 从新建到销毁的状态，管理员怎样新建、分配、重启、收回和删除 VM，每台 VM 的接入凭据怎样生成和作废，以及一个子账号同一时间只有一台 VM。

## Requirements

### Requirement: VM 的状态

每台 VM SHALL 处在以下状态之一：`creating`（创建中）、`awaiting_auth`（待授权）、`ready`（就绪）、`assigned`（已分配）、`destroyed`（已销毁）。状态只按这个顺序前进，`ready` 也可以直接到 `destroyed`，MUST NOT 回到前面的状态。另有三个独立的标记：`online`（中转端此刻连着）、`createFailed`（建 VM 失败或超时）、`destroying`（销毁没做完）。

#### Scenario: 状态一路前进
- **WHEN** 管理员新建一台 VM，中转端连上，授权成功，再把它分配给子账号
- **THEN** `GET /admin/api/vms/<ID>` 的 `state` 依次为 `creating`、`awaiting_auth`、`ready`、`assigned`

#### Scenario: 不能分配还没就绪的 VM
- **WHEN** 管理员分配一台 `awaiting_auth` 的 VM
- **THEN** 返回 409，`error` 为 `not_ready`，状态不变

#### Scenario: 已销毁的 VM 不能再操作
- **WHEN** 管理员对一台 `destroyed` 的 VM 请求分配、重启或开始授权
- **THEN** 都返回 409，`error` 为 `destroyed`

### Requirement: 新建 VM

管理员 SHALL 能新建 VM，填名字、CPU 个数、内存（MiB）和磁盘（GiB）。名字 1 到 64 个字符，在未销毁的 VM 里唯一；CPU 至少 1；内存至少 1024；磁盘至少 16；都是整数，不设上限。管理端生成这台 VM 的接入凭据，交给建 VM 的接口去建，VM 进入 `creating`。

#### Scenario: 新建成功
- **WHEN** 管理员新建 VM，名字 `vm-a`，2 个 CPU，4096 MiB 内存，64 GiB 磁盘
- **THEN** 返回 201；建 VM 的接口被调用一次，参数里有这些值和一个匹配 `^deepsea_at_[A-Za-z0-9_-]{43}$` 的凭据；VM 的 `state` 为 `creating`

#### Scenario: 参数不合规
- **WHEN** 管理员新建 VM 时内存填 512
- **THEN** 返回 400，`error` 为 `bad_spec`，`field` 为 `memoryMiB`，建 VM 的接口没有被调用

#### Scenario: 名字重复
- **WHEN** 已有一台未销毁的 `vm-a`，再新建一台 `vm-a`
- **THEN** 返回 409，`error` 为 `name_taken`

#### Scenario: 建 VM 失败
- **WHEN** 建 VM 的接口报错
- **THEN** 返回 201，VM 的 `state` 为 `creating`、`createFailed` 为 `provider_error`；这台 VM 只能删除，分配、开始授权返回 409，`error` 为 `create_failed`

### Requirement: 每台 VM 的接入凭据

每台 VM SHALL 有自己的接入凭据，格式为 `deepsea_at_` 加 43 个 base64url 字符。管理端只存它的 SHA-256，MUST NOT 把原文写进数据目录、日志或审计。中转端用它连接时，管理端据此认出是哪台 VM。VM 销毁时凭据作废。

#### Scenario: 凭据不落盘
- **WHEN** 管理员新建一台 VM
- **THEN** 交给建 VM 的接口的凭据原文，在数据目录下任何文件和日志里都找不到

#### Scenario: 用销毁了的 VM 的凭据连接
- **WHEN** 一台 VM 销毁后，有人用它的接入凭据连中转端入口
- **THEN** 握手收到 HTTP 401

### Requirement: 中转端第一次连上

`creating` 的 VM 的中转端第一次连上时，管理端 SHALL 把它转为 `awaiting_auth`，并调用建 VM 的接口弹出 seed ISO。弹出失败时记日志，下次连上时再试，状态照样转为 `awaiting_auth`。

#### Scenario: 连上后弹出 seed
- **WHEN** 一台 `creating` 的 VM 的中转端连上
- **THEN** 状态转为 `awaiting_auth`；弹出 seed 的接口被调用一次；中转端断开再连上，不再调用

#### Scenario: 弹出失败
- **WHEN** 中转端连上时弹出 seed 的接口报错，之后中转端断开再连上
- **THEN** 第一次连上后状态已是 `awaiting_auth`；第二次连上时弹出 seed 的接口再被调用一次

### Requirement: 创建超时

`creating` 的 VM 从新建起 15 分钟内中转端都没有连上，管理端 SHALL 给它标 `createFailed` 为 `timeout`。标了之后只能删除；之后中转端再连上，状态和标记都不变。

#### Scenario: 15 分钟没连上
- **WHEN** 新建 VM 后 15 分钟（测试用可注入的时钟）中转端都没连上
- **THEN** `createFailed` 为 `timeout`；开始授权返回 409，`error` 为 `create_failed`

### Requirement: 分配

管理员 SHALL 能把 `ready` 的 VM 分配给一个启用中的子账号，VM 转为 `assigned`。分配后 MUST NOT 能改给别人。一个子账号同一时间只能有一台未销毁的 VM：已经有的，再分配返回 409，`error` 为 `already_has_vm`。那台 VM 销毁后，可以再给这个子账号分配新的 VM。

#### Scenario: 分配成功
- **WHEN** 管理员把就绪的 `vm-a` 分配给 `alice`
- **THEN** 返回 200；`vm-a` 的 `state` 为 `assigned`，`subAccountId` 为 `alice` 的 ID；`alice` 换票据时 `vm` 为 `{"name":"vm-a"}`

#### Scenario: 子账号已经有一台
- **WHEN** `alice` 已分到 `vm-a`，管理员再把就绪的 `vm-b` 分配给她
- **THEN** 返回 409，`error` 为 `already_has_vm`，`vm-b` 仍为 `ready`

#### Scenario: 不能改给别人
- **WHEN** `vm-a` 已分配给 `alice`，管理员请求把它分配给 `bob`
- **THEN** 返回 409，`error` 为 `already_assigned`，`vm-a` 仍分配给 `alice`

#### Scenario: 旧的销毁后再分一台
- **WHEN** `alice` 的 `vm-a` 被收回销毁后，管理员把就绪的 `vm-b` 分配给她
- **THEN** 返回 200，`alice` 换票据时 `vm` 为 `{"name":"vm-b"}`

#### Scenario: 停用的子账号
- **WHEN** 管理员把就绪的 VM 分配给已停用的子账号
- **THEN** 返回 409，`error` 为 `sub_account_disabled`

### Requirement: 重启 VM

管理员 SHALL 能重启任何未销毁的 VM，管理端调用建 VM 的接口重启它。重启不改变状态。

#### Scenario: 重启
- **WHEN** 管理员重启一台已分配的 VM
- **THEN** 返回 200，重启的接口被调用一次，`state` 仍为 `assigned`

### Requirement: 收回和删除

管理员 SHALL 能收回已分配的 VM、删除未分配的 VM，两者都是销毁。请求要带 `confirmName`，和 VM 名字不一致返回 400，不做任何事。管理端按顺序：标 `destroying`；以关闭码 4002 断开子账号到这台 VM 的连接；请中转端退出 Claude 登录（最多等 30 秒，失败也继续）；作废接入凭据并断开中转端；调用建 VM 的接口销毁。销毁成功后转为 `destroyed`；失败时保持 `destroying`，管理员可以重试。

#### Scenario: 收回
- **WHEN** `alice` 连着 `vm-a` 时，管理员用 `confirmName` 为 `vm-a` 收回它
- **THEN** `alice` 的使用端连接以 4002 关闭；中转端先收到 `agent.logout`，之后它的连接被关闭；销毁的接口被调用一次；`vm-a` 的 `state` 为 `destroyed`；`alice` 换票据时 `vm` 为 `null`

#### Scenario: 确认名不对
- **WHEN** 管理员收回 `vm-a` 时 `confirmName` 为 `vm-b`
- **THEN** 返回 400，`error` 为 `confirm_mismatch`；连接没有断开，销毁的接口没有被调用

#### Scenario: 中转端不在线
- **WHEN** 管理员收回一台中转端不在线的 VM
- **THEN** 不等 30 秒，直接作废凭据并调用销毁的接口；`state` 为 `destroyed`

#### Scenario: 退出登录超时
- **WHEN** 收回时中转端收到 `agent.logout` 后一直不回应
- **THEN** 30 秒后照常作废凭据、调用销毁的接口，`state` 为 `destroyed`

#### Scenario: 销毁失败后重试
- **WHEN** 销毁的接口第一次报错，管理员再请求一次收回
- **THEN** 第一次之后 `state` 不是 `destroyed`，`destroying` 为 `true`，凭据已作废；第二次销毁的接口再被调用，成功后 `state` 为 `destroyed`

#### Scenario: 审计不随 VM 删除
- **WHEN** 一台有对话审计的 VM 被收回
- **THEN** 收回后仍能在后台查到这台 VM 的审计记录

### Requirement: 在线状态

管理端 SHALL 在 VM 的信息里给出 `online` 和最后一次连着的时间 `lastSeenAt`。中转端连上时 `online` 为 `true`，断开后为 `false`。

#### Scenario: 中转端断开
- **WHEN** 一台 VM 的中转端断开
- **THEN** `GET /admin/api/vms/<ID>` 的 `online` 为 `false`，`lastSeenAt` 不早于断开前最后一次收到它数据的时间
