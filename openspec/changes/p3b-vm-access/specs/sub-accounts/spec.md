## ADDED Requirements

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
