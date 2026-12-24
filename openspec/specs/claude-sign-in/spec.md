# claude-sign-in Specification

## Purpose

规定管理员怎样在后台给 VM 里的 claude 完成 Claude 订阅登录：中转端在 VM 里跑粘贴 code 的登录命令，把授权链接交给后台，管理员授权后把 code 粘回后台，以及失败、超时、重新授权和重复账号的处理。

## Requirements

### Requirement: 开始授权

管理员 SHALL 能对在线的 `awaiting_auth`、`ready` 或 `assigned` 的 VM 点"开始授权"。管理端向中转端发 `agent.signIn.start`，中转端在 VM 里以管道启动 `claude auth login --claudeai`，stdin 保持打开，环境里的 `BROWSER` 指向一个只记录链接、不打开浏览器的脚本。找到授权链接后返回给后台显示。这台 VM 上已有进行中的授权时，先结束旧的再开始。

#### Scenario: 拿到授权链接
- **WHEN** 管理员对一台在线的 `awaiting_auth` 的 VM 开始授权，VM 里的 claude（按录制回放）打出授权链接
- **THEN** 返回 200，`url` 为录制里的 `https://claude.ai/oauth/authorize?...` 那条链接；claude 进程的参数是 `auth login --claudeai`，环境里有 `BROWSER`

#### Scenario: VM 不在线
- **WHEN** 管理员对一台中转端不在线的 VM 开始授权
- **THEN** 返回 409，`error` 为 `agent_offline`

#### Scenario: 再点一次开始授权
- **WHEN** 授权进行中，管理员又点了一次开始授权
- **THEN** 第一次启动的 claude 进程被结束；返回新进程打出的链接

### Requirement: 识别授权链接

中转端 SHALL 只把满足以下条件的链接当作授权链接：`https`，主机是 `claude.ai` 或 `claude.com`，路径是 `/oauth/authorize` 或 `/cai/oauth/authorize`，回调地址不是本机。其余链接都忽略。60 秒内没有找到时，返回 `SIGN_IN_FAILED`，`data.reason` 为 `no_link`，并结束 claude 进程。管理端收到链接后按同样的规则再查一遍，不满足的不显示。

#### Scenario: 先打出别的链接
- **WHEN** claude 先打出 `https://example.invalid/oauth/authorize?x=1`，再打出合格的授权链接
- **THEN** 返回的 `url` 是后面那条

#### Scenario: 回调地址是本机
- **WHEN** claude 只打出一条 `redirect_uri` 为 `http://localhost:54545/callback` 的 `https://claude.com/cai/oauth/authorize?...` 链接
- **THEN** 60 秒后返回 `SIGN_IN_FAILED`，`data.reason` 为 `no_link`，claude 进程已结束

#### Scenario: 中转端交回不合格的链接
- **WHEN** 中转端对 `agent.signIn.start` 回了 `url` 为 `https://evil.example.invalid/oauth/authorize`
- **THEN** 后台返回 502，`error` 为 `bad_link`，不显示这条链接

### Requirement: 提交 code

管理员 SHALL 能把授权页上的 code 粘进后台提交。code 不含 `#` 时，后台直接返回 400，`error` 为 `incomplete_code`，不发给中转端。合格的 code 经 `agent.signIn.submit` 交给中转端，中转端写进 claude 的 stdin 加换行，然后等结果：claude 以退出码 0 结束算成功；非 0 结束返回 `SIGN_IN_FAILED`，`reason` 为 `code_rejected`；claude 提示 code 不完整时返回 `reason` 为 `incomplete_code`，进程继续等，可以再提交。

#### Scenario: 授权成功
- **WHEN** 管理员提交合格的 code，claude 以退出码 0 结束
- **THEN** 返回 200；`awaiting_auth` 的 VM 转为 `ready`；已经是 `ready` 或 `assigned` 的状态不变

#### Scenario: code 不含 #
- **WHEN** 管理员提交 `AbCdEf0123456789`
- **THEN** 返回 400，`error` 为 `incomplete_code`；中转端没有收到 `agent.signIn.submit`

#### Scenario: code 被拒绝
- **WHEN** 管理员提交 `AbCdEfGhIj#KlMnOpQrSt`，claude（按录制回放）打出 "That code wasn't accepted" 后以退出码 1 结束
- **THEN** 返回 409，`error` 为 `code_rejected`；VM 状态不变；管理员可以重新开始授权

#### Scenario: claude 说 code 不完整
- **WHEN** 中转端写入 code 后，claude（按录制回放）打出 "That doesn't look like the full code" 并继续等
- **THEN** 返回 409，`error` 为 `incomplete_code`；claude 进程还在；再提交一个 code 时它照常收到

### Requirement: 授权的超时和取消

从开始授权起 10 分钟内没有成功，中转端 SHALL 结束 claude 进程。管理员也可以取消进行中的授权。没有进行中的授权时提交 code，返回 `SIGN_IN_FAILED`，`reason` 为 `not_started`。

#### Scenario: 10 分钟超时
- **WHEN** 开始授权后 10 分钟（测试用较短的时长配置）没有提交 code
- **THEN** claude 进程被结束；之后提交 code 返回 409，`error` 为 `not_started`；后台显示这次授权已超时

#### Scenario: 取消
- **WHEN** 授权进行中，管理员点取消
- **THEN** claude 进程被结束；之后提交 code 返回 409，`error` 为 `not_started`

### Requirement: code 和链接不落地

授权的 code MUST NOT 出现在日志、审计、数据库和错误信息里。授权链接只在后台页面和内存里，MUST NOT 写进日志和数据库；审计只记"开始、成功、失败及原因、取消"。

#### Scenario: 授权一次后的记录
- **WHEN** 管理员开始授权、提交 code `AbCdEfGhIj#KlMnOpQrSt` 并成功
- **THEN** 日志、审计文件和数据目录里都找不到这个 code，也找不到授权链接的查询部分；审计里有这次授权的开始和成功两条记录

### Requirement: 重新授权时的提醒

对 `assigned` 的 VM 开始授权时，后台 SHALL 在链接旁提示"这台 VM 由子账号控制，链接可能被伪造：打开后确认授权页显示的是 Claude Code 再授权"。

#### Scenario: 已分配的 VM 重新授权
- **WHEN** 管理员对一台 `assigned` 的 VM 开始授权
- **THEN** 返回的结果里 `warning` 为 `assigned_vm`；后台网页在链接旁显示这句提示

### Requirement: 重复账号的警告

授权成功后，管理端 SHALL 取一次这台 VM 的健康信息。它的 Claude 账号（`orgId` 加 `email`）和另一台未销毁的 VM 相同时，在两台 VM 上都标 `duplicateAccount`，并在告警页记一条。不阻止使用。

#### Scenario: 同一个账号授权到第二台
- **WHEN** `vm-a` 已用账号 X 授权，管理员给 `vm-b` 授权，健康信息显示也是账号 X
- **THEN** `vm-a`、`vm-b` 的 `duplicateAccount` 都为 `true`，告警页多一条重复账号的告警；`vm-b` 照常转为 `ready`
