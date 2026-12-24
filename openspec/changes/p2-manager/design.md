# Design

## Context

动机见 proposal.md 的 Why。和设计有关的现状（main e784be2）：

- **管理端**（`manager/src/`）只有网关：
  - `main.ts` 只接受 `--config <manager.json>`；
  - `gateway.ts` 起一个 HTTPS 服务器，`/agent`、`/client` 两个路径，按配置里的 `tokenSha256` 做 Bearer 鉴权；
  - `router.ts` 在 `attachClient` 里分配 `c<n>` 形式的 cid，转发时加上 cid，回来的响应按管理端自己分配的请求 ID 找回原连接；
  - `rate-limit.ts` 按每条连接一个令牌桶，`DEFAULT_LIMITS` 见 `config.ts`；
  - `tokens.ts` 的 `generateToken()` 是 32 字节的 base64url，`tls.ts` 用 @peculiar/x509 签 ECDSA P-256 的 CA 和服务器证书。
  - 没有任何持久存储。
- **中转端**：
  - 每个请求都必须带 cid；`client_gone`、`client_flow` 按 cid 处理，`client_flow` 暂停的是推给这个 cid 的事件；
  - `events.ts` 的 `subscriberCount` 是 `subscribers.size + cursors.size`，等回答的计时看它；
  - `sessions.ts` 的 `interrupt`：中断失败时直接抛出，不会接着停任务；`stopAllTasks` 照样停其余的任务，返回第一个失败；
  - 配置里 `claudePath` 可省略，exec 用配置的 `shell`。
- **使用端**：
  - client-core 用固定的 token 握手，握手回 401 或 403 时报 `auth_failed`，不再重连；
  - 桌面应用的 `auth-store.ts` 用 safeStorage 加密保存 token；`session-bridge.ts` 的 `stop()` 调 `session.interrupt {stopTasks:true}`，失败时把错误抛给渲染层；
  - 主窗口 CSP 的 `connect-src` 有 `ws: wss:`，`img-src` 有 `https:`。
- **实测结论**（2026-12-23，开发 VM，claude 2.1.330，探测脚本不进仓库）：
  - `claude auth login --claudeai` 用管道就能跑，不需要 TTY。stdout 打出短链接 `https://claude.ai/oauth/authorize?<不透明 id>`；BROWSER 收到的是完整的 `/cai/oauth/authorize` 链接。
  - 写入不含 `#` 的 code：提示 "That doesn't look like the full code..."，进程不退出。
  - 写入格式对但错误的 code：退出码 1，提示 "Couldn't log in: That code wasn't accepted..."。
  - `claude auth status --json` 的字段：loggedIn、authMethod、apiProvider、email、orgId、orgName、subscriptionType、planTier、loginExpiresAt 等。
  - 中转端环境里设 `ENABLE_CLAUDEAI_MCP_SERVERS=false`，它起的 claude 就不加载 claude.ai 连接器。
  - 宿主机的 Node 26.14.0 自带 `node:sqlite`，可以直接用。

## Goals / Non-Goals

**Goals：**
- 正式运行只靠数据目录里的数据库，鉴权和分配关系每条指令都查。
- 所有新行为都能在宿主机测到：假的建 VM 接口、按录制回放的 claude 命令行、可注入的时钟。
- 审计在使用端断开后照样记得到，同一条消息不重复记。
- 原有的配置文件模式和用它的测试一行不改。

**Non-Goals：**
- 不建真的 VM：Hyper-V 的实现在 P3a，接到 `VmProvider` 上是 P3b 的事。
- 不做 frpc，不做网络隔离：P2 让三个入口分别监听，哪个入口对谁开放由 P3b 定。
- 不做中转端（连同 SDK）的升级，在 P3b 做。
- 不做后台的双因素认证和内网访问。
- 不改命令行客户端，它仍用配置文件模式的固定 token，给开发和测试用。

## Decisions

### 1. 代码目录

- `manager/src/`：
  - `main.ts`：三种用法，见决策 2；
  - `app.ts`：`startManager(options)`，把存储、目录、网关、两个 HTTP API、调度组装起来。`serve` 和测试都调它；
  - `clock.ts`：时钟接口 `{ now(), setTimeout(fn, ms), clearTimeout(h) }` 和真实现；
  - `store/`：打开和迁移数据库，各表的读写；
  - `directory.ts`：`Directory` 接口和配置文件实现；数据库实现在 `accounts/directory.ts`；
  - `accounts/`：密码、锁定、子账号、记住登录、票据、子账号的 HTTPS API；
  - `admin/`：后台的 HTTP 服务器、会话、API、网页（`admin/ui/` 下的静态文件）；
  - `vm/`：`provider.ts`（接口和 `UnavailableProvider`）、`lifecycle.ts`；
  - `agent-ops/`：管理端发给中转端的请求，授权、健康、用量轮询、回收时长下发；
  - `audit/`：审计订阅、记录、写入、打码、外泄检测、查询、清理；
  - `usage/`：管理端自己的统计和报表。
- `agent/src/`：
  - `mgr-methods.ts`：`agent.*` 方法的分发和 cid 检查；
  - `claude-cli.ts`：跑 claude 命令行，可注入；
  - `sign-in/`：从 orca 摘的三个文件和授权状态；
  - `health.ts`、`quota.ts`、`connectors.ts`、`usage/`。
- `packages/protocol/`：`manager-methods.ts`（方法、参数和结果的 schema）、错误码 `SIGN_IN_FAILED`、保留的 cid、关闭码。
- `packages/test-kit/`：`manager.ts`（`startTestManager`）、`fake-provider.ts`、`fake-clock.ts`、claude 命令行的回放。
- P2 不碰 `manager/src/hyperv/`、`manager/hyperv/` 和 `scripts/vm/`（P3a 的目录），也不 import P3a 的代码。

### 2. 运行方式、数据目录和三个入口

- `node manager/src/main.ts --config <manager.json>`：照旧，开发、test-kit 和 P3a 用。
- `node manager/src/main.ts init --data-dir <目录> [--skip-acl]`：
  1. 目录里已有 `moor.db` 时，以退出码 2 结束，先查，不建也不改任何文件。
  2. 从 stdin 读两行：用户名、密码。stdin 是终端时用 raw 模式读密码，不回显；是管道时直接读。
  3. 先校验用户名和密码，不合规以退出码 2 结束，这时还没写任何文件。
  4. 生成 CA 和两张证书，写数据库（默认设置、第一个管理员）。每个文件先写成同目录的临时文件再 rename，`moor.db` 最后 rename。中途失败就删掉这次写的文件。
  5. 私钥文件写完 `chmodSync(0o600)`。Windows 上用 `icacls <目录> /inheritance:r /grant:r <USERDOMAIN>\<USERNAME>:(OI)(CI)F` 把目录权限收到当前用户。以参数数组调用，不经 shell。`--skip-acl` 跳过这一步，只给测试用：测试只用临时目录，不调 icacls。
- `node manager/src/main.ts serve --data-dir <目录>`：
  1. 打开数据库并迁移，读设置；
  2. 检查两张证书：SAN 和设置不一致，或 30 天内过期，就用同一个 CA 重签；
  3. 起三个监听，起调度；
  4. 启动后写一条 `listening` 日志，带三个入口实际的地址和端口；
  5. 收到 SIGINT、SIGTERM 时不再接新连接，关闭现有连接，等审计写完，关数据库，退出。
- 数据目录：

  ```
  moor.db（及 -wal、-shm）
  ca.crt  ca.key
  agent-entry.crt  agent-entry.key
  client-entry.crt  client-entry.key
  audit/<YYYY-MM-DD>.jsonl
  ```

- 三个入口：

  | 入口 | 协议 | 默认监听 | 路径 | 证书 SAN |
  |---|---|---|---|---|
  | 中转端入口 | HTTPS | `0.0.0.0:8443` | 只有 `/agent` | `DNS:moor-manager`，加设置里的其他主机名 |
  | 使用端入口 | HTTPS | `0.0.0.0:8444` | `/client`、`/client/api/*` | 设置里的主机名，加 `localhost`、`127.0.0.1` |
  | 管理后台 | HTTP | `127.0.0.1:8440` | `/`、`/admin/api/*`、静态文件 | 无 |

  - 不在表里的路径一律回 404，所以中转端入口上没有 `/client`，两个 HTTPS 入口上都没有后台。
  - 端口填 0 由系统分配，测试用。
  - CA 有效期 10 年，入口证书 2 年。
- 建 VM 的接口：`startManager({provider})` 可以注入。`serve` 在 P2 用 `UnavailableProvider`，新建 VM 返回 503，`error` 为 `no_provider`，不建记录。P3b 换成 Hyper-V 的实现。

### 3. 存储

- 用 `node:sqlite` 的 `DatabaseSync`，文件 `moor.db`，开 `journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`。
  - 同步 API 在主线程上调：查询都很小，走索引；审计正文不进数据库。
- 迁移：`PRAGMA user_version` 记版本，`store/schema.ts` 是按顺序排好的 SQL，打开时在一个事务里补上缺的。版本比代码新时拒绝启动，退出码 2。
- 表（概要）：
  - `admins(id, username, username_key UNIQUE, password_hash, created_at)`
  - `admin_sessions(token_hash PK, admin_id → admins ON DELETE CASCADE, created_at, last_used_at)`
  - `sub_accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username, username_key UNIQUE, password_hash, disabled, created_at)`：AUTOINCREMENT 保证删掉的 ID 不会再用，审计里的 ID 不会指错人。
  - `refresh_tokens(token_hash PK, sub_account_id → sub_accounts ON DELETE CASCADE, issued_at, expires_at, revoked_at)`
  - `vms`：
    - 基本信息：`id`（`vm-` 加 12 个小写十六进制字符）、`name`、`cpu_count`、`memory_mib`、`disk_gib`；
    - 状态：`state`、`create_failed`、`destroying`；
    - 凭据和建 VM 的数据：`agent_token_hash`（销毁时清空）、`provider_data`（JSON）；
    - 分配：`assigned_to`（→ sub_accounts，ON DELETE SET NULL）、`assigned_username`（快照，列表和审计显示用）；
    - 时间：`created_at`、`assigned_at`、`destroyed_at`、`last_seen_at`；
    - 其他：`seed_ejected`、`health`（JSON）、`health_at`、`login_invalid`、`duplicate_account`、`connectors`、`account_key`（查重复账号用的账号键，决策 13，由第 3 个迁移加）。
  - `vms` 上两个部分唯一索引：`name WHERE state != 'destroyed'`、`assigned_to WHERE state != 'destroyed'`。后一个是"一个子账号只有一台 VM"的最后一道防线。
  - `settings(key PK, value)`，值是 JSON。
  - `alerts(id, at, kind, vm_id, sub_account_id, source, detail, resolved_at)`
  - `audit_index(id, at, day, category, kind, sub_account_id, sub_account_name, vm_id, vm_name, sid, seq, file_offset, length)`，按 `day`、`(sub_account_id, at)`、`(vm_id, at)`、`(vm_id, sid, seq)` 建索引。
  - `audit_cursors(vm_id, sid, last_seq, PK(vm_id, sid))`
  - `usage_manager(day, sub_account_id, vm_id, model, input, output, cache_read, cache_write, cost_usd)`：没分配时 `sub_account_id` 记 0。
  - `usage_reported(vm_id, day, model, input, output, cache_read, cache_write, cost_usd, reported_at)`
  - `usage_counted(vm_id, sid, last_seq, PK(vm_id, sid))`：管理端统计用量已算到的序号（决策 14），由第 2 个迁移加。
- 内存里另有几份由数据库派生的缓存，数据库改完同步更新：分配关系（vmId → 子账号 ID）、中转端凭据的哈希（哈希 → vmId）。

### 4. 凭据的格式和保存

| 前缀 | 用途 | 有效期 | 保存 |
|---|---|---|---|
| `moor_at_` | VM 接入凭据 | 到 VM 销毁 | `vms.agent_token_hash`；原文只交给 `provider.create` |
| `moor_rt_` | 子账号记住登录 | 30 天，不滑动 | `refresh_tokens`；原文只在登录和改密码的响应里 |
| `moor_tk_` | 连接票据 | 60 秒，用一次 | 只在内存里：哈希 → `{subAccountId, refreshHash, expiresAt}`，重启即作废 |
| `moor_as_` | 后台会话 | 空闲 30 分钟，最长 12 小时 | `admin_sessions`；cookie `moor_admin` |

- 都是前缀加 `generateToken()`（32 个随机字节的 base64url，43 个字符）。只存整串的 SHA-256，按哈希查。
- 密码用 scrypt：
  - 参数 N=32768、r=8、p=1，32 字节，16 字节随机盐；
  - 存成 `scrypt$15$8$1$<盐>$<哈希>`，15 是 N 的以 2 为底的对数；
  - 用异步的 `crypto.scrypt`，`maxmem` 64 MiB，比较用 `timingSafeEqual`；
  - 用户名不存在时，拿一个固定的假哈希照样算一遍，耗时和存在时相近；
  - 同时进行的 scrypt 最多 4 个，排队超过 64 个时回 503 `busy`，免得有人靠猜密码把 CPU 打满。
- 密码 8 到 128 个字符（按 Unicode 码点数），不限字符种类。用户名 3 到 32 个字符，`^[A-Za-z0-9_.-]+$`，`username_key` 是转成小写后的值。
- 锁定由 `LoginThrottle` 负责，子账号和管理员各一份，都在内存里：
  - 按 `username_key` 记连续失败次数，用户名存不存在都记；
  - 第 5 次失败时锁 15 分钟；锁定期间不校验密码，直接回 423 和 `retryAfterSec`；
  - 期满或成功后清零；
  - 改密码时旧密码不对同样计数；
  - 最多记 10000 个用户名，满了先淘汰没锁定的里最旧的；
  - 时钟可以注入。
- 票据的校验在握手时做（决策 5）：先从表里删掉这张票据，再查它来自的记住登录凭据是否还有效、子账号是否启用。所以票据无论握手成不成功都只能用一次。
- 作废一个子账号的全部登录时（改密码、停用、重置密码、删除），同时删掉它在内存里的票据。

### 5. 网关：Directory 接口和两种模式

- 网关不再直接读配置里的 token，改为通过 `Directory` 接口查：

  ```ts
  interface Directory {
    /** 中转端握手：Bearer 原文 → 这台中转端，凭据无效时为 null。 */
    authenticateAgent(bearer: string): { agentId: string; label: string } | null;
    /** 使用端握手：票据模式下会作废这张票据。 */
    authenticateClient(bearer: string):
      | { ok: true; identity: string; label: string; agentId: string }
      | { ok: false; status: 401 | 409 };
    /** 转发每个请求前调：这个身份此刻是否仍拥有这台中转端。 */
    ownsNow(identity: string, agentId: string): boolean;
  }
  ```

- 两种实现：
  - `ConfigDirectory(config)`：现在的行为，`identity` 是 `cfg:<客户端名>`，`ownsNow` 对配置里的那一对总为真。`startGateway({config})` 用它，接口和已有测试不变。
  - `DbDirectory`：查决策 3 的内存缓存，`identity` 是 `sub:<子账号 ID>`。
  - 数据库模式下中转端凭据和票据都是先算出整串的 SHA-256，再按哈希查表（Map 或数据库索引），不拿原文和存着的值逐字节比较。攻击者能控制的是原文，查表的耗时只和哈希有关，从耗时推不出存着的凭据的前缀，所以这等同于规格要求的固定时间比较；配置文件模式下的 token 仍是先哈希、再对两个等长摘要用 `timingSafeEqual` 比（`tokens.ts` 的 `tokenMatches`）。
- 握手的检查顺序：路径 → 有没有 Bearer → `authenticate*`（401 或 409）→ 这个身份的连接数（429）→ 升级。
- 网关对外多几个函数，由 `app.ts` 在相应的时刻调：
  - `disconnectIdentity(identity, code)`：断开一个子账号的所有连接；
  - `disconnectAgentClients(agentId, code)`：断开连着某台 VM 的所有使用端；
  - `disconnectAgent(agentId)`：断开这台 VM 的中转端。
- 关闭码：
  - 4001 账号已停用或删除；
  - 4002 VM 已收回，或不再拥有这台 VM；
  - 4003 登录已失效（改密码、重置密码）。

  常量放在 protocol 里，和现有的 4000（被新连接取代）放在一起。
  - 网关原来的心跳超时用的是 4001（`gateway.ts` 的 `CLOSE_CODES.heartbeatTimeout`，没有写进任何规格），和这里的"账号已停用"撞了：使用端把心跳超时当成停用，会删掉保存的凭据。心跳超时改用 4004，也放进 protocol 的常量；使用端对 4004 照普通断线处理，按退避重连。已有测试按常量名断言，不用改。
- 转发前的检查：每个使用端请求转发前调 `ownsNow`，为假时不转发，以 4002 关闭这条连接。断开时清掉这条连接在路由表里的登记，已转出去的请求，响应回来时找不到连接，直接丢弃。
- 方法名以 `agent.` 开头的使用端请求，在 `METHODS` 校验之前就回 `UNKNOWN_METHOD`，不转发。
- 按身份限速：令牌桶按 `identity` 共用，用引用计数，最后一条连接断开时删掉。各条连接仍各自暂停、各自恢复读取，只是从同一个桶里取额度。连接数上限也按 `identity` 计。
  - 配置文件模式下同一个 token 的多条连接也合在一起算了。实施时先 grep 出断言"每条连接各自限速"的测试，确认没有再改。
- 两个 HTTPS 入口：`startGateway` 加 `entries` 选项，每个入口有自己的监听、证书和允许的路径。使用端入口上 `/client/api/*` 的普通 HTTP 请求交给子账号 API（决策 6）。不传 `entries` 时照旧是一个服务器两个路径。
- 审计的接入点：路由加一个 `observer`，在转发使用端请求时、收到响应时、转发流帧时、收到 cid 为 `mgr` 的帧时各调一次。observer 抛出的异常在路由里接住，记 `internal_error`，不影响转发。
- 日志：连接成功记 `identity`、`vm`、`cid`；鉴权失败只记路径、状态码和失败的类别（`bad_token`、`ticket_used`、`expired` 这一类），不记凭据。日志模块另加一层按格式打码（决策 11），作为第二道防线。

### 6. 子账号的 HTTPS API

- 挂在使用端入口的 `/client/api/` 下，和 WSS 同一个主机和端口。使用端从网关地址推出来：`wss://h:p/client` → `https://h:p/client/api/...`。
- 通用规则：
  - 只接受 POST，其他方法回 405；
  - `Content-Type` 必须是 `application/json`，否则回 415；
  - 请求体超过 16 KiB 回 413，解析不了或字段不对回 400 `bad_request`；
  - 响应都是 JSON 的 `{error, ...}` 或结果，带 `Cache-Control: no-store`。
- 四个接口：
  - `login`：`{username, password, clientVersion?}`。
    - 成功回 200 `{refreshToken, expiresAt}`，`expiresAt` 是 ISO 时间；
    - 用户名不存在或密码不对回 401 `bad_credentials`，两种情况的响应逐字节相同；
    - 密码对但已停用回 403 `disabled`；
    - 锁定中回 423 `{error:'locked', retryAfterSec}`；
    - 每次都记登录审计：socket 地址，`clientVersion` 截前 64 个字符。
  - `ticket`：Bearer 记住登录的凭据。
    - 回 200 `{ticket, expiresInMs: 60000, vm: {name} | null}`；
    - 凭据过期回 401 `expired`，已作废回 401 `revoked`（停用会作废全部凭据，所以停用也是这个），格式不对或查不到回 401 `bad_credentials`。
  - `logout`：Bearer 记住登录的凭据，作废这一个，回 204。已作废的再退出也回 204。
  - `password`：Bearer 加 `{oldPassword, newPassword}`。依次检查：
    1. 锁定中回 423；
    2. 旧密码不对回 403 `bad_credentials`，并计数；
    3. 新密码不合规回 400 `weak_password`；
    4. 成功：换密码哈希，作废这个子账号全部的记住登录凭据，删掉它的票据，签一个新凭据，以 4003 断开它的所有连接，回 200 `{refreshToken, expiresAt}`。
- 过期超过 7 天的 `refresh_tokens` 行，每天清理一次。

### 7. 管理后台

- 用 `http.createServer`，只监听 `127.0.0.1`。设置里的 `admin.host` 只读，改成别的值回 400 `bad_setting`。
- 每个请求先查 Host 头：必须是 `127.0.0.1:<实际端口>` 或 `localhost:<实际端口>`（localhost 不区分大小写），否则回 421。这一条防 DNS 重绑定。
- `/admin/api/*` 改数据的请求（POST、PUT、PATCH、DELETE）还要满足两条，否则回 403：
  - Origin 是 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`，没有 Origin 也拒绝，`error` 为 `bad_origin`；
  - 带 `X-Moor-Admin: 1`，`error` 为 `missing_header`。
- 出错的响应都是 `{error, message, ...}`：`error` 是给程序判断的英文代码，`message` 是页面直接显示的中文，例如 `sign_in_failed` 的 `message` 是"授权失败"。页面不自己翻译代码，对照表只在服务端一份，集成测试就能断言显示的文字。
- 不回任何 CORS 头。所有响应带：
  - `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`；
  - 页面的 CSP：`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`。
- 会话：
  - cookie 为 `moor_admin=<moor_as_...>; HttpOnly; SameSite=Strict; Path=/`。后台是 127.0.0.1 上的 HTTP，不加 Secure；
  - 每次带会话的请求刷新 `last_used_at`；超过 30 分钟没用，或签发满 12 小时，就作废；
  - 没登录回 401。除了登录，`/admin/api/*` 在找路由之前先查会话：没登录时不管路径存不存在、方法对不对都回 401，不透露有哪些接口；登录以后才分 404 和 405。
- 管理员账号：
  - 所有管理员权限相同；
  - 删自己回 409 `cannot_delete_self`，删最后一个回 409 `last_admin`；
  - 改自己的密码后，自己的其他会话作废，当前会话保留。
- API（都在 `/admin/api` 下）：

  | 路径 | 用途 |
  |---|---|
  | `POST login`、`POST logout`、`GET me`、`POST password` | 登录、退出、当前管理员、改自己的密码 |
  | `GET/POST admins`、`DELETE admins/:id` | 管理员 |
  | `GET/POST sub-accounts`、`POST sub-accounts/:id/{disable,enable,reset-password}`、`DELETE sub-accounts/:id` | 子账号 |
  | `GET/POST vms`、`GET vms/:id`、`POST vms/:id/{assign,restart,destroy,probe}` | VM |
  | `POST vms/:id/sign-in/{start,submit,cancel}` | 授权 |
  | `GET audit`、`GET audit/session` | 审计 |
  | `GET usage` | 用量 |
  | `GET alerts`、`POST alerts/:id/resolve` | 告警 |
  | `GET/PUT settings` | 设置 |
  | `GET ca.crt` | 下载 CA 证书 |

- 删除子账号要带 `confirmName`（等于用户名）。顺序：
  1. 作废全部登录，以 4001 断开它的连接；
  2. 有 VM 就按决策 8 销毁；销毁失败回 502 `destroy_failed`，子账号保持停用，管理员可以重试删除；
  3. 删掉这一行。
- 设置：

  | 键 | 说明 |
  |---|---|
  | `agentEntry.host`、`agentEntry.port`、`agentEntry.extraHostnames` | 中转端入口 |
  | `clientEntry.host`、`clientEntry.port`、`clientEntry.hostnames` | 使用端入口 |
  | `admin.port` | 后台端口，`admin.host` 固定为 `127.0.0.1` |
  | `audit.retentionDays` | 1 到 3650，默认 180 |
  | `reclaim.idleMs`、`reclaim.unattendedMs` | 同 session-idle-reclaim |
  | `limits.client.*` | 使用端的令牌桶参数和连接数上限 |

  - 监听和证书相关的键改了要重启才生效，响应带 `restartRequired: true`；
  - 回收时长改了立即用 `agent.setReclaim` 发给所有在线的中转端；
  - 限速改了立即重建各身份的令牌桶，已有的积累量截到新上限。
- 网页：`admin/ui/` 下的 `index.html`、`app.js`（原生 ES 模块，不打包）、`style.css`，由后台直接提供。
  - 用 hash 路由分页：VM、子账号、审计、用量、告警、设置、管理员。
  - 所有数据都用 `textContent` 和 `createElement` 放进页面，不对数据用 `innerHTML`：审计正文、VM 名、健康信息都可能来自子账号。
  - 授权链接用 `<a>` 显示，先用 `new URL()` 按决策 12 的规则查过才设 `href`，带 `rel="noopener noreferrer"`。
  - `fetch` 统一加 `X-Moor-Admin: 1`。
  - 界面测试要找的元素带 `data-testid`，表在 `manager/test/ui/ids.ts`。

### 8. VM 生命周期和建 VM 的接口

- 接口在 `manager/src/vm/provider.ts`，照 B.3：

  ```ts
  interface VmCreateSpec { vmId: string; cpuCount: number; memoryMiB: number; diskGiB: number; agentToken: string }
  interface VmProvider {
    create(spec: VmCreateSpec): Promise<{ providerData: unknown }>;
    ejectSeed(vmId: string, providerData: unknown): Promise<void>;
    restart(vmId: string, providerData: unknown): Promise<void>;
    /** 关机并删除 VM 和它的文件。VM 已不存在算成功（幂等）。 */
    destroy(vmId: string, providerData: unknown): Promise<void>;
    state(vmId: string, providerData: unknown): Promise<'running' | 'stopped' | 'missing'>;
  }
  ```

  - `providerData` 原样存进 `vms.provider_data`，以后每次调用传回。
  - P3b 的适配层负责：由 vmId 生成 Hyper-V 的 VM 名，分配 VLAN 号存进 providerData，再调 P3a 的模块。
  - `state` 只在后台 VM 详情页点"查询 VM 状态"（`POST vms/:id/probe`）时调。
- 每台 VM 的操作排进它自己的队列，依次执行。例如删除会等还在进行的 `create` 结束。
- 新建：
  1. 校验参数，失败回 400 `bad_spec` 和 `field`；名字重复回 409 `name_taken`；
  2. 生成 vmId 和接入凭据，插入 `creating` 的记录（只有哈希），回 201；
  3. 在后台调 `provider.create`，把凭据原文交给它，之后不再持有。成功时存 providerData；失败时标 `createFailed: provider_error`，日志只记错误的类别。
- 创建超时：新建时用时钟定 15 分钟的计时器；`serve` 启动时，对还在 `creating`、没连上过的 VM，按 `created_at` 补算剩下的时间。到时还没连上就标 `createFailed: timeout`。
- 中转端连上时：
  - `creating`、没标 `createFailed`：转为 `awaiting_auth`；
  - `seed_ejected` 为 0：调 `ejectSeed`，成功后置 1；失败记日志 `eject_seed_failed`，下次连上再试；
  - 标了 `createFailed` 的：接受连接，但状态和标记都不变。
- 分配：`POST vms/:id/assign {subAccountId}`，在一个事务里依次检查：
  1. VM 已销毁 → 409 `destroyed`；
  2. 标了 `createFailed` → 409 `create_failed`；
  3. 正在销毁 → 409 `destroying`；
  4. 已分配 → 409 `already_assigned`；其他没就绪的状态 → 409 `not_ready`；
  5. 子账号不存在 → 404 `no_such_sub_account`；已停用 → 409 `sub_account_disabled`；
  6. 子账号已有未销毁的 VM → 409 `already_has_vm`。
- 重启：调 `provider.restart`，不要求在线。已销毁、标了 `createFailed` 的都回 409。
- 销毁（收回和删除是同一个接口 `POST vms/:id/destroy {confirmName}`）：
  1. `confirmName` 不对回 400 `confirm_mismatch`，什么都不做；已销毁回 409 `destroyed`；
  2. 持久化 `destroying = 1`，从内存的分配关系里去掉这台（之后 `ownsNow` 为假）；
  3. `disconnectAgentClients(vmId, 4002)`；
  4. 中转端在线时发 `agent.logout`，最多等 30 秒。失败或超时记进审计，继续往下走；不在线直接跳过；
  5. 清空 `agent_token_hash` 并持久化，再 `disconnectAgent(vmId)`。中转端重连时握手回 401；
  6. 调 `provider.destroy`。没有 providerData（create 没成功）也调，接口本身是幂等的；
  7. 成功：`state = destroyed`、`destroying = 0`，记下 `destroyed_at`，这台 VM 的未处理告警标为已处理；失败：保持 `destroying = 1`，回 502 `destroy_failed`。
  - 重试时，第 2 到 5 步已经做过的跳过（凭据哈希已空），直接到第 6 步。
  - 每一步的结果都记进管理审计。
- 状态只往前走。删除可以从任何未销毁的状态直接到 `destroyed`，也算往前。
- 在线状态：中转端连上时置 `online`，断开时清掉。`last_seen_at` 在内存里随收到的帧更新，每 60 秒和断开时写回数据库。

### 9. 管理端发给中转端的请求

- 保留的 cid 是 `mgr`，管理端自己发的请求和审计订阅都用它。
- 路由给每条中转端连接加一个 `mgr` 通道：`requestAgent(agentId, method, params, {timeoutMs})` 返回 Promise。
  - 请求 ID 用 `m<n>`，和转发使用端请求的 ID 分开编号；
  - 响应按 ID 找回，用 protocol 里的 schema 校验结果；
  - 中转端断开时，未完成的请求都以 `agent_offline` 失败。
- 中转端发来的、cid 为 `mgr` 的事件、`subscription_lost` 和流帧，只交给审计，不投递给任何使用端。流帧直接丢弃：管理端不开流。
- 方法（protocol 的 `MANAGER_METHODS`，和使用端能调的 `METHODS` 分开）：

  | 方法 | 参数 | 结果 | 管理端等多久 |
  |---|---|---|---|
  | `agent.signIn.start` | `{}` | `{url}` | 75 秒 |
  | `agent.signIn.submit` | `{code}` | `{}` | 90 秒 |
  | `agent.signIn.cancel` | `{}` | `{}` | 10 秒 |
  | `agent.logout` | `{}` | `{}` | 30 秒 |
  | `agent.health` | `{}` | 见决策 13 | 30 秒 |
  | `agent.usage` | `{}` | `{days: [{day, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd}]}` | 120 秒 |
  | `agent.setReclaim` | `{idleMs, unattendedMs}` | `{}` | 10 秒 |

- 新错误码 `SIGN_IN_FAILED`，`data.reason` 见 wire-protocol。`agent.logout` 失败回 `EXEC_FAILED`。
- 中转端这一侧：`agent.*` 的请求 cid 不是 `mgr` 时，走"未知方法"那条路径，回 `UNKNOWN_METHOD`。`session.list`、`session.subscribe` 照常接受 cid 为 `mgr` 的请求。
- 选 RPC、不新增 ctl 种类的理由：这些操作都要知道成功还是失败、要有超时，RPC 现成就有；新增 ctl 还要另做应答。要点 C.7 里"中转端定期发 ctl 上报健康"改成管理端每 60 秒调一次 `agent.health`，调度放在管理端，测试用一个时钟就能控制。

### 10. 审计

**订阅**（`audit/subscriber.ts`，每条中转端连接一个）
- 中转端连上时：以 `mgr` 调 `session.list`；对每个会话，`afterSeq` 取 `audit_cursors` 里的值，没有就取 0，调 `session.subscribe`。`audit_cursors` 里有、但列表里没有的会话，删掉它的游标。
- observer 看到转发的 `session.open` 成功、拿到 `sid` 时，如果还没订阅它，就订阅。
- 收到事件时：
  - `seq` 不大于游标的跳过；
  - SDK 的 `stream_event` 不记，但照样推进游标；
  - 其余的写一条消息记录；是 `result` 的，同时交给用量统计（决策 14）；
  - 游标在内存里立即推进（判重用）；数据库里的游标等这条记录和它前面排队的记录都写完再存，中途停掉时宁可重记几条，不跳过没写下的。
- 收到 `subscription_lost {sid, oldestSeq}`：`oldestSeq - 1` 大于游标时，写一条缺口记录，范围是游标 + 1 到 `oldestSeq - 1`；把游标设为 `oldestSeq - 1`，再以它为 `afterSeq` 重新订阅。
- 背压：写入队列里待写的字节超过 8 MiB 时，对 cid `mgr` 发 `client_flow` 暂停，降到 2 MiB 以下再恢复。中转端照常缓冲事件，挤出缓冲就会发来 `subscription_lost`，落成一条缺口记录。

**记录**
- 每条一行 JSON：

  ```json
  {"v":1,"id":123,"at":"2026-12-24T01:02:03.456Z","cat":"chat","kind":"message","vm":{"id":"vm-…","name":"vm-a"},"sub":{"id":7,"name":"alice"},"sid":"…","seq":42,"message":{…}}
  ```

  - `cat` 是 `chat`、`exec`、`file`、`admin`、`login` 之一；缺口记录是 `cat: chat`、`kind: gap`。
  - `sub` 取这一刻 VM 分配给的子账号，没分配为 `null`。
- 会话指令：
  - 要记的方法：`session.open`、`send`、`answer`、`interrupt`、`setModel`、`setEffort`、`setPermissionMode`、`stopTask`、`close`；
  - 在响应回来、或者请求作废（连接断开、超时）时写一条：参数加结局 `{ok:true}`、`{error:<码>}` 或 `{abandoned:true}`；`session.open` 的记录里带结果中的 `sid`；
  - `session.list`、`session.subscribe`、`session.pendingRequests` 不记。
- exec：
  - 在响应回来时写：命令行、工作目录、stdin、stdout、stderr、退出码、`truncated`；
  - stdin、stdout、stderr 各自存前 256 KiB，另记总字节数和完整内容的 SHA-256；
  - 命令行含 `mcp add-json` 时，stdin 按 JSON 解析，`env`、`headers` 下的每个值换成 `[已打码]`，再序列化；解析不了的，整段换成 `[无法解析，已省略]`。确定是 JSON 的只按 JSON 值处理，不再交给文本规则（lessons）。
- `exec.stream`：
  - 请求参数在打开时记下；
  - stdin 取使用端发来的 DATA 帧，stdout、stderr 取中转端发来的 DATA、DATA_STDERR 帧，规则同 exec；
  - 退出码取 END 帧；
  - 在 END、ERROR、取消或连接断开时写一条。
- 文件：
  - `fs.rename`、`fs.remove`、`fs.mkdir`：在响应回来时写路径和结局；
  - `fs.upload`、`fs.download`：在流结束时写路径、字节数、按管理端转发的 DATA 帧算的 SHA-256，以及结局（完成、取消、出错）。不存内容。
- 管理操作和登录，在对应的处理函数里直接写。授权只记开始、成功、失败及原因、取消，不记 code 和链接。

**写入**（`audit/writer.ts`）
- 一条队列串行写：按记录的 `at` 选 `audit/<UTC 日期>.jsonl`，用以 `'a'` 打开的 FileHandle 追加 `JSON.stringify(记录) + '\n'`。追加完成后，写一行 `audit_index`，带字节偏移和长度。
- 启动时恢复：最新那个文件的长度超过索引记到的末尾时，把后面完整的行补进索引。文件末尾没有换行（上次写到一半）时，先追加一个 `'\n'`，只追加不改原有内容；读的时候半截行解析失败，显示为"损坏的一行"。
- 清理：启动时和每天 UTC 00:05 各一次，删掉日期早于"今天 − 保留天数"的文件和索引行。例如保留 30 天时，31 天前的删，30 天前和 29 天前的留。时钟可以注入。

**查询**
- `GET audit?subAccountId&vmId&from&to&category&before&limit`：按索引查，再按偏移从文件里读正文。`limit` 最多 200，按 `id` 倒序分页。
- `GET audit/session?vmId&sid`：一个会话按 `seq` 排列的消息和指令。
- 只在后台；使用端入口上没有这些路径，回 404。

### 11. 凭据打码和外泄告警

- 打码（`audit/redact.ts`）：遍历记录里所有的 JSON 字符串值和对象的键（凭据可能出现在键里，例如工具调用的参数；第 1 轮审查 B9），依次替换；键打码后和同一对象里已有的键撞名时，在后面加 `#2`、`#3`……直到不撞，值都留着：
  - `moor_(?:at|rt|tk|as)_[A-Za-z0-9_-]{43}` → `[已打码:moor]`；
  - `sk-ant-[a-z]{3,8}[0-9]{2}-[A-Za-z0-9_-]{20,}` → `[已打码:claude]`，覆盖 `sk-ant-oat01-`、`sk-ant-ort01-`、`sk-ant-api03-`、`sk-ant-admin01-` 等。
  - 管理端手里没有大多数凭据的原文（只存哈希），所以审计只能按格式打码。
- 日志模块对每个字符串字段过同样的两条规则，作为第二道防线。第一道是根本不把这些字段交给日志。
- 外泄检测（`audit/leak-detect.ts`）：
  - 查两样东西：上面那条 Claude 凭据的格式，和字面的 `.credentials.json`；
  - 查的范围：
    - 会话指令的参数和消息（工具调用的路径、命令都在里面）；
    - exec 的命令行、stdin 和完整的输出（不只是存下来的前 256 KiB）；
    - `exec.stream` 的全部流数据；
    - 文件操作的路径；
    - 下载流的数据；
  - 查到就在 `alerts` 里写一条 `credential_leak`：时间、子账号、VM、来源（`chat`、`exec`、`file`、`download`）和审计记录的 ID；
  - 同一台 VM、同一来源，60 秒内的多次命中合成一条，记次数。
- 跨分片：`StreamScanner` 把上一块的最后 255 个字节接在这一块前面再查，按 latin1 解码，二进制数据也能查。一个流告警一次后不再查。上传是从使用端到 VM 的方向，不查。
- 查不到的情况写进 Risks：编码或加密后再带走、拆成几条消息、UTF-16 的文件。

### 12. Claude 授权

**中转端**（`agent/src/sign-in/`）
- 从 orca cb8c17e9 摘三个文件，文件头写来源和改动，`THIRD_PARTY_NOTICES` 里已登记 orca：
  - `claude-pasted-code-login.ts`：链接识别、code 不完整的提示识别、10 分钟超时。改动：通道换成 RPC，状态由 `SignInManager` 持有；
  - `claude-command-process.ts`：只要 Linux 分支，以独立进程组启动、结束时杀整个组。改动：spawn 可以注入；
  - `claude-sign-in-browser.ts`：生成 BROWSER 脚本（`#!/bin/sh`，把 `$1` 追加到一个文件里），放在 0700 的临时目录，授权结束后删掉。改动：路径和权限。
- `start`：
  1. 有进行中的授权就先结束它；
  2. 以管道启动 `claude auth login --claudeai`，环境是中转端的子进程环境（决策 15）加上 `BROWSER`；
  3. 同时扫 stdout、stderr 的每一行（去掉 ANSI 控制序列）和 BROWSER 写的文件（每 500 毫秒看一次），第一条合格的链接作为结果返回；
  4. 60 秒内没有，或者进程先退出了，就结束进程，回 `SIGN_IN_FAILED no_link`。
  - 合格的链接：`https`，主机是 `claude.ai` 或 `claude.com`，路径是 `/oauth/authorize` 或 `/cai/oauth/authorize`，`redirect_uri` 如果有，不能指向本机，而且只能出现一次（出现多次按本机处理）。"本机"按解析出的主机判断：去掉末尾的点后是 `localhost` 或以 `.localhost` 结尾；IPv4 在 127.0.0.0/8 或是 0.0.0.0；IPv6 是 `::1`、`::` 或 IPv4 映射的上述地址（第 1 轮审查 B7、C5）。
- `submit {code}`：
  - 没有进行中的授权回 `not_started`；
  - code 为 1 到 4096 个字符、不含空白和控制字符，否则回 `BAD_REQUEST`，免得多写出一行；
  - 上一次提交还在等结果时回 `BAD_REQUEST`；
  - 写入 `code + '\n'` 后等：
    - 进程退出码 0 → `{}`；
    - 退出码非 0 → `code_rejected`；
    - 出现 "doesn't look like the full code"（不区分大小写）→ `incomplete_code`，进程留着；
    - 60 秒内都没有 → 结束进程，回 `timeout`。
- 从 `start` 起满 10 分钟就结束进程，之后提交回 `not_started`。`cancel` 结束进程，回 `{}`。
- code 和 stdout 的内容（里面有链接）都不进日志。错误信息是固定的文字。

**管理端**（`agent-ops/sign-in.ts`）
- `start`：
  1. 检查 VM：已销毁 → 409 `destroyed`；标了 `createFailed` → 409 `create_failed`；不在线 → 409 `agent_offline`；
  2. 发 `agent.signIn.start`；
  3. 收到的链接用管理端自己的 `link-check.ts` 再查一遍，规则同上，再加上不许带用户名密码、不许非默认端口。不合格回 502 `bad_link`，并发 `agent.signIn.cancel`；
  4. 回 200 `{url, expiresAt, warning?}`，已分配的 VM 带 `warning: 'assigned_vm'`。
  - `link-check.ts` 不和中转端共用代码：它是兜底的检查，判定要和被查的那份分开写（lessons「兜底扫描不和被查对象共用全部判定」）。
- `submit`：
  1. code 不含 `#` → 400 `incomplete_code`，不发给中转端；含空白、控制字符或超过 4096 个字符 → 400 `bad_code`；
  2. 发 `agent.signIn.submit`，结果这样映射：

     | 中转端的结果 | 后台的响应 |
     |---|---|
     | `{}` | 200 |
     | `SIGN_IN_FAILED`，reason 为 `code_rejected`、`incomplete_code`、`not_started`、`timeout`、`cancelled` | 409，`error` 同 reason |
     | `SIGN_IN_FAILED`，reason 为 `no_link` | 502 `no_link` |
     | `SIGN_IN_FAILED`，reason 不认识 | 409 `sign_in_failed`，页面显示"授权失败" |
     | 中转端离线、连接断开 | 409 `agent_offline` |
     | 等不到回应 | 504 `agent_timeout` |

  3. 成功后：`awaiting_auth` 转为 `ready`，去掉 `loginInvalid`，立即取一次健康信息，查重复账号（决策 13）。
- 管理端自己也记 10 分钟的期限，用来在页面上显示"已超时"。

### 13. 健康、额度和连接器

**中转端**
- `agent.health` 每次调用时现取：
  - `claude --version`（10 秒）和 `claude auth status --json`（15 秒），并行跑；
    - `auth status` 以非 0 退出时，一般 `auth` 为 `null`；例外是 stdout 是合法 JSON 且 `loggedIn` 为 `false`，这时照常返回 `auth` 对象（`loggedIn: false`）。依据：录制 `auth-status-logged-out`（claude 2.1.330，空配置目录）里没登录就是输出这样的 JSON 并以 1 退出；不这样处理，管理端永远标不上 `loginInvalid`。
  - 家目录的 `statfs` 和内存（Linux 读 `/proc/meminfo` 的 MemAvailable，其他平台用 `os.freemem()`）。
- 连接器和额度由后台计时器维护：中转端启动时先跑一次，之后每 10 分钟一次，结果缓存起来，随 `agent.health` 返回。
  - 连接器：在去掉 `ENABLE_CLAUDEAI_MCP_SERVERS` 的环境里跑 `claude mcp list`，最多 60 秒。以 `claude.ai ` 开头的行，取到第一个 `:` 之前作为名字。超时或失败时，`connectors` 为 `null`。
  - 额度：照 orca 的 `claude-oauth-credentials.ts` 从 `<配置目录>/.credentials.json` 读 `claudeAiOauth.accessToken`，照 `claude-oauth-usage-request.ts` 请求 `https://api.anthropic.com/api/oauth/usage`（请求头照 orca，15 秒超时），把 `five_hour`、`seven_day` 映射成 `{percent, resetsAt}`。
    - 失败原因：401 或 403 → `unauthorized`；没有凭据文件或 token → `no_credentials`；网络错误 → `network`；响应不对 → `bad_response`。
    - token 只放在内存里组请求头，不进日志和错误信息。
    - 请求函数可以注入，测试用录制的回应。
- 结果的形状：

  ```ts
  {
    claudeVersion: string | null;
    auth: { loggedIn: boolean; authMethod; email; orgId; orgName; subscriptionType; planTier; loginExpiresAt } | null;
    disk: { totalBytes: number; freeBytes: number } | null;
    memory: { totalBytes: number; availableBytes: number } | null;
    connectors: string[] | null; connectorsCheckedAt: string | null;
    quota: { fiveHour: { percent: number; resetsAt: string | null }; sevenDay: { percent: number; resetsAt: string | null } } | null;
    quotaError: 'unauthorized' | 'no_credentials' | 'network' | 'bad_response' | null; quotaCheckedAt: string | null;
  }
  ```

**管理端**（`agent-ops/health.ts`）
- 中转端连上后，用时钟每 60 秒取一次，第一次在连上 60 秒后。结果存进 `vms.health`，同时更新几个标记：
  - `loginInvalid`：`ready` 或 `assigned` 的 VM，`auth.loggedIn` 为 `false` 时标上，告警一次。重新授权成功，或者之后又是 `true`，就去掉。
  - `connectors`：列表不为空时标上；列表变了才再告警一次。
  - `duplicateAccount`：账号的键是 `orgId + '\n' + email` 转小写。每次更新健康信息时，在未销毁、有账号信息的 VM 里重算；新出现的重复，在告警页记一条。键存在 `vms.account_key`：某次取不到 `auth`（命令失败，为 `null`）时沿用上次存下的键，不因此去掉标记、恢复后也不再告警；`auth` 有但缺 `orgId` 或 `email`（比如没登录）时键清空。VM 销毁成功后也重算一次，剩下的那台不再标着（第 1 轮审查 B11）。
- 这些信息只经 `mgr` 通道到管理端，后台之外没有出口。

### 14. 用量

- 管理端自己统计（`usage/manager-usage.ts`）：
  - 来源是审计订阅收到的 `result`，按收到时刻的 UTC 日期归到某一天；
  - `modelUsage` 里每个模型取 `inputTokens`、`outputTokens`、`cacheReadInputTokens`、`cacheCreationInputTokens`、`costUSD`，加到（日期、子账号、VM、模型）这一格上；
  - 没有 `modelUsage` 时，用 `usage` 和 `total_cost_usd` 记在模型为 `unknown` 的那一格上；
  - 同一序号只算一次：审计游标只挡住内存里已处理过的，数据库里的游标落后于记录（中途停掉时会重收几条），所以另用 `usage_counted` 表记每个（VM、会话）已统计到的最大序号，和累加在同一个事务里写；序号不大于记下的就跳过（第 1 轮审查 B6）。
- 中转端上报（`agent/src/usage/`）：
  - 照 orca 的 `transcript-record-parser.ts`、`claude-usage-dedupe-key.ts`、`claude-model-pricing.ts` 摘，文件头写来源；
  - 扫 `<配置目录>/projects` 下的全部 `*.jsonl`：自己写递归，跳过符号链接；按固定并发 8 读；
  - 每个文件按（大小、修改时间）在内存里缓存解析结果，没变的不重新解析；
  - 按（UTC 日期、模型）汇总，价格表里没有的模型 `costUsd` 为 `null`；只返回最近 400 天。
- 管理端每小时调一次 `agent.usage`，第一次在连上 5 分钟后。对返回的每个（VM、日期、模型）整格替换，没返回的格子不动。
- 报表 `GET usage?from&to&groupBy`，`groupBy` 可以是日期、子账号、VM、模型。两份数字并列，中转端上报的那一栏标题是"VM 上报，含 exec 里跑的 claude，可能不准"。中转端上报的只有 VM 维度，子账号取这台 VM 分配给的人。
- 5 小时和每周额度只在后台的 VM 页显示。使用端的用量显示照 P1c 不变。

### 15. 中转端的其他改动

- **停止（A2、F2）**：`interrupt` 改成：
  1. 先中断，失败时记下 `{reason, step:'interrupt'}`，不抛出；
  2. `stopTasks` 为真时，照样调 `stopAllTasks`，它的第一个失败记为 `{reason, step:'stop_task'}`；
  3. 有失败就回 `CONTROL_FAILED`，`data` 取第一个失败。
  - `ControlFailedData` 加可省略的 `step`。只有 `session.interrupt` 带它，`session.stopTask` 的错误不变。
- **审计订阅不算订阅者**：`subscriberCount` 不算 cid 为 `mgr` 的订阅者和游标。
- **`agent.setReclaim`**：校验两个值（0 到 2147483647 的整数），通过后立即替换回收时长，对所有会话重算到期时刻。不合法回 `BAD_REQUEST`，原来的时长不变。
- **子进程的环境**：每次启动子进程时由当前的 `process.env` 算出 `childEnv = {...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CONFIG_DIR?}`（生产中 `process.env` 不变，和启动时算一份等价；进程内的测试中转端能看到测试后来设的变量），显式传给 SDK 的 `env`、exec 和 claude 命令行（lessons「想要的默认值显式传给 SDK，不靠省略」）。不改 `process.env`，进程内的测试中转端就不会污染测试进程。
- **`claudeConfigDir`**：中转端配置加一个可省略的绝对路径。设了就放进 `childEnv` 的 `CLAUDE_CONFIG_DIR`，扫用量、读额度凭据也用它；没设时用继承来的 `CLAUDE_CONFIG_DIR`，再没有就用 `~/.claude`。端到端测试和收尾时的真实授权，都靠它用独立的配置目录。
- **claude 命令行**（`claude-cli.ts`）：
  - `runClaudeCli(args, {stdin?, timeoutMs, env?})` 返回 `{code, stdout, stderr, timedOut}`；`spawnClaudeCli(args, {env})` 给授权用；
  - 命令是配置的 `claudePath`，没配就用 PATH 里的 `claude`；以参数数组启动，不经 shell；
  - `AgentOptions` 可以注入 `spawnClaudeCli`，测试用回放。
- 生产环境 VM 里的 claude 自动更新，开发 VM 仍固定 2.1.330。中转端（连同 SDK）怎样升级，在 P3b 做。

### 16. client-core

- `ClientOptions.token` 可以是字符串，也可以是 `() => Promise<string>`：
  - 是函数时，每次连接前调一次；
  - 它以 `TokenError{kind}` 失败时：`network` 按连接失败处理，照常退避重连；`auth`、`no_vm` 停止重连，发出 `{type:'token_unavailable', reason}`。
- 握手回 409 时，同样停止，发出 `token_unavailable`，`reason` 为 `no_vm`。
- 关闭码：先发出 `{type:'closed_by_manager', code}`，然后：
  - 4001：停止重连；
  - 4002、4003：立即重连一次，不等退避，之后按取票据的结果走。
- 字符串 token 的行为不变，命令行客户端和已有测试不受影响。
- 新增 `account-api.ts`：`login`、`ticket`、`logout`、`changePassword`，用 `node:https`，只信任传入的 CA，不关证书校验。桌面应用和测试都用它。

### 17. 桌面使用端

- 登录页：
  - 字段：网关地址、用户名、密码、可选的 CA 证书，页面上写"会话内容会被记录"；
  - 地址必须以 `wss://` 开头，路径为空或 `/` 时补成 `/client`。
- 登录：调 `account-api.login`，成功后由 `auth-store` 保存地址、CA、用户名、`expiresAt` 和 `safeStorage` 加密的 `refreshToken`，然后用取票据的函数连接。
  - 错误提示：
    - 401 → "用户名或密码不对"；
    - 423 → "尝试次数过多，请 N 分钟后再试"（N 由 `retryAfterSec` 向上取整到分钟）；
    - 403 `disabled` → "账号已停用"；
    - TLS 校验失败 → "证书校验失败"；
    - 网络不通 → "连不上管理端"。
- 取票据的函数：
  - 401 → `TokenError('auth')`；`vm` 为 `null` → `TokenError('no_vm')`；网络错误 → `TokenError('network')`；
  - 拿到票据时，把 `vm.name` 交给主窗口，标题设为 `Moor - <名字>`。
- 应用对 client-core 的状态这样处理：
  - `token_unavailable no_vm`：显示没有分配 VM 的页面。上一次关闭码是 4002 时，另显示"VM 已被收回"。页面上有"重试"按钮，另每 60 秒自动重试一次；
  - `token_unavailable auth`：删掉保存的凭据，回登录页，提示"登录已失效，请重新登录"；
  - `closed_by_manager 4001`：删掉保存的凭据，回登录页，提示"账号已停用"。
- 改密码：
  - 设置菜单里加"改密码"，填原密码、新密码、确认新密码；
  - 两次新密码不一致时只在本地提示，不发请求；
  - 成功后先保存新凭据，再提示"密码已修改"。随后连接以 4003 断开，client-core 立即重连，用新凭据换到票据，不回登录页；
  - 403 → "原密码不对"；400 `weak_password` → "新密码至少 8 位"。
- 退出登录：先调 `logout`（失败也继续），再删掉保存的凭据，回登录页，地址、CA 和用户名预先填好。
- 停止的提示（F2、H3）：`session-bridge.ts` 的 `stop()` 按错误种类换成中文，交给渲染层显示：

  | 错误 | 提示 | 这一轮 |
  |---|---|---|
  | 连接断了（`ClientError('disconnected')`） | 连接断了，停止没有完成 | 照常进行 |
  | 等不到回应（`ClientError('timeout')`） | VM 没有回应，停止没有完成 | 照常进行 |
  | `CONTROL_FAILED`，`step` 为 `interrupt` | 这一轮没能中断 | 照常进行 |
  | `CONTROL_FAILED`，`step` 为 `stop_task` | 有后台任务没能停掉 | 中断已成，按已停止收尾 |
  | 其他 | 停止没有完成 | 照常进行 |

- CSP（R8）：
  - 主窗口改为 `connect-src 'self'`，`img-src 'self' data: file:`（去掉 `https:`）；WebSocket 和 HTTPS 请求都在主进程里，渲染层用不到远程连接；
  - 回复里的远程图片：给 marked 加图片的渲染函数，DOMPurify 之后再把剩下的 `<img>` 统一处理：`src` 是 `http:` 或 `https:` 的，换成指向它的链接，文字是"[图片] <alt>"，点击走现有的 `shell.openExternal`；
  - `crpage://` 网页预览的 CSP 不改。它预览的是从 VM 下载下来的 HTML，内容本来就来自 VM，而且跑在单独的 origin 里，读不到主窗口。去掉 `connect-src https:` 会让预览页里的请求失效，换不来安全上的好处。
- 日志脱敏：主进程的 `log-redact.ts` 对已知的原文（这次登录的密码、凭据、票据）精确替换，再加 `moor_rt_`、`moor_tk_` 的格式规则。

### 18. 新的测试手段

**测试管理端**（`packages/test-kit/src/manager.ts`）
- `startTestManager(opts)`：
  - 在 `moor-test-*` 临时目录里 `init`（带 `--skip-acl`），三个入口都监听 `127.0.0.1:0`；
  - 中转端入口证书的其他主机名里加 `localhost`，端到端测试的反向隧道连的是 localhost；
  - 进程内调 `startManager`，注入假的建 VM 接口和假时钟（都可省略）。
- 返回值：各入口的地址和 CA，以及几个辅助函数：
  - `adminSession()`：登录后台，带好 cookie、Origin 和自定义头；
  - `createSubAccount(name, password)`；
  - `createVm(name)`：返回 vmId 和假接口截下的接入凭据；
  - `markReady(vmId)`：测试专用，直接改数据库，跳过真实授权，只在进程内的句柄上有，没有 HTTP 入口；
  - `assign`、`ticket`、`restart`、`stop`。
- 中转端照旧用 `startTestAgent`，传入凭据和中转端入口的地址。

**假的建 VM 接口**（`fake-provider.ts`）
- 记下每次调用和参数，截下 `agentToken`；
- 可以让下一次某个方法失败（`failNext('destroy')`），也可以让它停住、由测试放行（`hold('create')`）。用 hold 不用延时赛跑（lessons）。

**假时钟**（`fake-clock.ts`）
- `now()`、`setTimeout`，`advance(ms)` 按到期顺序执行到期的计时器。
- 创建超时、锁定、票据过期、会话期限、健康和用量的轮询、审计清理，都用它测。中转端的授权期限用配置的短时长测。

**claude 命令行的回放**
- 录制格式和 SDK 录制相同，复用 test-kit 的 `createReplaySpawn`：按参数选录制，等到录制里的 `in` 行才放出后面的输出。
- 补一项：回放记下启动时的环境变量，用来断言 `BROWSER`、`CLAUDE_CONFIG_DIR`、`ENABLE_CLAUDEAI_MCP_SERVERS`。
- 在真实录制上改出的故障录制，注明依据：
  - `auth-login-link-localhost`：基于 `auth-login-rejected`，把链接换成带本机回调的。真实的 `--claudeai` 不打这种链接；
  - `mcp-list-connectors`：基于 `mcp-list-vm`，多一条 `claude.ai Gmail`。开发 VM 的账号不一定接了连接器；
  - `auth-logout-hang`：基于 `auth-logout`，去掉输出和自己退出的那一行，退出记录标成 `killed`；命令行回放对 `killed` 的录制一直等到被结束进程（stdin 关上也不退出，review.md 第 69 条），测"退出登录超时"。

**录制**（任务组 2，用户已事先同意）
- 扩展 `scripts/record-claude-cli.ts`：
  - 用临时的 `CLAUDE_CONFIG_DIR`：
    - `auth-login-incomplete`：等到链接后写入不含 `#` 的 code，录到提示后结束进程；
    - `auth-login-rejected`：写入 `moor-test-AbCd#EfGh`，录到退出码 1；
    - `auth-status-logged-out`：不登录直接查，`loggedIn` 为 `false`；
    - `auth-logout`：不登录直接退出，录下输出和退出码；
  - 用开发 VM 的登录（只读，不耗额度）：
    - `auth-status`：`claude auth status --json`；
    - `mcp-list-vm`：去掉 `ENABLE_CLAUDEAI_MCP_SERVERS` 后跑 `claude mcp list`；
    - `quota`：请求一次额度接口，存回应的 JSON。access token 只在内存里。
- 脱敏：`redact-recording.ts` 加按字段的规则：
  - `email` → `moor-test@example.invalid`；
  - `orgId` → 全零的 UUID；
  - `orgName` → `Moor Test Org`；
  - 授权链接的查询部分 → 固定的假值。
- 录完先跑 `pnpm scan:secrets`，再提交。

**界面测试**
- 后台用 Playwright 的 `chromium.launch({ channel: 'msedge' })`，用系统自带的 Edge，不下载浏览器。manager 加 devDependency `playwright` 1.66.1，和 client 同版本。
- 放在 `manager/test/scenarios/admin-console/*.ui.test.ts`，进 ui 层（只在 Windows 上、串行）。CI 的 windows-2025 runner 自带 Edge。
- 每条有网页的需求只留一两个用例：登录、建子账号并分配、审计里的 HTML 按原文显示、已分配 VM 授权时的提示。其余的都在集成层直接测 HTTP API。

**场景放在哪一层**
- 管理端的行为：`manager/test/scenarios/<能力>/*.int.test.ts`，用测试管理端、进程内中转端和 client-core。
- 中转端的 `agent.*`、A2、`mgr` 不算订阅者、`setReclaim`：`agent/test/scenarios/<能力>/*.int.test.ts`，用回放。
- 依赖 Linux 的，写成 `*.linux.test.ts`，在 `pnpm test:vm` 里跑：
  - 授权进程组整组结束；
  - `/proc/meminfo` 和 `statfs`；
  - BROWSER 脚本的权限和清理。
- 使用端：
  - 取票据、关闭码、停止提示的逻辑，放 `client/test/scenarios/desktop-client/*.int.test.ts`；
  - 登录页、没有 VM 的页面、改密码、标题、CSP、远程图片，放 `*.ui.test.ts`。
- 耗时预算同 p1c：单元 0.1 秒、集成 2 秒、界面 10 秒。

**端到端**（`manager/test/e2e/p2.e2e.test.ts`，用户已事先同意跑一次）
- 管理端数据库模式跑在宿主机，开发 VM 的中转端经反向隧道连进来。
- test-kit 加 `createDevVmProvider()`：
  - `create` 用 `startVmAgent` 起一个中转端，把凭据经 ssh 的 stdin 交过去，配置独立的 `claudeConfigDir`（`/tmp/moor-test-<运行编号>-*`）；
  - `destroy` 按 PID 结束这个中转端，删掉它的目录。
- 测两件事：
  - **真 claude 的授权失败路径**：在独立配置目录的 VM 上，拿到真链接；提交不完整的 code、错误的 code；取消；用短时长配置测超时。再收回这台 VM，测 `agent.logout` 和销毁。
  - **对话**：另起一个用开发 VM 原有登录的中转端，用 `markReady` 跳过授权，分配给子账号，用 client-core 发一轮 haiku 消息，断言审计里有消息和 `result`、用量有一行。这台 VM 测完直接停掉，**不收回**：收回会发 `agent.logout`，开发 VM 原来的登录就没了。
- 和 P3a 的端到端测试撞上就等。

### 19. 跟变更一起改的文档

- `docs/architecture.md`：
  - 3.1：第 7 条改为"用量以管理端统计为准，中转端扫 jsonl 上报作参考"；第 9 条写明健康信息由管理端调 `agent.health` 获取；
  - 3.3：加管理端专用的 `agent.*` 方法、保留的 cid `mgr`、关闭码 4001 到 4003、错误码 `SIGN_IN_FAILED`；
  - 4.1：删掉"一个子账号可以分到多台 VM"，改为同一时间只有一台；"待授权"改为由管理员点"开始授权"发起，理由是链接 10 分钟就过期，自动发起没有意义；补上 `createFailed`、`destroying` 两个标记和收回的顺序；
  - 4.2：第 1 到 4 步改为管理员发起，后台再查一遍链接，code 不含 `#` 时直接提示；加上重新授权和重复账号的警告；
  - 4.3：审计的来源是 `mgr` 订阅；补上打码和外泄告警；
  - 4.4：用户 API 写明路径；管理后台改为只监听 127.0.0.1、v1 不做双因素认证；中转端接入写明 `moor_at_`。Hyper-V 编排和 frpc 两条不动（P3a、P3b）；
  - 第 7 节 P2 那行：写明三个入口分开监听是 P2 做的，P3b 只做 frpc 和网络上的开放范围；
  - 8.1、8.2、8.5 改为"已定（2026-12-23）"，写明结论；收尾时真实授权的测试结论写进 8.1；
  - 8.3 第 1 条：按身份合计限速已在 P2 做；
  - 8.4："伪造重新授权的链接"一条改为：已分配的 VM 允许重新授权，后台提示管理员确认授权页。
- 第 1 节「已定决策」不改。
- `THIRD_PARTY_NOTICES`：orca 已登记，补上新摘的文件清单。

### 20. 和其他变更的关系

- P3a（`p3a-vm-infra`）并行：它只新增 `vm-image`、`vm-provisioning`、`vm-network-isolation` 三份规格，代码在 `manager/src/hyperv/`、`manager/hyperv/`（或 `scripts/vm/`）。两边的规格和代码目录不重叠。
- architecture.md 两边改不同的段落。后合回 main 的那个变更，merge main 时解决冲突，两边的修改都保留。
- P3b 在本变更合回后做：把 P3a 的模块接到 `VmProvider`，托管 frpc，定三个入口的监听地址和网络开放范围，以及中转端的升级办法。

## Risks / Trade-offs

- [8.1：子账号把订阅凭据编码、加密或拆开后带走，检测查不到] → 用户已接受。检测只对明文格式有效；收回时先请中转端退出登录。收尾时的真实授权测试会看"退出登录后，带走的那份凭据还能不能用"，结论写进 architecture 8.1。
- [审计里的子账号密码查不出来] → 密码只存 scrypt 哈希，没法按原文匹配，也没有固定格式。登录页提示"会话内容会被记录"，写进 architecture 8.2。
- [VM 里的 claude 自动更新后可能和 SDK 0.3.330 不兼容] → 健康信息带 claude 版本，后台能看到。升级策略在 P3b 定。
- [经 frp 进来时，记到的 IP 都是 frpc 的本机地址] → P2 记 socket 地址。锁定只按用户名，不按 IP。P3b 开 proxy protocol 后才有真实 IP。
- [锁定的计数在内存里，管理端重启就清零] → 攻击者没法让管理端重启；如果以后需要，再挪进数据库。
- [按用户名锁定，别人可以故意输错把某个子账号锁住 15 分钟] → 接受。这是不按 IP 锁的代价，锁定期短，管理员能在审计里看到失败记录。
- [P2 的中转端入口默认监听 `0.0.0.0`，在局域网上可见] → 网络隔离是 P3b 的事；中转端入口只接受 `moor_at_` 凭据，没有凭据什么也做不了。
- [`node:sqlite` 在主线程同步执行] → 查询都很小、有索引，审计正文不进数据库。如果后台的审计查询变慢，再把查询挪到 worker。
- [审计订阅和使用端订阅都从中转端拉一份事件，带宽翻倍] → 中转端到管理端走 VM 网络，不经 frp；`stream_event` 管理端收到后丢弃。
- [`agent.logout` 能不能让已经带出 VM 的凭据失效，还没有实测] → 收尾时的真实授权测试会回答这个问题。如果不能，在 8.1 写明。

## Migration Plan

- 配置文件模式（`--config`）保留：开发初始化脚本、test-kit 和命令行客户端照常用。
- 正式部署是新装：先 `init` 建数据目录，再 `serve`。没有旧数据要迁移。
- 使用端：P1c 存的 `auth.json` 里是客户端 token。新版本读到旧格式时当作没有登录，删掉 token 字段，显示登录页，地址和 CA 预先填好。
- 中转端只加可省略的配置字段和新方法，旧配置照常能用。
- P3b 要做的：Hyper-V 的 `VmProvider`、frpc、入口的网络开放范围、中转端升级。
- 要撤掉整个变更时，回退合回 main 的那个合并提交。

## Open Questions

- 退出登录（`claude auth logout`）能不能让已经复制走的凭据失效：收尾时请用户做一次真实授权，顺带测，结论写回本文件和 architecture 8.1。
