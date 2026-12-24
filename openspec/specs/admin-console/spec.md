# admin-console Specification

## Purpose

规定管理后台怎样建起来、谁能进、从哪里进：数据目录的初始化、管理员账号和后台会话、只监听本机加 Host 和 Origin 校验，以及后台能改的设置项。

## Requirements

### Requirement: 初始化数据目录

管理端 SHALL 提供 `node manager/src/main.ts init --data-dir <目录>`。它从 stdin 读第一个管理员的用户名和密码（各一行，不回显），在目录里建数据库、自签 CA 和中转端入口、使用端入口的证书，退出码 0。目录里已有数据库时，MUST 以退出码 2 结束，不改动任何文件。

#### Scenario: 初始化一个空目录
- **WHEN** 对一个空目录运行 `init`，stdin 依次给出 `admin` 和 `moor-test-admin-1`
- **THEN** 退出码 0；目录里有数据库文件、CA 证书和两个入口的证书；之后 `serve` 起来，`admin` 用这个密码能登录后台；目录下任何文件里都找不到 `moor-test-admin-1`

#### Scenario: 目录已经初始化过
- **WHEN** 对已经初始化过的目录再运行 `init`
- **THEN** 退出码 2，输出说明目录已初始化；目录里每个文件的内容和修改时间都没变

#### Scenario: 密码太短
- **WHEN** `init` 时 stdin 给出的密码为 7 个字符
- **THEN** 退出码 2，目录里没有留下数据库文件

### Requirement: 中转端入口的证书

`init` 生成的中转端入口证书 SHALL 带 SAN `DNS:moor-manager`，以及设置项"中转端入口的其他主机名"里的每一项；使用端入口证书带设置项"使用端入口的主机名"里的每一项和 `localhost`、`127.0.0.1`。两张证书都由数据目录里的 CA 签发。

#### Scenario: 中转端按 moor-manager 校验证书
- **WHEN** 测试把 `moor-manager` 解析到管理端的中转端入口，用数据目录里的 CA 作为唯一信任的 CA 连接
- **THEN** TLS 握手成功，证书的主机名校验通过

#### Scenario: 改了使用端入口的主机名
- **WHEN** 管理员把"使用端入口的主机名"改成 `moor.example.invalid`，然后重启管理端
- **THEN** 使用端入口的证书带 SAN `DNS:moor.example.invalid`，仍由同一个 CA 签发

### Requirement: 后台只监听本机

管理后台 SHALL 只监听 `127.0.0.1`，端口可以在设置里改，监听地址 MUST NOT 能改成别的地址。后台用 HTTP。后台的路径 MUST NOT 出现在中转端入口和使用端入口上。

#### Scenario: 后台的监听地址
- **WHEN** `serve` 启动后检查后台的监听地址
- **THEN** 只有 `127.0.0.1` 上的一个端口

#### Scenario: 设置里改后台的地址
- **WHEN** 管理员在设置里把后台的监听地址改成 `0.0.0.0`
- **THEN** 返回 400，`error` 为 `bad_setting`，`field` 为 `admin.host`，设置不变

#### Scenario: 在使用端入口上访问后台路径
- **WHEN** 在使用端入口上请求 `GET /admin/api/sub-accounts`
- **THEN** 返回 404

### Requirement: 校验 Host 头

后台 SHALL 只处理 Host 头为 `127.0.0.1:<端口>` 或 `localhost:<端口>` 的请求，其余一律返回 421，不执行请求，不返回数据。

#### Scenario: DNS 重绑定
- **WHEN** 已登录的管理员的浏览器以 Host `evil.example.invalid:<端口>` 请求 `GET /admin/api/sub-accounts`，带着有效的会话 cookie
- **THEN** 返回 421，响应里没有任何子账号的信息

### Requirement: 改数据的请求校验来源

后台所有改数据的请求（POST、PUT、PATCH、DELETE）SHALL 同时满足两点，否则返回 403、不执行：Origin 头是 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`；带请求头 `X-Moor-Admin: 1`。会话 cookie 设 `HttpOnly`、`SameSite=Strict`。

#### Scenario: 别的网站发来的请求
- **WHEN** 带有效会话 cookie 的 `POST /admin/api/sub-accounts` 的 Origin 为 `https://evil.example.invalid`
- **THEN** 返回 403，没有建子账号

#### Scenario: 缺自定义请求头
- **WHEN** Origin 正确、但没带 `X-Moor-Admin` 的 `DELETE /admin/api/sub-accounts/<ID>`
- **THEN** 返回 403，子账号还在

#### Scenario: cookie 的属性
- **WHEN** 管理员登录成功
- **THEN** 响应的 `Set-Cookie` 里会话 cookie 带 `HttpOnly` 和 `SameSite=Strict`，值匹配 `^moor_as_[A-Za-z0-9_-]{43}$`

### Requirement: 管理员登录和会话

后台 SHALL 用 `POST /admin/api/login` 登录，锁定规则和子账号相同：同一用户名连续 5 次失败锁 15 分钟。会话空闲 30 分钟过期，从登录起最长 12 小时。管理端只存会话凭据的 SHA-256。没登录或会话过期时，除登录外的后台接口返回 401。

#### Scenario: 没登录
- **WHEN** 不带会话 cookie 请求 `GET /admin/api/vms`
- **THEN** 返回 401

#### Scenario: 空闲过期
- **WHEN** 管理员登录后 31 分钟没有任何请求（测试用可注入的时钟），再请求 `GET /admin/api/vms`
- **THEN** 返回 401

#### Scenario: 最长 12 小时
- **WHEN** 管理员登录后每 10 分钟请求一次，第 12 小时零 1 分钟再请求
- **THEN** 最后这次返回 401

#### Scenario: 输错 5 次
- **WHEN** 管理员 `admin` 连续 5 次用错误的密码登录后台，再用正确的密码
- **THEN** 第 5 次和第 6 次返回 423，`error` 为 `locked`

#### Scenario: 退出
- **WHEN** 管理员调用 `POST /admin/api/logout` 后再用原来的 cookie 请求 `GET /admin/api/vms`
- **THEN** 返回 401

### Requirement: 管理员账号

管理员 SHALL 能在后台加其他管理员，所有管理员权限相同。用户名和密码的规则和子账号相同，管理员和子账号的用户名互不冲突。管理员 MUST NOT 能删除自己，也 MUST NOT 能删除最后一个管理员。管理员改自己的密码后，他的其他会话作废。

#### Scenario: 加管理员
- **WHEN** `admin` 加了管理员 `ops`
- **THEN** `ops` 能登录后台，能做 `admin` 能做的所有操作

#### Scenario: 删除自己
- **WHEN** `admin` 请求删除自己
- **THEN** 返回 409，`error` 为 `cannot_delete_self`，账号还在

#### Scenario: 改自己的密码
- **WHEN** `admin` 在两个浏览器里登录着，在第一个里改了自己的密码
- **THEN** 第一个浏览器的会话照常可用；第二个浏览器的下一个请求返回 401

### Requirement: 设置项

后台 SHALL 能查看和修改以下设置：
- 中转端入口、使用端入口的监听地址和端口，后台的端口；
- 使用端入口的主机名、中转端入口的其他主机名；
- 审计保留天数（1 到 3650，默认 180）；
- 空闲时长和等待上限（规则同 session-idle-reclaim）；
- 使用端连接的限速。

不合规的值返回 400，`error` 为 `bad_setting`，`field` 写明是哪一项。监听和证书相关的设置在重启管理端后生效，其余立即生效。

#### Scenario: 保留天数不合规
- **WHEN** 管理员把审计保留天数设为 0
- **THEN** 返回 400，`error` 为 `bad_setting`，`field` 为 `audit.retentionDays`，原来的值不变

#### Scenario: 改了监听地址
- **WHEN** 管理员把使用端入口的监听地址从 `127.0.0.1` 改成 `127.0.0.2`（端口都是 0，由系统分配）
- **THEN** 返回 200，响应里 `restartRequired` 为 `true`；管理端重启之前使用端入口仍监听在 `127.0.0.1` 上，重启后监听在 `127.0.0.2` 上

### Requirement: 下载 CA 证书

后台 SHALL 提供 `GET /admin/api/ca.crt`，返回 CA 证书的 PEM，交给子账号装到使用端。响应 MUST NOT 含任何私钥。

#### Scenario: 下载 CA 证书
- **WHEN** 管理员请求 `GET /admin/api/ca.crt`
- **THEN** 返回的 PEM 只有一个 `CERTIFICATE` 块，没有 `PRIVATE KEY` 字样；用它作为唯一信任的 CA 能连上使用端入口

### Requirement: 后台网页

后台 SHALL 提供中文网页，用浏览器打开 `http://127.0.0.1:<端口>/` 就能用：先登录，再管理子账号、VM、授权、审计、用量、告警和设置。来自子账号和 VM 的内容（审计正文、健康信息、授权链接等）MUST 按纯文本显示，不当作 HTML 解析。

#### Scenario: 用浏览器登录后台
- **WHEN** 用浏览器打开后台地址，填管理员的用户名和密码，点登录
- **THEN** 页面显示 VM 列表和子账号列表

#### Scenario: 在网页上建子账号并分配 VM
- **WHEN** 已登录的管理员在网页上新建子账号 `alice`，再把一台就绪的 VM 分配给她
- **THEN** 子账号列表里出现 `alice`；这台 VM 的状态显示"已分配"，分配对象是 `alice`

#### Scenario: 审计里的 HTML 按原文显示
- **WHEN** 子账号发出的消息是 `<img src=x onerror="document.title='pwned'">`，管理员在后台打开这段对话的审计
- **THEN** 页面上显示的是这段文字的原文；页面里没有因此多出 `img` 元素，页面标题没有变

### Requirement: 后台凭据不进日志

管理端的日志和错误信息 MUST NOT 出现管理员的密码、后台会话凭据、CA 和证书的私钥。

#### Scenario: 初始化和登录后的日志
- **WHEN** 运行 `init`、`serve`，管理员登录后台、加一个管理员、改一次自己的密码
- **THEN** 日志里找不到这几个密码、任何 `moor_as_` 开头的字符串和 `PRIVATE KEY` 字样
