# agent-upgrade Specification

## Purpose

规定 VM 里的中转端怎样原地升级：版本怎么算、包怎么传和校验、VM 里怎么切换和退回，以及管理端什么时候自动升级、管理员怎样手动升级、在后台能看到什么。

## Requirements

### Requirement: 中转端报告自己的版本

中转端 SHALL 在 `agent.health` 的结果里带 `agentVersion`：安装目录里版本文件的内容（16 个十六进制字符）；没有版本文件或内容不合规时为 `null`。结果里另带 `lastUpgrade`：最近一次升级的版本、成败、原因和时间，没有升级过为 `null`。管理端 SHALL 记下每台 VM 的版本并在后台显示；它 MUST NOT 用这个版本做任何鉴权或放行的判断。

#### Scenario: 有版本文件
- **WHEN** 中转端的安装目录里版本文件的内容是 `0123456789abcdef`，管理端调用 `agent.health`
- **THEN** 结果里 `agentVersion` 为 `0123456789abcdef`；后台这台 VM 的详情里显示这个版本

#### Scenario: 没有版本文件
- **WHEN** 中转端直接从源码目录运行，没有版本文件
- **THEN** `agentVersion` 为 `null`，其余健康信息照常返回

#### Scenario: 版本文件内容不对
- **WHEN** 版本文件的内容是 `../../etc/passwd` 或超过 16 个字符
- **THEN** `agentVersion` 为 `null`

### Requirement: 升级包分块传给中转端并校验

管理端 SHALL 用 `agent.upgrade.begin`（版本、大小、SHA-256）、若干次 `agent.upgrade.chunk`（偏移和内容）、`agent.upgrade.commit` 把升级包交给中转端。中转端 SHALL 按顺序收下，在 `commit` 时核对大小和 SHA-256，对上了才交给升级脚本。出错时回 `UPGRADE_FAILED`，`data.reason` 写明原因；校验没通过的包 MUST NOT 被执行或留在暂存目录里。

#### Scenario: 正常传完
- **WHEN** 管理端对一台支持升级的中转端依次调用 `begin`、按顺序的全部 `chunk`、`commit`
- **THEN** 每次调用都成功；升级脚本被调用一次，交给它的文件内容和管理端发出的逐字节相同，版本是 `begin` 里的版本

#### Scenario: 内容被改过
- **WHEN** `begin` 报的 SHA-256 和实际传来的内容对不上，管理端调用 `commit`
- **THEN** 回 `UPGRADE_FAILED`，`reason` 为 `bad_package`；升级脚本没有被调用；暂存目录里没有留下这个包

#### Scenario: 偏移不对
- **WHEN** 已经收到 1000 字节，管理端发来 `offset` 为 2000 的 `chunk`
- **THEN** 回 `UPGRADE_FAILED`，`reason` 为 `bad_offset`；已收到的字节数不变

#### Scenario: 超过报的大小
- **WHEN** `begin` 报的大小是 1000，累计发来的内容超过 1000 字节
- **THEN** 回 `UPGRADE_FAILED`，`reason` 为 `too_large`

#### Scenario: 没有 begin
- **WHEN** 没有调用过 `begin`，管理端直接调用 `chunk` 或 `commit`
- **THEN** 回 `UPGRADE_FAILED`，`reason` 为 `not_started`

#### Scenario: 已经在升级
- **WHEN** 一次升级已经 `commit`、升级脚本在执行，管理端又调用 `begin`
- **THEN** 回 `UPGRADE_FAILED`，`reason` 为 `busy`

#### Scenario: 这台中转端不支持升级
- **WHEN** 中转端所在的机器上没有升级脚本（开发环境），管理端调用 `begin`
- **THEN** 回 `UPGRADE_FAILED`，`reason` 为 `unsupported`

#### Scenario: 参数不合规
- **WHEN** `begin` 的版本是 `../x`，或大小是 0、超过 64 MiB，或 SHA-256 不是 64 个十六进制字符
- **THEN** 回 `BAD_REQUEST`，没有建任何文件

#### Scenario: 传到一半断了
- **WHEN** `begin` 之后传了一部分，管理端的连接断开
- **THEN** 中转端丢掉收到的那一部分，暂存目录里没有留下文件；重连后可以重新 `begin`

### Requirement: VM 里先装好再切换，连不回就退回

VM 里的升级脚本 SHALL 按这个顺序做：把新版本装到它自己的目录；装成功了才把当前版本切过去并重启中转端；重启后 120 秒内新版本的中转端没有连上管理端，就切回原来的版本并再重启。子账号的文件和会话记录 MUST NOT 被改动。每次升级的结果（版本、成败、原因、时间）写下来，供 `agent.health` 报告。

#### Scenario: 升级成功
- **WHEN** 升级脚本拿到一个能正常运行的新版本，新版本的中转端在 120 秒内连上管理端
- **THEN** 当前版本指向新版本的目录；结果记为成功；上一个版本的目录还在，更早的版本目录被删掉

#### Scenario: 装依赖失败
- **WHEN** 新版本装依赖的那一步失败
- **THEN** 当前版本没有变，中转端没有被重启；结果记为失败，原因 `install_failed`；脚本以非 0 退出

#### Scenario: 新版本连不回
- **WHEN** 新版本的中转端启动后 120 秒内没有连上管理端
- **THEN** 当前版本被切回原来的目录，中转端又被重启一次；结果记为失败，原因 `no_connect`

#### Scenario: 版本参数不合规
- **WHEN** 用版本 `../../tmp/x` 调用升级脚本
- **THEN** 脚本以非 0 退出，没有建目录，当前版本没有变

#### Scenario: 真实的 VM 上升级和退回
- **WHEN** 在一台用黄金镜像建的 VM 上，先升级到一个多了标记文件的版本，再升级到一个启动就退出的版本
- **THEN** 第一次之后 `agentVersion` 是新版本，标记文件在 VM 里；第二次之后 `agentVersion` 仍是第一次的版本，`lastUpgrade.ok` 为 `false`、`reason` 为 `no_connect`；升级前在家目录里建的文件内容没变

### Requirement: 自动升级不打断对话

管理端 SHALL 在拿到一台 VM 的健康信息后判断要不要升级。以下条件全满足才升级：自动升级开着；这台中转端报了版本，而且和管理端这份代码的版本不同；这台没有在升级；它没有正在进行的轮次。同一时间只升级一台 VM。设置里 SHALL 能关掉自动升级。

#### Scenario: 版本不同、没有对话在跑
- **WHEN** 一台在线的 VM 报的版本和管理端的不同，它的会话都不在 `running`
- **THEN** 管理端对它发起升级

#### Scenario: 有对话在跑
- **WHEN** 一台在线的 VM 报的版本和管理端的不同，它有一个会话在 `running`
- **THEN** 管理端没有对它调用任何 `agent.upgrade.*`；那一轮结束后的下一次健康检查，管理端发起升级

#### Scenario: 版本相同
- **WHEN** 一台 VM 报的版本和管理端的相同
- **THEN** 管理端没有发起升级

#### Scenario: 没报版本
- **WHEN** 一台 VM 的 `agentVersion` 为 `null`
- **THEN** 管理端没有发起升级

#### Scenario: 关掉自动升级
- **WHEN** 管理员把自动升级关掉，一台空闲的 VM 报的版本和管理端的不同
- **THEN** 管理端没有发起升级

#### Scenario: 一次一台
- **WHEN** 三台空闲的 VM 同时需要升级
- **THEN** 任何时刻只有一台在升级；第一台有了结果，才开始第二台

### Requirement: 升级的结果和失败后的处理

一次升级在 `commit` 之后 SHALL 最多等 180 秒：这台 VM 报的版本变成目标版本算成功，否则算失败，原因取中转端报告的 `lastUpgrade`，没有就是 `timeout`。每次升级的开始和结果都记管理审计（自动升级的操作者是 `system`）。对同一个目标版本连续失败 3 次后，管理端 SHALL 记一条告警 `upgrade_failed`，不再自动重试这台，直到目标版本变了或管理员手动升级。

#### Scenario: 升级成功
- **WHEN** 一台 VM 升级后重新连上，报的版本是目标版本
- **THEN** 后台这台 VM 显示新版本，最近一次升级的结果是成功；审计里有 `vm.upgrade` 的开始和成功两条，操作者是 `system`

#### Scenario: 升级后还是旧版本
- **WHEN** 一台 VM 在 `commit` 之后 180 秒报的仍是旧版本，`lastUpgrade.reason` 为 `no_connect`
- **THEN** 后台这台 VM 最近一次升级的结果是失败，原因 `no_connect`；审计里有一条失败的 `vm.upgrade`

#### Scenario: 连续三次失败
- **WHEN** 一台 VM 对同一个目标版本连续失败 3 次
- **THEN** 告警列表里有一条 `upgrade_failed`，对象是这台 VM；之后的健康检查不再对它发起自动升级

#### Scenario: 传包时掉线
- **WHEN** 管理端正在给一台 VM 传升级包，它的中转端断开
- **THEN** 这次升级记为失败，原因 `agent_offline`；队列接着处理下一台

### Requirement: 立即升级

后台 SHALL 提供对单台 VM 的"立即升级"，不管它有没有对话在跑。返回 409 的情况：中转端不在线（`agent_offline`）、已经是最新（`up_to_date`）、正在升级（`upgrade_in_progress`）、这台没报版本（`unsupported`）。管理端算不出自己的版本时返回 503，`error` 为 `upgrade_unavailable`。

#### Scenario: 有对话在跑时立即升级
- **WHEN** 一台 VM 有会话在 `running`，报的版本和管理端的不同，管理员 `admin` 点"立即升级"
- **THEN** 返回 202；管理端对它发起升级；审计里的 `vm.upgrade` 操作者是 `admin`

#### Scenario: 已经是最新
- **WHEN** 一台 VM 报的版本和管理端的相同，管理员点"立即升级"
- **THEN** 返回 409，`error` 为 `up_to_date`

#### Scenario: 不在线
- **WHEN** 一台 VM 的中转端不在线，管理员点"立即升级"
- **THEN** 返回 409，`error` 为 `agent_offline`

#### Scenario: 三次失败之后手动再试
- **WHEN** 一台 VM 已经因连续失败停止自动重试，管理员点"立即升级"
- **THEN** 返回 202，管理端再发起一次升级

#### Scenario: 管理端算不出版本
- **WHEN** 管理端不在 git 检出里运行，管理员点"立即升级"
- **THEN** 返回 503，`error` 为 `upgrade_unavailable`
