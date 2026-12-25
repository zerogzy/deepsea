# sub-accounts Specification

## Purpose

规定子账号怎样登录和保持登录：用户名和密码、记住登录的凭据、每次连接用的短期票据、连续输错的锁定、改密码和退出，以及管理员停用、重置密码、删除子账号时登录怎样失效。

## Requirements

### Requirement: 子账号的用户名和密码

管理员 SHALL 能建子账号，填用户名和初始密码。用户名 3 到 32 个字符，只能是字母、数字和 `_`、`-`、`.`，不区分大小写唯一；密码 8 到 128 个字符。管理端只存密码的 scrypt 哈希，MUST NOT 存密码原文。

#### Scenario: 建子账号
- **WHEN** 管理员调用 `POST /admin/api/sub-accounts`，用户名 `alice`、密码 `deepsea-test-pass-1`
- **THEN** 返回 201 和子账号的 ID；`alice` 用这个密码能登录；数据目录下任何文件里都找不到 `deepsea-test-pass-1`

#### Scenario: 用户名只差大小写
- **WHEN** 已有子账号 `alice`，管理员再建一个用户名为 `Alice` 的子账号
- **THEN** 返回 409，`error` 为 `username_taken`，没有新建子账号

#### Scenario: 密码太短
- **WHEN** 管理员建子账号时密码为 7 个字符
- **THEN** 返回 400，`error` 为 `weak_password`，没有新建子账号

#### Scenario: 用户名不合规
- **WHEN** 管理员建子账号时用户名为 `a b` 或 `ab`
- **THEN** 返回 400，`error` 为 `bad_username`，没有新建子账号

### Requirement: 子账号登录

使用端入口 SHALL 提供 `POST /client/api/login`，参数是 `username`、`password` 和可选的 `clientVersion`。成功时返回记住登录的凭据 `refreshToken` 和它的过期时间 `expiresAt`。用户名不存在和密码不对 MUST 返回完全相同的响应。

#### Scenario: 登录成功
- **WHEN** 子账号 `alice` 用正确的密码调用 `POST /client/api/login`
- **THEN** 返回 200；`refreshToken` 匹配 `^deepsea_rt_[A-Za-z0-9_-]{43}$`；`expiresAt` 是从现在起 30 天后的时刻，误差不超过 1 分钟

#### Scenario: 密码不对
- **WHEN** `alice` 用错误的密码登录
- **THEN** 返回 401，响应体为 `{"error":"bad_credentials"}`

#### Scenario: 用户名不存在
- **WHEN** 用不存在的用户名 `nobody` 登录
- **THEN** 返回 401，响应体和密码不对时逐字节相同

#### Scenario: 子账号已停用
- **WHEN** `alice` 已被停用，用正确的密码登录
- **THEN** 返回 403，`error` 为 `disabled`，不签发凭据

#### Scenario: 请求体不对
- **WHEN** 登录请求的正文不是 JSON，或者超过 16 KiB
- **THEN** 前者返回 400，后者返回 413，都不签发凭据

### Requirement: 连续输错后锁定

同一用户名连续 5 次登录失败后，管理端 SHALL 锁定这个用户名 15 分钟。锁定期间密码正确也返回 423，`error` 为 `locked`，带剩余秒数 `retryAfterSec`。登录成功清零失败次数。用户名不存在时同样计数和锁定，响应和存在时相同。

#### Scenario: 第 5 次输错后锁定
- **WHEN** `alice` 连续 5 次用错误的密码登录，第 6 次用正确的密码
- **THEN** 前 4 次返回 401；第 5 次和第 6 次返回 423，`error` 为 `locked`，`retryAfterSec` 在 1 到 900 之间

#### Scenario: 锁定期满后可以登录
- **WHEN** `alice` 被锁定后过了 15 分钟（测试用可注入的时钟），用正确的密码登录
- **THEN** 返回 200

#### Scenario: 成功后清零
- **WHEN** `alice` 输错 4 次，用正确的密码登录一次，再输错 4 次
- **THEN** 最后 4 次都返回 401，没有锁定

#### Scenario: 不存在的用户名同样锁定
- **WHEN** 用不存在的用户名 `nobody` 连续登录 5 次
- **THEN** 第 5 次返回 423，响应形状和存在的用户名被锁定时相同

### Requirement: 记住登录的凭据

记住登录的凭据 SHALL 从签发起 30 天有效，不因使用而延长。管理端只存它的 SHA-256。过期、被作废或不存在的凭据换票据时返回 401，`error` 分别为 `expired`、`revoked`、`bad_credentials`。

#### Scenario: 数据库里没有凭据原文
- **WHEN** `alice` 登录拿到 `refreshToken`
- **THEN** 数据目录下任何文件里都找不到这个 `refreshToken` 的原文

#### Scenario: 过期后换不到票据
- **WHEN** `alice` 的凭据签发后过了 30 天（测试用可注入的时钟），用它换票据
- **THEN** 返回 401，`error` 为 `expired`

#### Scenario: 使用不延长有效期
- **WHEN** `alice` 在第 29 天用凭据换过一次票据，第 30 天零 1 分钟再换
- **THEN** 第二次返回 401，`error` 为 `expired`

### Requirement: 连接票据

使用端入口 SHALL 提供 `POST /client/api/ticket`，请求头带 `Authorization: Bearer <记住登录的凭据>`，返回 `ticket`、`expiresInMs` 和 `vm`。票据 60 秒内有效、只能用于一次 WSS 握手。`vm` 是 `{"name":<VM 显示名>}`，子账号此刻没有 VM 时为 `null`。

#### Scenario: 换到票据
- **WHEN** 已分到 VM `vm-a` 的 `alice` 用有效的凭据调用 `POST /client/api/ticket`
- **THEN** 返回 200；`ticket` 匹配 `^deepsea_tk_[A-Za-z0-9_-]{43}$`；`expiresInMs` 为 60000；`vm` 为 `{"name":"vm-a"}`

#### Scenario: 还没有 VM
- **WHEN** 没有分到 VM 的子账号换票据
- **THEN** 返回 200，`vm` 为 `null`

#### Scenario: 票据只能用一次
- **WHEN** 用一张票据完成一次 WSS 握手后断开，再用同一张票据握手
- **THEN** 第二次握手收到 HTTP 401，不升级为 WebSocket

#### Scenario: 票据过期
- **WHEN** 拿到票据后过了 61 秒（测试用可注入的时钟）才用它握手
- **THEN** 握手收到 HTTP 401

#### Scenario: 管理端重启后旧票据作废
- **WHEN** 拿到票据后管理端重启，再用它握手
- **THEN** 握手收到 HTTP 401；用记住登录的凭据重新换票据后可以连上

### Requirement: 退出登录

使用端入口 SHALL 提供 `POST /client/api/logout`，请求头带记住登录的凭据，作废这一个凭据。同一子账号的其他凭据不受影响。

#### Scenario: 退出后凭据作废
- **WHEN** `alice` 在两台电脑上各登录一次，在第一台上调用 `POST /client/api/logout`
- **THEN** 返回 204；第一台的凭据换票据返回 401，`error` 为 `revoked`；第二台的凭据照常换到票据

### Requirement: 子账号改密码

使用端入口 SHALL 提供 `POST /client/api/password`，请求头带记住登录的凭据，参数是 `oldPassword` 和 `newPassword`。旧密码不对返回 403，`error` 为 `bad_credentials`，并计入连续失败次数。成功后返回一个新的记住登录的凭据，这个子账号其他所有凭据作废，它的所有使用端连接以关闭码 4003 断开。

#### Scenario: 改密码成功
- **WHEN** `alice` 在两台电脑上登录并都连着 VM，在第一台上用正确的旧密码把密码改成 `deepsea-test-pass-2`
- **THEN** 返回 200 和新的 `refreshToken`；两台的使用端连接都以 4003 关闭；第一台用新凭据能换到票据并重新连上；第二台的旧凭据换票据返回 401，`error` 为 `revoked`；旧密码登录返回 401，新密码登录返回 200

#### Scenario: 旧密码不对
- **WHEN** `alice` 改密码时旧密码不对
- **THEN** 返回 403，`error` 为 `bad_credentials`，密码不变，已有的凭据和连接不受影响

#### Scenario: 新密码太短
- **WHEN** `alice` 改密码时新密码为 7 个字符
- **THEN** 返回 400，`error` 为 `weak_password`，密码不变

### Requirement: 管理员停用、启用、重置密码和删除子账号

管理员停用子账号时，管理端 SHALL 作废它所有记住登录的凭据和未用的票据，并以关闭码 4001 断开它的所有使用端连接；分给它的 VM 保留。管理员重置密码时，同样作废全部凭据，连接以 4003 断开，不强制子账号再改。删除子账号时，先按 vm-lifecycle 销毁分给它的 VM，再删除账号。

#### Scenario: 停用
- **WHEN** `alice` 连着 VM 时管理员停用她
- **THEN** 她的使用端连接以 4001 关闭；她的凭据换票据返回 401，`error` 为 `revoked`；她用正确的密码登录返回 403，`error` 为 `disabled`；VM 的状态仍为已分配

#### Scenario: 重新启用
- **WHEN** 管理员把停用的 `alice` 重新启用
- **THEN** `alice` 用原密码能登录，换到的票据里 `vm` 仍是原来那台 VM

#### Scenario: 重置密码
- **WHEN** 管理员把 `alice` 的密码重置为 `deepsea-test-pass-3`
- **THEN** 她的使用端连接以 4003 关闭，原有凭据作废；旧密码登录返回 401；新密码登录返回 200，之后换票据、连接都不要求再改密码

#### Scenario: 删除
- **WHEN** 管理员删除分到 VM `vm-a` 的 `alice`
- **THEN** 她的使用端连接以 4001 关闭；`vm-a` 按收回的流程销毁；之后用 `alice` 登录返回 401，`error` 为 `bad_credentials`；可以新建一个用户名同为 `alice` 的子账号

### Requirement: 登录凭据不进日志

管理端的日志和错误信息 MUST NOT 出现子账号的密码、记住登录的凭据和票据。

#### Scenario: 走一遍登录流程后的日志
- **WHEN** `alice` 用密码 `deepsea-test-pass-1` 登录、换票据、连接、改密码、退出
- **THEN** 管理端这期间写的日志里找不到这个密码、新密码、任何 `deepsea_rt_` 或 `deepsea_tk_` 开头的字符串

### Requirement: 最近登录的时间和来源地址

子账号登录成功时，管理端 SHALL 记下这次登录的时间和来源地址，在后台的子账号列表和详情里显示。来源地址在启用公网入口时取自 PROXY 头（见 public-entry），否则是连接的对端地址。这些信息只在后台显示，使用端入口的任何响应里 MUST NOT 有它们。

#### Scenario: 登录后后台能看到
- **WHEN** `alice` 从地址 `127.0.0.1` 登录成功
- **THEN** `GET /admin/api/sub-accounts` 里 `alice` 的 `lastLoginAt` 是这次登录的时间，`lastLoginIp` 为 `127.0.0.1`

#### Scenario: 没登录过
- **WHEN** 新建子账号 `bob`，他还没登录过
- **THEN** `bob` 的 `lastLoginAt` 和 `lastLoginIp` 都是 `null`

#### Scenario: 登录失败不更新
- **WHEN** `alice` 上次从 `127.0.0.1` 登录成功，之后有人从 `127.0.0.9` 用错误的密码登录 `alice`
- **THEN** `alice` 的 `lastLoginIp` 仍是 `127.0.0.1`

### Requirement: 按来源地址限制登录尝试

管理端 SHALL 按来源地址限制 `POST /client/api/login` 和 `POST /client/api/password` 的次数：每个地址每分钟 10 次（设置里可改，1 到 600），超过时返回 429，响应体为 `{"error":"too_many_attempts","retryAfterSec":<秒>}`。被限制的请求 MUST NOT 校验密码，MUST NOT 计入按用户名的连续失败次数。IPv6 地址按 /64 归并。账号锁定仍只按用户名。

#### Scenario: 一分钟内第 11 次
- **WHEN** 同一个地址在 1 分钟内用不同的用户名发了 10 次登录请求，再发第 11 次（测试用可注入的时钟）
- **THEN** 第 11 次返回 429，`error` 为 `too_many_attempts`，`retryAfterSec` 是 1 到 6 的整数

#### Scenario: 被限制的请求不计入锁定
- **WHEN** 一个地址已经被限制，它继续用错误的密码对 `alice` 发 10 次登录请求，都返回 429；然后 `alice` 从另一个地址用正确的密码登录
- **THEN** `alice` 登录成功，没有被锁定

#### Scenario: 被限制时密码对也不放行
- **WHEN** 一个地址已经被限制，它用 `alice` 的正确密码登录
- **THEN** 返回 429，不签发凭据

#### Scenario: 别的地址不受影响
- **WHEN** 地址 A 已经被限制，地址 B 用正确的密码登录
- **THEN** 地址 B 登录成功

#### Scenario: 过一会儿恢复
- **WHEN** 一个地址被限制后过了 60 秒
- **THEN** 它再登录不再返回 429

#### Scenario: 被限制的请求记审计
- **WHEN** 一个地址被限制后又发了 5 次登录请求
- **THEN** 审计里有一条登录记录，种类是 `rate_limited`，带这个地址；这 1 分钟内同一地址只有一条；记录里没有用户名和密码

#### Scenario: 改密码也受限制
- **WHEN** 同一个地址在 1 分钟内对 `POST /client/api/password` 发了 11 次请求
- **THEN** 第 11 次返回 429

#### Scenario: 设置不合规
- **WHEN** 管理员把每分钟次数设为 0
- **THEN** 返回 400，`error` 为 `bad_setting`，`field` 为 `login.ipAttemptsPerMinute`
