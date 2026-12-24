# Tasks

## 怎么做

**每组的做法**

每组是一个功能，组内按以下顺序做：
1. 涉及安全的组，先读 `docs/review-and-testing.md`「审查循环」的安全审查必查项，按它设计和写测试；
2. 接口还没有时，先由主代理写接口定义（类型和函数签名，不含实现）；
3. 派子代理按规格写场景测试。子代理只看本变更的 specs、design.md、接口定义和公共测试工具，不看实现；
4. 写实现和单元测试；
5. 提交前主代理自查（每组最后一项），单项测试通过后一起提交，tasks.md 的勾选随这次提交。接着做下一组，不逐组审查。

单项测试分两档（`docs/review-and-testing.md`「什么时候跑什么」）：
- 改代码时：`pnpm test:related <改动的文件...> <本组的场景测试文件...>`；
- 一组提交前：`pnpm test:related <改动的文件...> <本能力的场景测试目录...>`。
- 每个提交前都跑 `npx tsc --noEmit -p .`，只改测试也跑。

场景放在哪一层按 design.md 决策 18「场景放在哪一层」：管理端和中转端的行为写集成测试（`*.int.test.ts`），界面层每条需求只留一两个用例，依赖 Linux 的写成 `*.linux.test.ts`。规格里每个场景的去处在各组的场景测试任务里写明，不在本组测的写明放到哪一组。

改代码、测试和文档一律用 Edit 或 Write，不写一次性脚本。

**审查和标"需用户"的任务**
- 全部完成后在第 19 组统一审查，审查记录写进本变更目录的 `review.md`。
- 标"需用户"的任务，要先经用户同意或由用户完成。

**用户已事先同意的事**（2026-12-23），做到时不用再问：
- 第 2 组用开发 VM 录制 `claude auth login --claudeai`、`claude auth status --json`、`claude mcp list` 的输出和额度接口的回应：
  - 用独立的 `CLAUDE_CONFIG_DIR`，不登录成功；
  - 额度接口和 `auth status` 要用开发 VM 原有的登录，只读，不耗额度；
  - 录下的 email、组织名等脱敏后再提交。
- 第 19 组跑一次端到端测试：管理端数据库模式，开发 VM 的中转端，真 claude（haiku）。

**需用户、不能事先同意的事**（做到时停下来找用户）
- 第 19 组收尾时，请用户在后台对开发 VM 做一次真实授权，约 5 分钟：
  - 用独立的 `CLAUDE_CONFIG_DIR` 起一个中转端实例来做；
  - 顺带测：复制一份凭据文件，在原处退出登录，再用复制的那份跑 `claude auth status` 和一次很短的 haiku `claude -p`，看是否被拒，把结论写进 design.md 和 architecture.md 8.1；
  - 做完删掉这个临时目录；
  - 先提醒用户：退出登录有可能连带让开发 VM 原来的登录失效，那样要用户重新登录一次。

**端到端测试同一时间只跑一个**：P3a 也在开发 VM 和宿主机上跑端到端测试，撞上就等它跑完。

**开工前**
- 在本 worktree 先 `pnpm install --frozen-lockfile`，再跑 `node scripts/dev-init.ts`。
- 在本分支 `git merge main`（用 merge，不用 rebase）。

**怎么找代码**
- 规格在本变更的 `specs/`，做法在 `design.md`，按决策编号引用。
- orca 的代码只从 `reference/orca` 读，不读 `C:\Users\12953\Desktop\orca`。
- 不碰 P3a 的目录：`manager/src/hyperv/`、`manager/hyperv/`、`scripts/vm/`。

## 1. 设计文档（不写场景测试：这一组只改文档）

- [x] 1.1 按 design.md 决策 19 修改 `docs/architecture.md` 的 3.1、3.3、4.1–4.4（Hyper-V 编排和 frpc 两条不动）、第 7 节 P2 那行、8.1、8.2、8.3 第 1 条、8.4、8.5，单独提交。验证：
  - 这次提交只改了 `docs/architecture.md`，第 1 节和第 6 节的 diff 为空；
  - 4.1 里没有"一个子账号可以分到多台 VM"，写明了"待授权"由管理员点"开始授权"发起和理由；
  - 3.3 里有 `agent.signIn.start`、`mgr`、4001、`SIGN_IN_FAILED`；
  - 8.1、8.2、8.5 的标题带"已定"。

## 2. 录制和测试工具（不写场景测试：这一组是测试数据和工具，供第 3–18 组用）

- [x] 2.1 扩展 `scripts/record-claude-cli.ts`，加决策 18「录制」的七项：`auth-login-incomplete`、`auth-login-rejected`、`auth-status-logged-out`、`auth-logout`（临时配置目录），`auth-status`、`mcp-list-vm`、`quota`（开发 VM 的登录）。
  - `auth-login-*` 先断言 stdout 里出现了合格的授权链接，没出现就判无效、非 0 退出（lessons「实测 claude 的探测脚本先断言进入了要测的状态」）；
  - `quota` 的 access token 只在内存里，不写进录制、不打印；
  - 录制前后各取一次开发 VM `~/.claude/.credentials.json` 中 `claudeAiOauth` 部分的哈希，不同就以 1 退出；文件其他部分变了只打印提示（`claude mcp list` 会改写插件的 `mcpOAuth` 项，见 review.md 第 2 条；第 1 轮审查 E12 按实际做法改写）。

  验证：
  - `npx tsc --noEmit -p .` 通过；
  - 在宿主机运行，以 2 退出并打印用法；
  - 在开发 VM 上以不存在的项目名运行，以 2 退出。
- [x] 2.2 `scripts/redact-recording.ts` 加按字段的脱敏规则（决策 18）：`email`、`orgId`、`orgName`、授权链接的查询部分。补单元测试：
  - 每条规则各一个正例；
  - 拿 JSON 原文作反例：字段名相同但不在 `auth status` 结构里的值不动（lessons「新的文本规则拿 JSON 原文作反例测」）。

  验证：`pnpm test:related scripts/redact-recording.ts scripts/redact-recording.test.ts` 通过。
- [x] 2.3 需用户（已事先同意）：在开发 VM 上录制 2.1 的七项，脱敏后放进 `packages/test-kit/fixtures/claude-cli/manager/`（不和使用端假 claude 读的上一层放在一起，见 review.md）；在真实录制的基础上改出三段故障录制 `auth-login-link-localhost`、`mcp-list-connectors`、`auth-logout-hang`（决策 18「claude 命令行的回放」），文件里注明依据。更新 `packages/test-kit/recordings/README.md`。验证：
  - `pnpm test:related packages/test-kit/test/recordings.test.ts` 通过（查不到邮箱和 token 形式的字符串）；
  - `pnpm scan:secrets` 没有发现；
  - `auth-status.jsonl` 里的 `email` 是 `moor-test@example.invalid`。
- [x] 2.4 test-kit 的回放记下启动时的环境变量（`ReplaySpawnRecord.env`），CLI 录制能按参数选用（决策 18「claude 命令行的回放」）。补单元测试：
  - 按 `auth login --claudeai` 选中 `auth-login-rejected`，写入一行 code 后才放出后面的输出，以录制里的退出码结束；
  - `env` 里能读到启动时传入的 `BROWSER`。

  验证：`pnpm test:related packages/test-kit/src/replay.ts packages/test-kit/test/replay.test.ts packages/test-kit/test/recordings-replayable.test.ts` 通过。
- [x] 2.5 test-kit 加 `fake-clock.ts`、`fake-provider.ts`（决策 18）。补单元测试：
  - 假时钟：`advance` 按到期顺序执行，同一时刻按登记顺序；`clearTimeout` 后不执行；
  - 假接口：记下调用和截下的 `agentToken`；`failNext` 只让下一次失败；`hold` 住的调用由测试放行后才完成。

  验证：`pnpm test:related packages/test-kit/src/fake-clock.ts packages/test-kit/src/fake-provider.ts packages/test-kit/test/` 通过。

## 3. 协议（wire-protocol「P2 新增的错误码」「管理端专用的方法和保留的 cid」的协议部分）

- [x] 3.1 主代理写接口定义（决策 9、15、5）：
  - `MANAGER_METHODS` 和七个方法的参数、结果类型，schema 先写成占位；
  - 错误码 `SIGN_IN_FAILED` 和它的 `data` 类型；
  - `RESERVED_CID = 'mgr'`；
  - 关闭码常量 4001、4002、4003；
  - `ControlFailedData` 的可省略字段 `step`。

  验证：`pnpm typecheck` 通过。
- [x] 3.2 列出会受影响的旧测试：grep `ERROR_CODES`、`CONTROL_FAILED`、`ControlFailedData`、`toEqual` 和错误码列表，范围包括 `packages/protocol/test/`、`packages/client-core/test/`、`packages/cli/test/`、`agent/test/`、`manager/test/`、`client/test/`、`*.linux.test.ts` 和测试替身手写的回应。把清单写进本任务下面，作为 3.4 的输入（lessons「改协议形状时 grep 要包括……」）。验证：清单里每一项都写了文件和断言的位置。

  清单（2026-12-24 grep，范围如上，含 `*.linux.test.ts` 和测试替身）：
  - 本组要改：`packages/protocol/test/scenarios/wire-protocol/error-response.test.ts:17-34`，`toEqual` 断言错误码正好是十三个，加 `SIGN_IN_FAILED`、标题改成十四个。同一文件 `:36`、`:61` 按 `ERROR_CODES` 遍历，自动覆盖新码，不改。
  - 不受影响（部分比较或只列旧码）：`p1a-error-codes.test.ts:7,36`、`p1b-stream-and-ctl.test.ts:153,158`、`stream-channel/end-and-error-payload.test.ts:135`；`agent/test/sessions.int.test.ts:732,759` 用 `toMatchObject`。
  - 第 10 组（中转端实现决策 15 的 `step`）要改：`agent/test/scenarios/session-helpers.ts:468` 的 `controlFails` 用 `toEqual({ reason })`，`agent/test/scenarios/agent-session/stop-and-list.int.test.ts:191` 经它断言 `session.interrupt` 的 data，加了 `step` 后要带上 `step`。其余调用（`controls.int.test.ts`、`dormant.int.test.ts` 的 setModel、setEffort、stopTask）不带 `step`，不改。
  - 心跳关闭码 4001 → 4004：`manager/test/gateway.int.test.ts:53`、`scenarios/gateway-routing/flow-control.int.test.ts:554`、`rate-limit.int.test.ts:198,236,339,376`、`send-buffer.int.test.ts:207` 都按常量名 `CLOSE_CODES.heartbeatTimeout` 断言，不改；`gateway.int.test.ts:52` 的注释写着"4001"，改成按常量说。`auth.int.test.ts:55` 按 `CLOSE_CODES.replaced`，不改。
  - `*.linux.test.ts`（agent、manager、cli、client-core、test-kit、client 共 23 个）里没有 `ERROR_CODES`、`CONTROL_FAILED`、4001、`heartbeatTimeout`；测试替身里没有手写 `mgr` 和 `agent.*` 的回应。
- [x] 3.3 派子代理写场景测试，放在 `packages/protocol/test/scenarios/wire-protocol/p2.test.ts`：
  - 「P2 新增的错误码」的"管理端认得 SIGN_IN_FAILED"（解码层）；"原因不在列表里"里"后台显示授权失败"那一半放第 11 组；
  - `agent.*` 七个方法的参数、结果 schema：合法的通过，缺字段、类型不对、多余字段的不通过；
  - 「管理端专用的方法和保留的 cid」的"cid 不对的管理端方法""管理端发来的方法"放第 9 组（中转端），"使用端连接的 cid"放第 8 组（网关）。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 3.4 实现 schema 和常量，按 3.2 的清单改旧测试，补单元测试：新数组字段用 `failFastArray`，用"帧上限内塞满非法元素"测解码耗时（lessons）。`pnpm test:vm` 当组就跑。验证：
  - `pnpm test:related packages/protocol/src/ packages/protocol/test/scenarios/wire-protocol/` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。
- [x] 3.5 提交前自查：对照本组的规格逐条看，每个场景都有测试或写明了去处；`git diff` 里测试文件的删除行只有 3.2 清单里的形状修改。验证：查出的问题已改掉，或写明留到哪一组。

## 4. 存储、数据目录、`init` 和 `serve`（admin-console「初始化数据目录」「中转端入口的证书」「后台只监听本机」）

- [x] 4.1 先读「审查循环」的安全审查必查项。这一组涉及：CA 和证书私钥的落地与权限、icacls 的调用方式（参数数组，不经 shell）、管理员密码不进日志。把要测的项写在本任务下面。验证：清单至少包括"私钥文件权限""密码不出现在数据目录和日志里""`--skip-acl` 只跳过 icacls"。

  要测的项（按必查项「凭据有没有落地」「拼命令的地方有没有注入」「TLS 证书校验有没有被关掉」）：
  - 私钥文件权限：`ca.key`、`agent-entry.key`、`client-entry.key` 写完是 0600（Linux，`*.linux.test.ts`）；`serve` 重签证书时写的新私钥同样是 0600；
  - icacls 以参数数组调用、不经 shell：注入假的 spawn，断言命令是 `icacls`、参数是 `[<目录>, '/inheritance:r', '/grant:r', '<USERDOMAIN>\\<USERNAME>:(OI)(CI)F']`、没有 `shell: true`；用户名里带空格、`&`、`"` 时原样作为一个参数；icacls 失败时 init 失败并删掉这次写的文件；
  - `--skip-acl` 只跳过 icacls：带它时私钥照样是 0600、文件照样先写临时文件再 rename；
  - 密码不出现在数据目录和日志里：init 和 serve 之后，数据目录下每个文件（含 `-wal`）都找不到密码原文；init 的 stdout、stderr 和 serve 的日志里也没有；数据库里存的是 `scrypt$15$8$1$` 开头的哈希；
  - 私钥不出现在日志和 init 的输出里（找不到 `PRIVATE KEY`）；
  - 中途失败不留半截：注入在写某个文件之后失败，目录里不留这次写的任何文件（含临时文件）；
  - 已初始化的目录不改动：再跑 init 以 2 退出，所有文件的内容和修改时间不变，没有读 stdin 就退出；
  - 后台只监听 127.0.0.1；两个 HTTPS 入口上请求后台路径回 404；
  - TLS 不关校验：场景测试只信任数据目录里的 CA，`rejectUnauthorized` 保持默认（true），用 `servername: 'moor-manager'` 校验主机名；入口证书由这个 CA 签发，重签后 CA 不变。
- [x] 4.2 主代理写接口定义：
  - `store/` 的打开、迁移和各表的读写函数；
  - `clock.ts`；
  - `startManager(options)` 和它的返回值；
  - `initDataDir(options)`；
  - test-kit 的 `startTestManager(opts)` 和返回值（决策 18）。

  验证：`pnpm typecheck` 通过。
- [x] 4.3 派子代理写场景测试，放在 `manager/test/scenarios/admin-console/`：
  - `init.int.test.ts`：「初始化数据目录」三个场景，用子进程跑 `node manager/src/main.ts init`，带 `--skip-acl`，目录用 `makeTempDir`；
  - `certs.int.test.ts`：「中转端入口的证书」的"中转端按 moor-manager 校验证书"，用 `servername: 'moor-manager'` 连中转端入口，只信任数据目录里的 CA。"改了使用端入口的主机名"要用设置接口，放第 5 组；
  - `listen.int.test.ts`：「后台只监听本机」的"后台的监听地址"。"设置里改后台的地址"放第 5 组，"在使用端入口上访问后台路径"放第 6 组（那时使用端入口上才有 API）。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 4.4 实现存储和迁移（决策 3），补单元测试：
  - 在空库上迁移到最新；
  - `user_version` 比代码新时拒绝打开；
  - 两个部分唯一索引：同名的未销毁 VM、同一子账号的两台未销毁 VM 都插不进去，已销毁的不算。

  验证：`pnpm test:related manager/src/store/` 通过。
- [x] 4.5 实现 `init`、`serve` 和 `startManager` 的骨架（决策 2）：数据目录、CA 和两张证书、三个监听（这一组的后台和使用端入口只有 404）、`listening` 日志、退出时关闭。同时实现 test-kit 的 `startTestManager`。补单元测试：
  - 已初始化的目录：所有文件的内容和修改时间不变；
  - 中途失败时删掉这次写的文件；
  - 私钥文件在 Linux 上是 0600（`*.linux.test.ts`）；
  - Windows 上 icacls 以参数数组调用（注入一个假的 spawn 断言参数）；
  - 证书的 SAN 和设置不一致时 `serve` 重签，CA 不变。

  验证：
  - `pnpm test:related manager/src/ packages/test-kit/src/manager.ts manager/test/scenarios/admin-console/` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。
- [x] 4.6 提交前自查：对照本组的规格逐条看；按 4.1 的清单逐条过一遍；没有改弱已有断言。验证：查出的问题已改掉，或写明留到哪一组。

  自查结果（2026-12-24）：4.1 的每一项都有测试（私钥 0600 在 `data-dir.linux.test.ts`，icacls 的参数和失败清理、skip-acl、中途失败、已初始化不改动在 `data-dir.int.test.ts`，密码和私钥不落地、只信任数据目录的 CA、后台只在 127.0.0.1、HTTPS 入口上没有后台路径在场景测试里）。本组没有改已有测试。留到第 5 组：`init.int.test.ts` 的"初始化一个空目录"后半句用 HTTP 登录后台（这一组先用数据库里的哈希验证）；「中转端入口的证书」"改了使用端入口的主机名"；「后台只监听本机」"设置里改后台的地址"。留到第 6 组："在使用端入口上访问后台路径"。

## 5. 管理后台的 API（admin-console「校验 Host 头」「改数据的请求校验来源」「管理员登录和会话」「管理员账号」「设置项」「下载 CA 证书」「后台凭据不进日志」）

- [x] 5.1 先读「审查循环」的安全审查必查项。这一组涉及：后台鉴权、DNS 重绑定、CSRF、会话凭据。把要测的项写在本任务下面。验证：清单至少包括"Host 不对回 421""没有 Origin、Origin 不对、缺自定义头都回 403""会话过期""锁定""`moor_as_` 不进日志"。

  要测的项（按必查项「凭据有没有落地」，以及后台鉴权、DNS 重绑定、CSRF）：
  - Host 不对回 421：别的主机名、端口不对、不带端口、没有 Host、IPv6 写法，都不执行、不返回数据（带着有效 cookie 也一样）；静态页面同样检查；
  - 没有 Origin、Origin 不对（别的主机、`https`、端口不对、`null`）、缺 `X-Moor-Admin: 1` 都回 403，不执行；登录本身也要满足（防登录 CSRF）；GET 不要求 Origin；
  - 会话：没登录、cookie 不对、过期（空闲 30 分钟、最长 12 小时，用假时钟）、退出后、被删的管理员的会话，都回 401；数据库里只有会话凭据的 SHA-256；
  - cookie 带 `HttpOnly`、`SameSite=Strict`、`Path=/`，值匹配 `^moor_as_[A-Za-z0-9_-]{43}$`；
  - 锁定：连续 5 次失败锁 15 分钟，锁定期间密码对也回 423；用户名不存在也计数；改密码时旧密码不对也计数；
  - 不回 CORS 头；每个响应带 `X-Content-Type-Options`、`X-Frame-Options`、`Referrer-Policy`、`Cache-Control: no-store`；
  - `moor_as_`、管理员密码、私钥不进日志和错误响应：登录、加管理员、改密码之后，日志里找不到；错误响应不回显收到的密码；
  - 下载 CA 证书只有一个 `CERTIFICATE` 块，没有 `PRIVATE KEY`；
  - `admin.host` 改不了（400 `bad_setting`）。
- [x] 5.2 主代理写接口定义：后台 HTTP 服务器、会话、`LoginThrottle`、管理员和设置的 API 处理函数，以及 `/admin/api` 的请求和响应类型（决策 7）。验证：`pnpm typecheck` 通过。
- [x] 5.3 派子代理写场景测试，放在 `manager/test/scenarios/admin-console/`，用 `startTestManager` 和假时钟：
  - `host-origin.int.test.ts`：「校验 Host 头」「改数据的请求校验来源」；
  - `admin-login.int.test.ts`：「管理员登录和会话」五个场景；
  - `admins.int.test.ts`：「管理员账号」三个场景；
  - `settings.int.test.ts`：「设置项」两个场景（"改了监听地址"用 `startTestManager` 的重启，地址 `127.0.0.1` 改 `127.0.0.2`，端口都是 0）、「后台只监听本机」的"设置里改后台的地址"、「中转端入口的证书」的"改了使用端入口的主机名"；
  - `ca-download.int.test.ts`：「下载 CA 证书」；
  - `admin-logs.int.test.ts`：「后台凭据不进日志」，收集 `init` 子进程的输出和 `serve` 的日志。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 5.4 实现后台服务器的 Host、Origin、自定义头检查和安全响应头（决策 7），补单元测试：Host 的大小写、带不带端口、端口不对；Origin 为 `null`、协议不对、端口不对。验证：`pnpm test:related manager/src/admin/server.ts` 通过。
- [x] 5.5 实现管理员的密码、锁定、会话、管理员账号和设置的 API（决策 4、7），出错的响应都带 `message`。补单元测试：
  - scrypt 的存储格式能解析，参数不对的拒绝；
  - `LoginThrottle` 满 10000 项时先淘汰没锁定的；
  - 会话的空闲和最长期限用假时钟测；
  - 设置的每个键都有一个不合规的例子。

  验证：
  - `pnpm test:related manager/src/admin/ manager/src/accounts/passwords.ts manager/src/accounts/throttle.ts manager/test/scenarios/admin-console/` 通过；
  - 本组的场景测试全部通过。
- [x] 5.6 提交前自查：对照本组的规格逐条看；按 5.1 的清单逐条过一遍；对 Host 检查和 Origin 检查各做一次变异检查（去掉检查，确认对应的测试各自失败）。验证：查出的问题已改掉，或写明留到哪一组；变异检查的结果写进本任务下面。

  自查结果：
  - 5.1 的清单逐条都有测试（场景测试在 `host-origin`、`admin-login`、`admins`、`settings`、`ca-download`、`admin-logs`，边界在 `admin-server.test.ts`、`throttle.test.ts`、`admin-session-api.test.ts`、`admin-server.int.test.ts`）。
  - 查出并改掉：没有 Host 头的请求被 Node 自己回 400（关掉 `requireHostHeader`，回 421）；规格「没登录」要的 `GET /admin/api/vms` 回 401 在 vms 路由出现前做不到（改为先查会话再找路由，design.md 决策 7 已补）。
  - 留到后面的组：静态页面（第 11 组）现在回 404，Host 检查已经覆盖 `/`；后台网页显示 `message`（第 11 组）。
  - 变异检查：去掉 Host 检查，`host-origin.int.test.ts` 的"DNS 重绑定""Host 的各种错法""Host 不对的改数据请求不执行""不回 CORS 头……"4 条失败；去掉 Origin 检查，"别的网站发来的请求""Origin 的各种错法""登录本身也要求 Origin 和自定义头""不回 CORS 头……"4 条失败。两处都已还原。

## 6. 子账号和登录（sub-accounts 大部分场景；admin-console「后台只监听本机」的"在使用端入口上访问后台路径"）

- [x] 6.1 先读「审查循环」的安全审查必查项。这一组涉及：子账号密码、记住登录的凭据、票据的签发、锁定、日志。把要测的项写在本任务下面。验证：清单至少包括"用户名不存在和密码不对的响应逐字节相同""锁定""过期和已作废的凭据换不到票据""数据库里没有凭据原文"。

  要测的项（按必查项「凭据有没有落地」，以及子账号鉴权）：
  - 用户名不存在和密码不对：状态码、响应头里除日期外的部分、响应体逐字节相同；用户名不存在时照样算一遍 scrypt；
  - 锁定：连续 5 次失败锁 15 分钟，锁定期间密码对也 423、不校验密码；不存在的用户名同样计数；成功清零；改密码时旧密码不对也计数；和管理员的锁定互不影响（同名的管理员和子账号各算各的）；
  - 停用的子账号密码对也不签发凭据（403 `disabled`）；停用后已有的凭据换票据回 401 `revoked`，没用的票据作废；
  - 记住登录的凭据：30 天不滑动，过期回 `expired`、作废回 `revoked`、格式不对或查不到回 `bad_credentials`；改密码、重置密码后旧凭据全部 `revoked`；退出只作废这一个；
  - 数据目录下任何文件（含 WAL）里都没有密码、`moor_rt_`、`moor_tk_` 原文；票据只在内存里；
  - 票据：`moor_tk_` 加 43 个字符，60 秒；作废子账号的全部登录时一并删掉；
  - `/client/api/*` 只接受 POST（405）、`application/json`（415）、16 KiB（413）、坏 JSON（400）；响应带 `Cache-Control: no-store`；Bearer 缺失、方案不对都回 401 `bad_credentials`；
  - 管理员建子账号、重置密码的密码不进日志和错误响应；登录、换票据、改密码、退出之后，日志里找不到密码、`moor_rt_`、`moor_tk_`（握手和连接部分在第 8 组）；
  - scrypt 排队满时 503 `busy`；
  - `account-api` 只信任传入的 CA：用别的 CA 签的证书连接失败，不关证书校验；
  - 后台路径在使用端入口上回 404。
- [x] 6.2 主代理写接口定义：子账号的读写、`/client/api` 四个接口的请求和响应类型、`TicketTable`、后台子账号的 API（决策 4、6、7）。验证：`pnpm typecheck` 通过。
- [x] 6.3 派子代理写场景测试，放在 `manager/test/scenarios/sub-accounts/`，用 `startTestManager`、假时钟和 client-core 的 `account-api`（本组先在 client-core 里实现它，见 6.5）：
  - `accounts.int.test.ts`：「子账号的用户名和密码」四个场景；
  - `login.int.test.ts`：「子账号登录」五个场景（"子账号已停用"用后台的停用接口）；
  - `lockout.int.test.ts`：「连续输错后锁定」四个场景；
  - `refresh.int.test.ts`：「记住登录的凭据」三个场景；
  - `ticket-api.int.test.ts`：「连接票据」的"还没有 VM"。"换到票据"要分配 VM，放第 7 组；"票据只能用一次""票据过期""管理端重启后旧票据作废"要握手，放第 8 组；
  - `logout.int.test.ts`：「退出登录」；
  - `password.int.test.ts`：「子账号改密码」的"旧密码不对""新密码太短"。"改密码成功"要断开连接，放第 8 组；
  - 「管理员停用、启用、重置密码和删除子账号」：前三个要断开连接，放第 8 组；"删除"要销毁 VM，放第 9 组；
  - 「登录凭据不进日志」要连接，放第 8 组；
  - admin-console「后台只监听本机」的"在使用端入口上访问后台路径"，放在 `manager/test/scenarios/admin-console/listen.int.test.ts`。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 6.4 实现子账号、记住登录、票据表和后台子账号的 API（决策 4、7），补单元测试：
  - 用户名不存在时也算一遍 scrypt（注入计数的哈希函数）；
  - scrypt 并发上限和排队上限，满了回 503 `busy`；
  - 票据表：过期、用过、作废子账号时一并删掉；
  - 用户名、密码的边界：3、32、33 个字符，8、128、129 个码点。

  验证：`pnpm test:related manager/src/accounts/ manager/test/scenarios/sub-accounts/` 通过。
- [x] 6.5 实现使用端入口上的 `/client/api/*`（决策 6）和 client-core 的 `account-api.ts`（决策 16），补单元测试：405、415、413、400 各一个；`account-api` 不关证书校验，用不受信任的证书连接时失败。验证：
  - `pnpm test:related manager/src/accounts/ packages/client-core/src/account-api.ts manager/test/scenarios/sub-accounts/ manager/test/scenarios/admin-console/listen.int.test.ts` 通过；
  - 本组的场景测试全部通过。
- [x] 6.6 提交前自查：对照本组的规格逐条看；按 6.1 的清单逐条过一遍；对"用户名不存在时也算 scrypt""锁定期间不校验密码"各做一次变异检查。验证：查出的问题已改掉，或写明留到哪一组；变异检查的结果写进本任务下面。

  自查结果：
  - 6.1 的清单逐条都有测试：场景测试在 `manager/test/scenarios/sub-accounts/`（8 个文件 42 个用例）和 `admin-console/listen.int.test.ts`；边界在 `manager/test/sub-accounts.test.ts`、`manager/test/client-api.int.test.ts`、`packages/client-core/test/account-api.int.test.ts`。
  - 查出并改掉：ScryptGate 在 `.finally` 里才让出位置，调用方拿到结果马上再排队会被误判为 busy（提交 55b126f）。
  - 留到后面的组：停用、重置密码、改密码时断开连接（`onLoginsRevoked` 已留好，第 8 组接到网关）；票据在握手时的一次性、过期、重启作废（第 8 组）；删除子账号（第 9 组）；登录审计（`onLoginAttempt` 已留好，审计那一组接上）；「登录凭据不进日志」的完整流程（第 8 组）。
  - 变异检查：让不存在的用户名跳过 scrypt，`sub-accounts.test.ts` 的"用户名不存在时拿假哈希照样算一遍"失败；去掉登录时的锁定检查，"锁定期间不校验密码"和 4 个场景测试（"第 5 次输错后锁定""锁定期满后可以登录"、改密码"计入连续失败次数"、"子账号 admin 被锁不影响管理员"）失败。两处都已还原。

## 7. VM：新建、接入凭据和分配（vm-lifecycle「新建 VM」「每台 VM 的接入凭据」的"凭据不落盘"「分配」「重启 VM」「VM 的状态」的"不能分配还没就绪的 VM"；sub-accounts「连接票据」的"换到票据"）

- [x] 7.1 先读「审查循环」的安全审查必查项。这一组涉及：VM 接入凭据的生成和落地、分配关系。把要测的项写在本任务下面。验证：清单至少包括"接入凭据原文不在数据目录和日志里""一个子账号只有一台未销毁的 VM""已分配的不能改给别人"。

  要测的项（按必查项「凭据有没有落地」「每条指令有没有校验分配关系」）：
  - 接入凭据 `moor_at_` 加 43 个字符，原文只交给 `provider.create`：数据目录下任何文件（含 WAL）、日志、后台 API 的响应里都找不到；库里只有 SHA-256；
  - `create` 失败时日志只记错误的类别，不记错误信息（信息里可能带凭据或路径）；
  - 一个子账号只有一台未销毁的 VM：已有的再分配 409 `already_has_vm`；两个分配请求同时到达（同一个子账号、两台 VM）只有一个成功；数据库的部分唯一索引兜底；
  - 已分配的不能改给别人（409 `already_assigned`），分配给自己的那台再分配一次也是 409；
  - 分配的六种拒绝按决策 8 的顺序，拒绝时什么都不改；
  - 停用的子账号、不存在的子账号不能分配；
  - 后台 VM 的 API 要登录（第 5 组的 401 已覆盖），响应里没有 `providerData` 和凭据哈希；
  - 换票据时 `vm` 只给分给这个子账号的那台的名字。
- [x] 7.2 主代理写接口定义：`manager/src/vm/provider.ts`（照 design.md 决策 8 的代码块）、`UnavailableProvider`、`lifecycle.ts` 的函数签名、后台 VM 的 API 类型。验证：`pnpm typecheck` 通过。
- [x] 7.3 派子代理写场景测试，放在 `manager/test/scenarios/vm-lifecycle/`，用 `startTestManager`、假接口和假时钟：
  - `create.int.test.ts`：「新建 VM」的"新建成功""参数不合规""名字重复"。"建 VM 失败"的断言里有开始授权，放第 11 组；
  - `agent-token.int.test.ts`：「每台 VM 的接入凭据」的"凭据不落盘"。"用销毁了的 VM 的凭据连接"放第 9 组；
  - `assign.int.test.ts`：「分配」的"分配成功""子账号已经有一台""不能改给别人""停用的子账号"，以及「VM 的状态」的"不能分配还没就绪的 VM"。"旧的销毁后再分一台"放第 9 组；"状态一路前进""已销毁的 VM 不能再操作"放第 11 组；
  - `restart.int.test.ts`：「重启 VM」；
  - sub-accounts「连接票据」的"换到票据"放在 `manager/test/scenarios/sub-accounts/ticket-api.int.test.ts`。
  - 需要 `ready` 的 VM 时，用 `startTestManager` 的 `markReady`。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 7.4 实现新建、分配、重启和每台 VM 的操作队列（决策 8），补单元测试：
  - 分配的六种拒绝各一个，检查的先后顺序和决策 8 一致；
  - 两个分配请求同时到达，只有一个成功（用 `hold` 住的 create 制造并发）；
  - `create` 失败时日志只有错误类别；
  - `UnavailableProvider` 时新建回 503 `no_provider`，没有建记录。

  验证：
  - `pnpm test:related manager/src/vm/ manager/test/scenarios/vm-lifecycle/ manager/test/scenarios/sub-accounts/ticket-api.int.test.ts` 通过；
  - 本组的场景测试全部通过。
- [x] 7.5 提交前自查：对照本组的规格逐条看；按 7.1 的清单逐条过一遍。验证：查出的问题已改掉，或写明留到哪一组。

  自查结果：
  - 7.1 的清单逐条都有测试：场景测试在 `manager/test/scenarios/vm-lifecycle/`（create、agent-token、assign、restart，31 个用例）和 `sub-accounts/ticket-api.int.test.ts` 的"换到票据"；分配的六种拒绝和顺序、并发分配、create 失败的日志、`no_provider` 在 `manager/test/vm-lifecycle.test.ts`。
  - 查出并改掉：单元测试"拒绝时什么都不改"一开始没等后台的 create 存完 `providerData` 就取快照，加了 `idle()` 再比。
  - 留到后面的组：`online`、`lastSeenAt`、中转端连上后转 `awaiting_auth` 和弹出 seed（第 8 组）；收回、删除、"旧的销毁后再分一台""用销毁了的 VM 的凭据连接"（第 9 组）；创建超时、"建 VM 失败"里开始授权的部分、"状态一路前进""已销毁的 VM 不能再操作"（第 11 组）。

## 8. 网关：票据、分配关系和按身份限速（gateway-routing 全部，"管理端自己的请求和订阅不投递给使用端"除外；sub-accounts 要握手和断开的场景；vm-lifecycle「中转端第一次连上」「在线状态」；wire-protocol"使用端连接的 cid"）

- [x] 8.1 先读「审查循环」的安全审查必查项。这一组涉及：握手鉴权、每条指令的分配关系校验、断开、限速、日志。把要测的项写在本任务下面。验证：清单至少包括"子账号 A 连不上 B 的 VM""票据过期、被用过、被吊销后连不上""停用、改密码后连接被断开""使用端不能调 `agent.` 方法""日志里没有 `moor_tk_`"。

  要测的项（按必查项「凭据有没有落地」「每条指令有没有校验分配关系」「TLS 证书校验有没有被关掉」）：
  - 子账号 A 连不上 B 的 VM：`alice` 的票据只绑到 `vm-a`；帧里塞 `vm-b` 的 ID、`bob` 的 cid、`agentId` 等字段，`vm-b` 的中转端一帧都收不到，`alice` 收不到 `vm-b` 的任何响应和事件；
  - 票据：过期（假时钟过 60 秒）、用过一次（成功握手后再用、被 429 拒绝后再用）、换票据后被停用、改密码或重置密码后、管理端重启后，握手都回 401；没有 VM 时回 409，这张票据也已作废；
  - 中转端握手：错误的凭据、拿票据或记住登录的凭据连 `/agent`、拿接入凭据连 `/client` 都 401；中转端入口上没有 `/client`，使用端入口上没有 `/agent`（404）；
  - 每条指令的分配关系：转发前 `ownsNow` 为假时不转发，以 4002 关闭；流帧同样检查；
  - 断开：停用 4001（两条连接都断）、改密码和重置密码 4003；断开前已转出去的请求，响应不再送达；
  - 使用端不能调 `agent.` 开头的方法：回 `UNKNOWN_METHOD`，中转端收不到；使用端连接的 cid 都不是 `mgr`；
  - 按身份限速和连接数：同一子账号的两条连接共用一份额度；第 9 条连接 429；
  - 日志：握手成功、失败的日志里没有 `moor_tk_`、`moor_at_`、`moor_rt_` 原文，失败只记路径、状态码和类别；
  - TLS：两个入口只用数据目录里的 CA 签的证书，测试连接只信任这个 CA，不关校验。
- [x] 8.2 主代理写接口定义：`Directory`、`ConfigDirectory`、`DbDirectory`，`startGateway` 的 `entries` 选项和 `disconnectIdentity`、`disconnectAgentClients`、`disconnectAgent`，路由的 `observer` 接口（决策 5）。验证：`pnpm typecheck` 通过；`manager/test/` 下已有的测试不改一行照样能编译。
- [x] 8.3 列出会受影响的旧测试：grep 断言"同一 token 的多条连接各自限速"的测试，以及直接构造 `Router`、`attachClient` 的测试，范围是 `manager/test/`、`packages/test-kit/`、`*.linux.test.ts`。把清单写进本任务下面。验证：清单里每一项都写了文件和断言的位置；没有的话写"无"。

  清单：
  - 断言"同一 token 的多条连接各自限速"的测试：无。grep `各自|两条连接|separately|per connection` 只在 `manager/test/flow-control.int.test.ts:85` 有一处注释（讲的是流控，不是限速），没有断言；`scenarios/gateway-routing/flow-control.int.test.ts:87` 的"两个使用端"是两个客户端名，用的是不限速的 `BIG_LIMITS`。`rate-limit.int.test.ts` 里"另一个使用端照常得到响应"用的是另一个客户端名（另一个身份），按身份合计后照样成立。
  - 直接构造 `Router`、调 `attachClient` 的：`manager/test/router.test.ts:45`（`new Router(createLogger(...))`）、`:58`、`:72`、`:85`、`:98`、`:108`、`:120`、`:132`、`:150`（`router.attachClient('c', 'a', peer)`）。构造函数和 `attachClient` 新加的参数都是可选的，这些行不用改。
  - `packages/test-kit/`、`*.linux.test.ts`：无。
- [x] 8.4 派子代理写场景测试，用 `startTestManager`、`startTestAgent`、client-core 和假时钟：
  - `manager/test/scenarios/gateway-routing/p2-auth.int.test.ts`：「中转端连接鉴权」的"token 错误""同一台中转端重复连接"在数据库模式下各跑一遍，"已销毁的 VM 的凭据"放第 9 组；「客户端连接鉴权和绑定」的新场景"用票据连接""没有 VM 时握手""停用前换到的票据"；
  - `p2-ownership.int.test.ts`：「客户端只能访问绑定的中转端」的"子账号 A 连不上 B 的 VM""转发前发现分配关系不在了"（用测试管理端的句柄先改掉内存里的分配关系、不触发断开，再发请求）；
  - `p2-limits.int.test.ts`：「每条连接的接收速率有上限」的"同一子账号开两条连接""超限时的日志"；「每个使用端的并发连接数有上限」的"被 429 拒绝的票据"；
  - `p2-logs.int.test.ts`：「日志不记录凭据」的"用票据连接的日志"；
  - `p2-disconnect.int.test.ts`：「分配关系变化时断开」三个场景，"收回时"放第 9 组；
  - `p2-mgr-methods.int.test.ts`：「使用端不能调管理端专用的方法」两个场景，以及 wire-protocol 的"使用端连接的 cid"；
  - 原有场景在配置文件模式下的测试不动。
  - `manager/test/scenarios/sub-accounts/`：「连接票据」的"票据只能用一次""票据过期""管理端重启后旧票据作废"；「子账号改密码」的"改密码成功"；「管理员停用、启用、重置密码和删除子账号」的"停用""重新启用""重置密码"；「登录凭据不进日志」。
  - `manager/test/scenarios/vm-lifecycle/connect.int.test.ts`：「中转端第一次连上」两个场景、「在线状态」。

  验证：测试能运行，并且因为还没有实现而失败；已有的 `manager/test/scenarios/gateway-routing/` 测试照常通过。

  结果：8 个文件 42 个用例，实现前 41 个失败（升级还是 404、握手回不到 401/409/429），1 个（HTTPS 入口上没有后台路径）本来就成立；已有的 11 个网关场景文件 79 个用例照常通过。实现后"超限时的日志"参数取得不够超限，发回子代理改了（review.md 第 55 条）。
- [x] 8.5 实现 `Directory` 的两种实现，网关改接它，两个 HTTPS 入口（决策 5）。按 8.3 的清单处理旧测试。补单元测试：握手检查的顺序（401、409、429）；票据在 429 时也已作废。验证：`pnpm test:related manager/src/gateway.ts manager/src/router.ts manager/src/directory.ts manager/src/accounts/directory.ts manager/test/` 通过（含已有的全部网关测试）。
- [x] 8.6 实现转发前的 `ownsNow` 检查、关闭码、`agent.` 方法的拒绝、按身份共用的令牌桶和连接数，以及 `app.ts` 在停用、重置密码、改密码时调用断开（决策 5、6）。补单元测试：令牌桶的引用计数，最后一条连接断开时删掉；限速设置改了以后已有的积累量截到新上限。`pnpm test:vm` 当组就跑（`slow-link.linux.test.ts` 受限速影响）。验证：
  - `pnpm test:related manager/src/ manager/test/scenarios/gateway-routing/ manager/test/scenarios/sub-accounts/ manager/test/scenarios/vm-lifecycle/` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。

  结果：`pnpm test:related`（manager/src/、protocol 的 codec、test-kit 改的几个文件和本组的测试）223 个文件 2601 个用例全部通过。`pnpm test:vm` 跑 4 次，2 次 `slow-link.linux.test.ts` 各失败一个用例，另 2 次全过；VM 上直接跑整套 linux 测试 8 次全过，main 同期 3 次全过。查不出原因，记在 review.md「范围外发现的问题」，全量测试以 CI 为准。
- [x] 8.7 实现中转端第一次连上的状态转换和 `ejectSeed`、在线状态和 `last_seen_at`（决策 8）。验证：`pnpm test:related manager/src/vm/ manager/test/scenarios/vm-lifecycle/connect.int.test.ts` 通过。
- [x] 8.8 提交前自查：对照本组的规格逐条看；按 8.1 的清单逐条过一遍；对 `ownsNow` 检查、`agent.` 拒绝、票据一次性各做一次变异检查；`git diff` 里已有网关测试的删除行只有 8.3 清单里的。验证：查出的问题已改掉，或写明留到哪一组；变异检查的结果写进本任务下面。

  变异检查（每次只改一处，`git diff` 确认生效后跑，跑完改回）：
  - 去掉路由转发前的 `ownsNow` 检查：`p2-ownership` 的"转发前发现分配关系不在了"和 `gateway-directory.int` 的"转发前 ownsNow 为假"都失败（2 个）。
  - 去掉 codec 里 `agent.` 前缀的检查：`p2-mgr-methods` 照样全部通过，因为 `METHODS` 里本来就没有 `agent.*`，`isMethod` 也会拦住。再让 `isMethod` 放过 `agent.*`（模拟以后有人把它加进 `METHODS`）：去掉前缀检查时 3 个用例失败，加回前缀检查后全部通过。前缀检查单独就能拦住。
  - 票据用过不删（`take` 改成只读不删）：`sub-accounts/handshake` 的"票据只能用一次""登录凭据不进日志"、`p2-limits` 的"被 429 拒绝的票据"、`sub-accounts.test` 的 3 个单元测试失败（6 个）。
  - 对照规格：gateway-routing 本组的场景、sub-accounts 要握手和断开的场景、vm-lifecycle「中转端第一次连上」「在线状态」、wire-protocol"使用端连接的 cid"都有测试；"已销毁的 VM 的凭据""收回时""管理端自己的请求和订阅不投递给使用端"、sub-accounts 的"删除"在第 9 组。8.1 的清单逐条有测试对上。
  - 已有测试的删除行：只有 `vm-lifecycle.test.ts` 的 `setup` 多返回一个 `clock`、`scenarios/helpers.ts` 的 import 行加了类型，没有删断言；8.3 清单里的 `router.test.ts` 不用改。

## 9. 管理端到中转端的通道，收回和删除（wire-protocol「管理端专用的方法和保留的 cid」的中转端部分；gateway-routing「管理端自己的请求和订阅不投递给使用端」；vm-lifecycle「收回和删除」和剩下的场景；sub-accounts"删除"）

- [x] 9.1 先读「审查循环」的安全审查必查项。这一组涉及：`mgr` 通道的隔离、中转端对 cid 的检查、收回时凭据作废和断开的顺序。把要测的项写在本任务下面。验证：清单至少包括"cid 不是 `mgr` 的 `agent.*` 不执行""`mgr` 的帧不投递给使用端""VM 收回后连不上""收回后用接入凭据握手回 401"。

  本组的安全检查清单：
  1. cid 不是 `mgr` 的 `agent.*` 不执行：中转端回 `UNKNOWN_METHOD`，回放的 claude 命令行没有被启动（场景"cid 不对的管理端方法"，加单元测试：cid 缺失回 `BAD_REQUEST`、`agent.*` 不在 `MANAGER_METHODS` 里的回 `UNKNOWN_METHOD`）。
  2. 使用端发不出 `agent.*`：第 8 组已测（使用端发 `agent.*` 回 `UNKNOWN_METHOD`、不转发）；本组不改。
  3. `mgr` 的帧不投递给使用端：cid 为 `mgr` 的会话事件、`subscription_lost`、流帧，以及 `requestAgent` 的响应，都不到任何使用端连接（场景"审计订阅的事件"，加单元测试覆盖 `subscription_lost` 和流帧）。
  4. 管理端分给使用端的 cid 不会是 `mgr`：路由的 cid 是 `c<n>`（第 8 组已测 100 条连接）。
  5. 收回的顺序：先标 `destroying`、从内存分配关系里去掉，再以 4002 断开使用端，再 `agent.logout`，再清空凭据哈希、断开中转端，最后 `provider.destroy`。单元测试断言顺序；变异检查"先作废凭据再销毁"。
  6. VM 收回后连不上：使用端换票据 `vm` 为 `null`、握手回 409；分配关系检查（`ownsNow`）为假。
  7. 收回后用接入凭据握手回 401（内存缓存和数据库两处都不认）。
  8. `destroy` 失败时凭据已作废、VM 保持 `destroying`，不能再分配（第 8 组已有 `destroying` 的分配检查）。
  9. `confirmName` 不对时什么都不做：连接不断、销毁接口没被调用。
  10. 凭据不进日志：`claude auth logout` 的输出不写日志，`agent.logout` 的错误信息是固定文字；收回的日志只有 vmId、结果类别。
  11. 删除子账号：先作废登录、以 4001 断开，再销毁 VM，最后删行；VM 销毁失败时子账号保持停用（登录回 `disabled`）。
  12. `claude` 命令行以参数数组启动、不经 shell。
- [x] 9.2 主代理写接口定义：路由的 `requestAgent`、中转端的 `mgr-methods.ts` 分发、`claude-cli.ts`、`agent.logout` 的处理函数、`AgentOptions.spawnClaudeCli`（决策 9、15）。验证：`pnpm typecheck` 通过。
  - 结果：typecheck 通过。另加了 `AgentMgrRequest`（frames.ts）、`AgentConnectionOptions.mgrHandlers`、`Gateway.requestAgent`、`VmLifecycle.destroy` / `attachAgents` / `liveVmOf` / `destroyForDeletion`、`SubAccountService.remove`，test-kit 的 `TestManager.requestAgent`、`startTestAgent` 的 `cli`（review.md 第 56–62 条）。
- [x] 9.3 派子代理写场景测试：
  - `agent/test/scenarios/agent-connection/mgr-methods.int.test.ts`：wire-protocol「管理端专用的方法和保留的 cid」的"cid 不对的管理端方法""管理端发来的方法"，用回放的 `auth-status`；
  - `manager/test/scenarios/gateway-routing/p2-mgr-isolation.int.test.ts`：「管理端自己的请求和订阅不投递给使用端」，管理端用 `requestAgent` 以 `mgr` 订阅；
  - `manager/test/scenarios/vm-lifecycle/destroy.int.test.ts`：「收回和删除」六个场景（中转端的 `claude auth logout` 用录制 `auth-logout`；"退出登录超时"用 `auth-logout-hang`，假时钟走 30 秒）；「每台 VM 的接入凭据」的"用销毁了的 VM 的凭据连接"；「分配」的"旧的销毁后再分一台"；gateway-routing「中转端连接鉴权」的"已销毁的 VM 的凭据"和「分配关系变化时断开」的"收回时"；
  - `manager/test/scenarios/sub-accounts/delete.int.test.ts`：「管理员停用、启用、重置密码和删除子账号」的"删除"。
  - 已登录时退出登录的真实行为在第 19 组端到端测。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：四个文件 30 个用例（mgr-methods 4、p2-mgr-isolation 5、destroy 16、delete 5），子代理只读规格和接口写。"审计不随 VM 删除"留到第 13 组（review.md 第 65 条）。`agent.health` 在第 12 组才有，"管理端发来的方法"用 `agent.logout`（录制 `auth-logout`）作代表。
  - 偏离：本组先写了实现再派子代理，"因为还没有实现而失败"没能按原样验证（review.md 第 69 条）。用变异检查代替：去掉中转端的 cid 检查，mgr-methods 的 4 个场景失败；把"作废凭据"挪到 destroy 之后，destroy / delete 的 3 个场景失败（见 9.6）。
  - 子代理报告的唯一失败："退出登录超时"的 `auth-logout-hang` 回放不停住：中转端跑不需要输入的命令时马上关 stdin，命令行回放对 killed 的录制在 stdin 关上时就退出。判断是 test-kit 的问题（真的进程 stdin 关上不一定退出，决策 18 要的是"停住"），改了 test-kit 的命令行回放（review.md 第 69 条），没有改测试。改后四个文件连跑 3 次都通过。
- [x] 9.4 实现路由的 `mgr` 通道和中转端的分发（决策 9），补单元测试：`m<n>` 和转发请求的 ID 不冲突；中转端断开时未完成的请求以 `agent_offline` 失败；cid 为 `mgr` 的流帧被丢弃。验证：`pnpm test:related manager/src/router.ts agent/src/mgr-methods.ts agent/test/scenarios/agent-connection/mgr-methods.int.test.ts manager/test/scenarios/gateway-routing/p2-mgr-isolation.int.test.ts` 通过。
  - 单元测试：`manager/test/router-mgr.test.ts`（12 个：结果校验、和转发请求交错 10 个 ID 互不相同且各回各处、`rpc`、`bad_result`、不在线、断开和被替换、假时钟超时及超时后的响应不到使用端、别的中转端回同一 ID 不算；`mgr` 的事件、`subscription_lost` 交给 observer、流帧丢弃（带对照）、observer 抛错照常路由）；`packages/protocol/test/p2-methods.test.ts` 加 6 个中转端解码的用例。
  - 验证：和 9.5 合在一起跑的 test:related，见 9.5。
- [x] 9.5 实现 `claude-cli.ts`、`agent.logout`（决策 15），以及收回、删除和删除子账号的流程（决策 7、8）。补单元测试：
  - `claude-cli` 以参数数组启动，不经 shell；超时时结束进程并报 `timedOut`；
  - 收回每一步失败时的处理：中转端不在线、`agent.logout` 回错误、超时、`destroy` 失败后重试跳过前几步。

  验证：
  - `pnpm test:related agent/src/ manager/src/ manager/test/scenarios/vm-lifecycle/ manager/test/scenarios/sub-accounts/ agent/test/scenarios/agent-connection/` 通过；
  - 本组的场景测试全部通过。
  - 单元测试：`agent/test/claude-cli.test.ts`（8 个：shell 元字符原样到 argv、stdin 和环境变量、超时结束进程报 `timedOut`、命令不存在、输出上限；`agent.logout` 成功、失败不带输出、交给 track）；`manager/test/vm-lifecycle.test.ts` 加 9 个收回的用例（步骤顺序、不在线、logout 回错误和超时、destroy 失败后重试只调 destroy、确认名不对、已销毁、没接网关、`liveVmOf` / `destroyForDeletion`、排在 create 后面）；`manager/test/sub-accounts.test.ts` 加 5 个（删除的顺序、确认名不对、销毁失败保持停用再重试、not_found、销毁中票据 `vm` 为 null）；`packages/test-kit/test/cli-replay.test.ts` 加 2 个（review.md 第 69 条）。
  - 结果：test:related（agent/src、manager/src、codec、frames、test-kit 三个文件和本组的测试，232 个文件）在宿主机负载高时跑（别的项目 6 个 cargo 进程，CPU 54% 到 96%）：第一次超过后台 30 分钟上限被停；第二次（`--maxWorkers=6`）205 个文件通过、27 个失败，全是起子进程的测试超时（exec 超时、沙箱、命令行客户端、界面层），本组的文件都通过。27 个按 lessons 小并发重跑：非界面层 21 个里 19 个通过，界面层 6 个（`--maxWorkers=1`）全部通过；剩下两个：`caps-cli.int` 的超时 main 上一样（见 review.md 范围外），`exec-cli.int` 分支和 main 各单独跑 3 次都通过。本组的 4 个场景文件连跑 3 次都通过。改了中转端的解码，按 lessons 当组跑了 `pnpm test:vm`：27 个文件 94 个测试全部通过。
- [x] 9.6 提交前自查：对照本组的规格逐条看；按 9.1 的清单逐条过一遍；对中转端的 cid 检查、收回时"先作废凭据再销毁"各做一次变异检查。验证：查出的问题已改掉，或写明留到哪一组；变异检查的结果写进本任务下面。
  - 规格：wire-protocol「管理端专用的方法和保留的 cid」三个场景、gateway-routing「管理端自己的请求和订阅不投递给使用端」和本组负责的两个场景、vm-lifecycle「收回和删除」五个场景（"审计不随 VM 删除"留到第 13 组）和另两个、sub-accounts"删除"，都有场景测试。决策 8 第 7 步"未处理告警标为已处理"留到第 12 组（12.6 已加），"每一步记进管理审计"留到第 13 组（13.3 已加）。
  - 9.1 清单：1、3、5、6、7、9、10、11、12 有本组的测试；2、4 第 8 组已测；8 由"销毁失败后重试"场景覆盖（重试前分给 bob 回 409 `destroying`）。查出一处：销毁失败停在 `destroying` 时票据还显示这台 VM，改为 `null`（review.md 第 70 条，加了单元测试，变异检查：去掉判断后该用例失败、恢复后通过）。
  - 变异检查（都用 Edit 改、`git diff` 确认后跑，跑完恢复并确认）：
    - 去掉中转端 `cid !== 'mgr'` 的检查：`mgr-methods.int` 的 3 个"cid 不对"场景和 `p2-methods` 的 1 个单元测试失败；恢复后通过。
    - 把"清空凭据哈希、断开中转端"挪到 `provider.destroy` 之后：7 个用例失败（vm-lifecycle 单元 4 个、destroy 场景 2 个、delete 场景 1 个）；恢复后通过。
    - test-kit 的命令行回放恢复成"stdin 关上就退出"：新单元测试和"退出登录超时"场景各 1 个失败；恢复后通过。

## 10. 回收时长由管理端下发（session-idle-reclaim「只在等回答时的等待上限」「回收时长可以配置」的新场景；admin-console「设置项」里回收时长立即生效的部分）

- [x] 10.1 主代理写接口定义：中转端 `agent.setReclaim` 的处理函数、会话管理里替换回收时长的方法，管理端在连上和改设置时下发的函数（决策 9、15）。验证：`pnpm typecheck` 通过。
  - 结果：`SessionManager.setReclaim`、`MgrMethodsDeps.setReclaim`、`manager/src/agent-ops/reclaim.ts` 的 `ReclaimPusher`（`pushTo`、`pushAll`、`attach`）、`VmLifecycle.onlineIds`；typecheck 通过。
- [x] 10.2 派子代理写场景测试，放在 `agent/test/scenarios/session-idle-reclaim/`：
  - `mgr-subscriber.int.test.ts`：「只在等回答时的等待上限」的"只有审计订阅时照样计时"；
  - `set-reclaim.int.test.ts`：「回收时长可以配置」的"下发更短的空闲时长""下发的值不合法"；
  - "连上时下发 idleMs 300000"放在 `manager/test/scenarios/session-idle-reclaim/push.int.test.ts`，用 `startTestManager` 和 `startTestAgent`。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：三个文件 14 个用例（mgr-subscriber 2、set-reclaim 6、push 6），子代理只读规格和接口写，连跑 3 次都通过。和第 9 组一样先写了实现，"因为还没有实现而失败"用 10.4 的变异检查代替。子代理在场景目录的 helpers.ts 里写了一个能以任意 cid 发原始帧的假管理端（test-kit 的测试网关发不出 cid 为 `mgr` 的帧）；第 13 组审计订阅的测试可能也要用，到时再看要不要挪进 test-kit。
- [x] 10.3 实现 `subscriberCount` 不算 `mgr`、`agent.setReclaim`，管理端在中转端连上时和改设置时下发（决策 15、7）。验证：
  - `pnpm test:related agent/src/events.ts agent/src/sessions.ts agent/src/mgr-methods.ts manager/src/agent-ops/ agent/test/scenarios/session-idle-reclaim/ manager/test/scenarios/session-idle-reclaim/` 通过；
  - 本组的场景测试全部通过。
  - 结果：第一次 test:related 里第 7–9 组用原始连接模拟中转端的场景测试大量失败，原因是连上即下发的 `agent.setReclaim` 多出一条请求。改 test-kit 让测试管理端的原始中转端连接默认替测试回掉它（review.md 第 74 条），测下发的用例改成自己读。之后 test:related（199 个文件）194 个通过，失败的 5 个都是起子进程的，在负载下超时；单独以 1 并发重跑，4 个通过，caps-cli 在 main（aabb678）上同样失败 3 个（范围外，已记）。`pnpm test:vm` 见提交说明。
- [x] 10.4 提交前自查：对照本组的规格逐条看；"只有审计订阅时照样计时"做一次变异检查（把 `mgr` 算回订阅者，确认测试失败）。验证：查出的问题已改掉，或写明留到哪一组。
  - 结果：把 `subscriberCount` 改回算上 `mgr`，events 的 2 个单元测试和 mgr-subscriber 场景测试失败，已还原。test-kit 的自动回复去掉后 answer-set-reclaim 的第 1 个用例失败，已还原。对照规格：session-idle-reclaim 的下发、改设置立即生效、审计订阅不算订阅者都有场景测试；未处理告警等属于第 12 组。

## 11. Claude 授权（claude-sign-in 全部，"重复账号的警告"除外；wire-protocol"原因不在列表里"；vm-lifecycle 用到开始授权的场景）

- [x] 11.1 先读「审查循环」的安全审查必查项。这一组涉及：授权的 code 和链接不落地、链接的校验（中转端一份、管理端一份）、写进 claude stdin 的内容、BROWSER 脚本的权限、结束进程只按 PID 和进程组。把要测的项写在本任务下面。验证：清单至少包括"code 不在日志、审计、数据库和错误信息里""不合格的链接不显示""code 里的换行不会多写出一行""BROWSER 脚本的目录是 0700、用完删掉"。
  - 要测的项：
    1. code 不在日志、审计、数据库和错误信息里：中转端和管理端的日志、后台响应的 `message`、RPC 错误的 `message` 都是固定文字；成功、被拒、不完整、超时各跑一次后，日志行、数据目录的文件里都找不到 code。审计在第 13 组接入，那时同一个用例再查审计文件。
    2. 授权链接不落地：链接只出现在 `agent.signIn.start` 的结果和后台 `start` 的响应里；中转端不记 claude 的 stdout、stderr，管理端日志、数据库里找不到链接的查询部分；BROWSER 写的文件授权结束后删掉。
    3. 不合格的链接不显示：中转端按协议、主机、路径、本机回调筛；管理端 `link-check.ts` 独立再查一遍，多查用户名密码、非默认端口、主机名大小写和 `claude.ai.example.invalid` 这类后缀，不合格回 502 `bad_link` 并发 `agent.signIn.cancel`，响应里没有这条链接。
    4. code 里的换行不会多写出一行：管理端和中转端都拒绝含空白、控制字符、超过 4096 个字符的 code（`bad_code` / `BAD_REQUEST`），回放收到的输入行数不变；不含 `#` 的在管理端就回 `incomplete_code`，中转端收不到请求。
    5. BROWSER 脚本：放在 `mkdtemp` 建的 0700 目录里，脚本本身 0700，授权结束（成功、失败、超时、取消、中转端关闭）后整个目录删掉；脚本只把 `$1` 追加进同目录的文件，不经 shell 拼接参数（Linux 测试，`sign-in.linux.test.ts`）。
    6. 结束进程只按 PID 和进程组：claude 以独立进程组启动，结束时向 `-pid` 发信号，失败才只结束这个子进程；不按名字找进程（Linux 测试断言整组都结束）。
    7. 拼命令：`claude auth login --claudeai` 以参数数组启动，不经 shell；code 只写进 stdin，不进命令行参数。
    8. 分配关系：授权只在后台（管理员会话）能调；使用端发 `agent.signIn.*` 回 `UNKNOWN_METHOD`（第 9 组已测）。
- [x] 11.2 主代理写接口定义：中转端的 `SignInManager` 和三个 `agent.signIn.*` 处理函数，管理端的 `agent-ops/sign-in.ts`、`link-check.ts` 和三个后台接口（决策 12）。验证：`pnpm typecheck` 通过。
  - 结果：中转端 `agent/src/sign-in/sign-in-manager.ts`（`SignInManager`、`SignInTimeouts`），`AgentOptions.signIn`、test-kit `startTestAgent` 的 `signIn`；`SpawnClaudeCli` 加 `detached`、`CliProcess` 加 `pid`。管理端 `agent-ops/sign-in.ts`（`SignInOps`、`resultError`）、`agent-ops/link-check.ts`（`checkSignInLink`）、`VmLifecycle.signedIn`，`POST vms/:id/sign-in/{start,submit,cancel}`。typecheck 通过。
- [x] 11.3 派子代理写场景测试：
  - `agent/test/scenarios/claude-sign-in/sign-in.int.test.ts`：中转端这一侧，用回放的 `auth-login-incomplete`、`auth-login-rejected`、`auth-login-link-localhost`，授权期限和找链接的期限用配置的短时长；
  - `manager/test/scenarios/claude-sign-in/`：「开始授权」「识别授权链接」「提交 code」「授权的超时和取消」「code 和链接不落地」「重新授权时的提醒」的接口部分（`warning` 为 `assigned_vm`）；网页上显示提示的那一半放第 16 组；"重复账号的警告"放第 12 组；
  - wire-protocol"原因不在列表里"放在 `manager/test/scenarios/claude-sign-in/unknown-reason.int.test.ts`：断言 409 `sign_in_failed` 和 `message` 为"授权失败"；
  - `manager/test/scenarios/vm-lifecycle/sign-in-states.int.test.ts`：「VM 的状态」的"状态一路前进""已销毁的 VM 不能再操作"；「新建 VM」的"建 VM 失败"；「创建超时」。
  - Linux 专有的放在 `agent/test/sign-in.linux.test.ts`：结束授权时整个进程组都结束；BROWSER 脚本的目录权限和清理。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：子代理只读规格和接口写了 5 个测试文件、48 个用例：`agent/test/scenarios/claude-sign-in/sign-in.int.test.ts` 14、`manager/test/scenarios/claude-sign-in/` 的 start 10、submit 13、unknown-reason 1，`manager/test/scenarios/vm-lifecycle/sign-in-states.int.test.ts` 4，`agent/test/sign-in.linux.test.ts` 6；另有 `derived-recordings.ts`（在真实录制上改出的成功、先打出别的链接、两次不完整、hold 住的录制，各写明依据）和管理端的 `helpers.ts`。和前两组一样先写了实现，"因为还没有实现而失败"由 11.7 的变异检查代替；只有"创建超时"一个用例在实现之前跑过并失败（创建超时原本排在本组，还没做），补上实现后通过。
- [x] 11.4 从 orca 摘 `claude-pasted-code-login.ts`、`claude-command-process.ts`（只要 Linux 分支）、`claude-sign-in-browser.ts` 到 `agent/src/sign-in/`，文件头写来源和改动，`THIRD_PARTY_NOTICES` 补上文件清单。先原样摘进来作为一个提交，再在后续提交里改（CLAUDE.md「参考代码」）。验证：
  - 摘入的提交只加这三个文件和 `THIRD_PARTY_NOTICES` 的修改；
  - 每个文件头有 `摘自 orca … @ cb8c17e9（MIT）`；
  - `npx tsc --noEmit -p .` 通过（摘入的提交里，文件不被 import 也要能编译；编译不过的先在同一个提交里排除出 tsconfig，下一个提交改好再加回）。
  - 结果：摘入的提交只有三个文件、`THIRD_PARTY_NOTICES` 和 tsconfig 的排除（三个文件依赖 orca 内部模块，编译不过）；文件头都有来源。下一个提交改写三个文件、去掉排除；`claude-command-process.ts` 还用了 orca `claude-login-process-termination.ts` 的 POSIX 分支，文件头和 `THIRD_PARTY_NOTICES` 都补上。
- [x] 11.5 实现中转端的授权（决策 12），补单元测试：
  - 链接识别：主机、路径、协议、本机回调的每一种不合格的情况各一个；
  - stdout 一行里有 ANSI 控制序列时照样识别；
  - code 含换行、控制字符、超过 4096 个字符时回 `BAD_REQUEST`，没有写进 stdin；
  - 上一次提交还在等时再提交回 `BAD_REQUEST`。

  验证：
  - `pnpm test:related agent/src/sign-in/ agent/test/scenarios/claude-sign-in/` 通过；
  - `pnpm test:vm` 通过。
  - 结果：单元测试 `agent/test/sign-in-parse.test.ts`（11 个：每种不合格的链接、ANSI、code 格式）、`agent/test/sign-in-manager.test.ts`（13 个：BROWSER 来的链接、拆块的行、拿到链接前退出、不合格和并发的提交不写 stdin、不完整后再提交、提交超时、取消、被新的 start 顶掉、close、日志里没有链接和 code）。`pnpm test:vm` 28 个文件 100 个用例通过。test:related 见 11.6。
- [x] 11.6 实现管理端的授权接口和 `link-check.ts`（决策 12）。`link-check.ts` 独立写，不 import 中转端的识别代码。补单元测试：带用户名密码、非默认端口、主机名大小写、`claude.ai.example.invalid` 这类后缀的链接都不合格。验证：
  - `pnpm test:related manager/src/agent-ops/sign-in.ts manager/src/agent-ops/link-check.ts manager/test/scenarios/claude-sign-in/ manager/test/scenarios/vm-lifecycle/sign-in-states.int.test.ts` 通过；
  - 本组的场景测试全部通过。
  - 结果：单元测试 `manager/test/link-check.test.ts`（10 个）、`manager/test/sign-in-ops.test.ts`（8 个：映射表、VM 检查不发请求、bad_link 发 cancel、不合格的 code 不发、成功先改状态再调 onSignedIn）、`vm-lifecycle.test.ts` 加创建超时 5 个和 signedIn 1 个。创建超时（决策 8）在本组补上：新建时定 15 分钟的计时器，启动时按 created_at 补算，中转端连上时取消。test:related 结果见提交说明。
- [x] 11.7 提交前自查：对照本组的规格逐条看；按 11.1 的清单逐条过一遍；对管理端的 `link-check`、"不含 `#` 不发给中转端"各做一次变异检查。验证：查出的问题已改掉，或写明留到哪一组；变异检查的结果写进本任务下面。
  - 变异检查（每次只改一处，`grep` 确认改动生效，跑完还原并确认还原）：
    - 去掉 `start` 里的 `checkSignInLink`：start.int 的 2 个、sign-in-ops 的 1 个失败；
    - 去掉"不含 `#` 回 incomplete_code"：submit.int 的 1 个、sign-in-ops 的 1 个失败；
    - 去掉新建时的创建超时计时器：sign-in-states.int 的 1 个、vm-lifecycle 的 1 个失败；
    - 结束授权进程不发给进程组、只结束子进程（在开发 VM 上跑 `pnpm test:vm`）：sign-in.linux 的 3 个失败。
  - 对照 11.1 清单：1、2 由 sign-in.int、submit.int 的"不落地"用例和两边的单元测试守着，审计文件那一半留到第 13 组（review.md 第 80 条）；3 由 start.int 和 link-check、sign-in-parse 守着；4 两边都测了不写 stdin、不发请求；5、6 由 sign-in.linux 守着；7 `spawnLoginProcess` 以参数数组启动、code 只写 stdin；8 第 9 组已测。
  - 对照规格：claude-sign-in 除"重复账号的警告"（第 12 组）外每个场景都有用例；"后台显示这次授权已超时"本组只断言 `expiresAt`，网页在第 16 组（review.md 第 79 条）。

## 12. 健康、额度和连接器（vm-health 全部；claude-sign-in「重复账号的警告」）

- [x] 12.1 先读「审查循环」的安全审查必查项。这一组涉及：读 `.credentials.json` 里的 access token、健康信息只给管理员看。把要测的项写在本任务下面。验证：清单至少包括"access token 不在日志和错误信息里""健康信息不经任何路径到使用端"。
  - 要测的项：
    1. access token 不在日志和错误信息里：token 只在内存里组 `Authorization` 头；额度失败只给四种原因之一，不带响应正文、异常信息；注入假 token `moor-test-oauth-token` 跑成功、401、网络错误、格式不对、凭据文件损坏几种情况，中转端日志和 `agent.health` 的结果里都找不到它。
    2. 凭据文件只读不写：只读 `<配置目录>/.credentials.json` 的 `claudeAiOauth.accessToken`，不刷新 token、不改文件；文件路径不出现在结果里。
    3. 额度请求只发往 `https://api.anthropic.com/api/oauth/usage`，用 node 自带的证书校验（不关 TLS 校验），15 秒超时；测试一律注入请求函数，不连外网。
    4. 健康信息不经任何路径到使用端：`agent.health` 只能以 cid `mgr` 调（第 9 组已测使用端调回 `UNKNOWN_METHOD`）；管理端取健康信息期间，同一台 VM 的使用端连接收到的帧里找不到 email、orgName、额度百分比；换票据的响应只有 `ticket`、`expiresInMs`、`vm.name`。
    5. 健康信息只给管理员看：存进 `vms.health`，只经后台 `GET vms`、`GET vms/:id` 返回（要管理员会话）；子账号的 HTTPS API 不返回它。
    6. 拼命令：`claude --version`、`claude auth status --json`、`claude mcp list` 以参数数组启动，不经 shell；`mcp list` 超时后按 PID 结束。
    7. 子进程环境：`ENABLE_CLAUDEAI_MCP_SERVERS=false` 显式传给 SDK、exec、claude 命令行，检测连接器时只去掉这一个变量；不改中转端自己的 `process.env`。
- [x] 12.2 主代理写接口定义：`agent.health` 的结果类型（照决策 13 的代码块），中转端的 `health.ts`、`quota.ts`、`connectors.ts`，管理端的 `agent-ops/health.ts`。验证：`pnpm typecheck` 通过。
- [x] 12.3 派子代理写场景测试：
  - `agent/test/scenarios/vm-health/`：「健康信息」的"取健康信息""claude 命令失败"；「额度」两个场景（额度请求函数注入录制的回应和 401）；「关掉 claude.ai 连接器」（断言回放记下的 `env` 和 exec 的输出）；「检测 claude.ai 连接器」三个场景（`mcp-list-connectors`、`mcp-list-vm`、hold 住不结束的回放）；
  - `manager/test/scenarios/vm-health/`：「健康信息」的"每 60 秒取一次"（假时钟）；「登录失效时提示」两个场景（`auth-status-logged-out`）；「健康信息只给管理员看」；
  - `manager/test/scenarios/claude-sign-in/duplicate.int.test.ts`：「重复账号的警告」。
  - Linux 专有的放在 `agent/test/health.linux.test.ts`：`/proc/meminfo` 和 `statfs` 的数字是正整数、不大于总量。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：本组同样先写了实现，"因为还没有实现而失败"用 12.7 的变异检查代替。子代理写了 7 个文件 38 个用例（中转端 24、管理端 14）加 1 个 Linux 用例，全部通过，没发现实现和规格不符。"上一次还没回来时跳过"在场景层测不了（请求期限 30 秒短于轮询间隔，同一个时钟），由单元测试 `manager/test/health-poller.test.ts` 覆盖。子代理提的 test-kit 缺口（读 `version.jsonl`、`quota.json` 的函数）记下，场景测试先自己读。
- [x] 12.4 从 orca 摘 `claude-oauth-credentials.ts`、`claude-oauth-usage-request.ts` 的需要部分到 `agent/src/quota.ts`，文件头写来源和改动，`THIRD_PARTY_NOTICES` 补上。验证：文件头有 `摘自 orca … @ cb8c17e9（MIT）`；`npx tsc --noEmit -p .` 通过。
- [x] 12.5 实现中转端的健康、额度、连接器和子进程环境 `childEnv`（决策 13、15）。补单元测试：
  - `claude mcp list` 输出的解析：`claude.ai ` 开头的行、名字里有冒号、空输出；
  - 额度失败的四种原因各一个；
  - 错误信息和日志里没有注入的假 token `moor-test-oauth-token`。

  验证：
  - `pnpm test:related agent/src/health.ts agent/src/quota.ts agent/src/connectors.ts agent/src/agent.ts agent/test/scenarios/vm-health/` 通过；
  - `pnpm test:vm` 通过。
- [x] 12.6 实现管理端的健康轮询、三个标记和告警（决策 13）。同时补上第 9 组留下的：VM 销毁成功后，这台 VM 的未处理告警标为已处理（决策 8 第 7 步，review.md 第 63 条），加单元测试。验证：
  - `pnpm test:related manager/src/agent-ops/health.ts manager/test/scenarios/vm-health/ manager/test/scenarios/claude-sign-in/duplicate.int.test.ts` 通过；
  - 本组的场景测试全部通过。
  - 结果（12.5、12.6 一起）：
    - 第一次 test:related（中转端、管理端、test-kit 改动的文件和本组测试，213 个文件）：208 个通过，5 个失败。
      - 真问题两处：`mgr-methods.int` 4 个用例（直接调 `startAgent` 时后台检查启动了 `mcp list`）和 `chat-controls.ui`「查看任务输出」（childEnv 启动时算好，看不到测试后设的 `TMPDIR`）；按 review.md 第 91、92 条改了实现。
      - 另外 3 个（`exec-cli.int`、两个 `sandbox.int`）是超时，单独低并发重跑都通过。
    - 改完重跑 test:related（212 个文件，和 `pnpm test:vm` 同时跑）：197 个通过，15 个失败，全是超时（连 `scripts/` 的单元测试也超时）；15 个文件 `--maxWorkers=1` 重跑全部通过；`chat-controls.ui` 单独跑通过。
    - `pnpm test:vm`：29 个文件全部通过（含新的 `health.linux.test.ts`）。
    - 新的单元测试：`agent/test/health-parts.test.ts`（21 个）、`manager/test/health-poller.test.ts`（13 个）、`vm-lifecycle.test.ts` +1、`config.test.ts` +1、`packages/test-kit/test/answer-health.test.ts`（3 个）。
- [x] 12.7 提交前自查：对照本组的规格逐条看；按 12.1 的清单逐条过一遍。验证：查出的问题已改掉，或写明留到哪一组。
  - 12.1 清单：
    1. token：`agent/test/health-parts.test.ts` 和 `quota.int.test.ts` 在成功、401、403、500、网络错误（异常里带 token）、格式不对、凭据文件损坏、没有凭据几种情况下查结果、日志和发出的帧；
    2. 凭据文件只读，`quota.int` 断言文件没被改，路径不在结果里；
    3. 额度地址和 Bearer 头已断言；测试一律注入请求函数，test-kit 默认的请求函数直接失败；
    4. `admin-only.int`：使用端帧里没有 email、orgName、orgId、额度百分比、连接器名，换票据只有三项；
    5. 只经后台 `GET vms` 返回，子账号 API 不返回，没登录回 401；
    6. 命令以参数数组交给 `runClaudeCli`，`mcp list` 超时被结束（`connectors.int`）；
    7. childEnv 显式传给 SDK、exec、命令行，检测时只去掉一个变量，`process.env` 不变。
  - 规格逐条：都有场景覆盖。"后台这台 VM 显示这句提示"本组只给出 `connectors` 列表和告警的 `message`，网页上的显示在第 16 组。
  - 变异检查（各自确认守着的测试失败后还原，`git diff` 核对）：
    - 去掉 loginInvalid 只告警一次的判断 → 1 个单元测试失败；
    - 计时器不跳过正在取的 → 1 个失败；
    - connectors 不比较列表 → 1 个失败；
    - pollNow 不等正在取的再取一次 → 1 个失败；
    - 账号键不转小写 → 2 个失败；
    - 销毁时不处理告警 → `vm-lifecycle.test` 1 个失败；
    - 检测连接器时不去掉变量 → `health-parts.test` 1 个失败；
    - SDK 不传 env、exec 不传 env → `connectors.int` 各 1 个失败。

## 13. 审计（audit-log 全部）

- [x] 13.1 先读「审查循环」的安全审查必查项。这一组涉及：审计里的凭据、外泄检测、审计只给管理员看。把要测的项写在本任务下面。验证：清单至少包括"走完全部流程后审计文件和数据库里没有任何凭据""使用端入口上查不到审计""下载流跨分片也能查到"。
  - 要测的项：
    1. 走完全部流程（管理员登录、建子账号、建 VM、授权、分配、子账号登录、对话、exec、上传下载、改密码、收回）后，审计文件和数据库里找不到任何一个密码、记住登录凭据、票据、后台会话凭据、接入凭据、授权 code（`no-secrets.int`）；
    2. 使用端入口上 `GET /client/api/audit`、`GET /admin/api/audit` 都回 404；后台的审计接口没有管理员会话回 401；子账号 API 不返回审计；
    3. 下载流里的 Claude 凭据在分片边界的每一个位置切开都能查到（`StreamScanner` 单元测试，场景 `leak.int` 测 64 KiB 边界）；一个流只告警一次；
    4. 写进审计前所有字符串值先打码（两条格式规则），键不动；形似的反例保持原文；`mcp add-json` 的 stdin 按 JSON 打码 `env`、`headers`，解析不了的整段省略；
    5. 管理操作和登录的审计不记密码、code、链接的查询部分、会话凭据；授权只记开始、成功、失败原因、取消；
    6. 日志模块对每个字符串字段过同样两条规则（第二道防线），单元测试断言日志里的凭据格式被打码；
    7. 文件内容不进审计（上传下载只记路径、字节数、SHA-256）；exec 的输出只存前 256 KiB，外泄检测查完整内容；
    8. 审计查询只在后台（管理员会话），参数校验（`limit` 最多 200，时间、ID 格式不对回 400），读正文按索引的偏移和长度，不拼路径（日期文件名由索引里的 `day` 按固定格式生成，`day` 校验为 `YYYY-MM-DD`）。
    9. 分配关系：审计记录的 `sub` 取这一刻 VM 分配给的子账号；不涉及指令转发的校验（转发前的分配关系校验在第 7 组，已有测试）。
- [x] 13.2 主代理写接口定义：审计订阅、记录的类型（照决策 10 的 JSON）、写入、打码、外泄检测、`StreamScanner`、查询接口（决策 10、11）。验证：`pnpm typecheck` 通过。
- [x] 13.3 派子代理写场景测试，放在 `manager/test/scenarios/audit-log/`，用 `startTestManager`、`startTestAgent`、client-core 和回放：
  - `subscription.int.test.ts`：「审计订阅」三个场景；
  - `commands.int.test.ts`：「记录会话指令」四个场景；
  - `messages.int.test.ts`：「记录完整消息」两个场景；
  - `exec.int.test.ts`：「记录 exec」三个场景；
  - `files.int.test.ts`：「记录文件操作」两个场景；
  - `admin-login.int.test.ts`：「记录管理操作和登录」两个场景；
  - `redact.int.test.ts`：「凭据打码」两个场景；
  - `leak.int.test.ts`：「订阅凭据外泄告警」三个场景；
  - `storage.int.test.ts`：「审计的存储和保留」两个场景（假时钟）；
  - `query.int.test.ts`：「查看审计」两个场景；
  - `no-secrets.int.test.ts`：「审计里没有凭据」。
  - 第 9 组留下的：vm-lifecycle「收回和删除」的"审计不随 VM 删除"，放进 `manager/test/scenarios/vm-lifecycle/destroy.int.test.ts`（review.md 第 65 条）；收回每一步的结果记进管理审计（决策 8，review.md 第 64 条，第 9 组已在这些点记日志）。
  - 网页上的显示放第 16 组。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：12 个文件、58 个用例（含 destroy.int 追加的几条），另补了 `claude-sign-in/submit.int` 里"code 和链接不落地"的审计那一半。**没看到"未实现而失败"**：子代理写的同时主代理在接线，它跑时已经接好了（review.md 第 102 条）；补救是 13.7 里对主要接线做的变异检查。
- [x] 13.4 实现打码和外泄检测（决策 11），补单元测试：
  - 每条格式规则的正例和形似的反例；
  - 给规则加的任何例外，都要有一个"不该被放过"的真格式反例（lessons「给检测规则加豁免时……」）；
  - `mcp add-json` 的 stdin：合法 JSON、解析不了的、`env` 里的值本身是 `sk-ant-` 格式；
  - `StreamScanner`：凭据在分片边界的每一个位置切开都能查到；一个流只告警一次。

  验证：`pnpm test:related manager/src/audit/redact.ts manager/src/audit/leak-detect.ts` 通过。
  - 结果：`manager/test/audit-redact.test.ts` 37 个、`log.test.ts` 加 2 个（第二道防线）。"例外"的反例：快速判断（文本里没有 `moor_`、`sk-ant-` 就跳过）对长文本中间的凭据照样打码；`mcp add-json` 的 stdin 只按 JSON 打码 `env`、`headers`，其余字段里的凭据由写入时整条记录的 `redactDeep` 打码。范围包含在 13.6 那次 test:related 里，通过。
- [x] 13.5 实现写入、启动时恢复和每日清理（决策 10），补单元测试：
  - 跨 UTC 日期时写进新文件；
  - 末尾半截行：追加换行后原有内容不变，半截行之后的新记录照常可读；
  - 清理的边界：保留 30 天时第 30 天的留下。

  验证：`pnpm test:related manager/src/audit/writer.ts manager/src/audit/retention.ts` 通过。
  - 结果：`manager/test/audit-writer.test.ts` 18 个（另含读取时"损坏的一行"、关闭后不写、ID 接着数据库）。范围包含在 13.6 那次 test:related 里，通过。
- [x] 13.6 实现审计订阅、各类记录和查询（决策 10），补单元测试：
  - 游标：重复的序号跳过；`stream_event` 推进游标但不记；
  - 缺口记录的范围；
  - 背压：待写超过 8 MiB 时发 `client_flow` 暂停，降到 2 MiB 以下恢复。

  验证：
  - `pnpm test:related manager/src/audit/ manager/src/router.ts manager/test/scenarios/audit-log/` 通过；
  - 本组的场景测试全部通过。
  - 结果：单元测试 `audit-subscriber.test.ts` 14 个、`audit-recorder.test.ts` 39 个、`audit-api.test.ts` 23 个，test-kit `answer-audit.test.ts` 3 个。test:related 按本组全部改动的 48 个文件跑（234 个测试文件），2 个失败都是起子进程的 5 秒超时（`client/test/ui-kit/sandbox.int`、`desktop-client/exec-cli.int`，之前记过的负载敏感），`--maxWorkers=1` 重跑通过。第 8 组的两个场景测试辅助因审计订阅的 mgr 请求要适配，交子代理改（review.md 第 101 条），`gateway-routing` 18 个文件全部通过。
  - 单元测试查出并改掉的：`Capture` 截断时最后一个字符不完整，按"下一个字节"判断（越界）没退回去，解码成 U+FFFD 超过 256 KiB；改成按最后一个字符的首字节算长度。
- [x] 13.7 提交前自查：对照本组的规格逐条看；按 13.1 的清单逐条过一遍；对两条打码规则、`StreamScanner` 的拼接各做一次变异检查。验证：查出的问题已改掉，或写明留到哪一组；变异检查的结果写进本任务下面。
  - 规格逐条：审计订阅、会话指令、完整消息、exec、文件操作、管理操作和登录、打码、外泄告警、存储和保留、查看审计、没有凭据，每条都有场景测试；`locked` 登录和 60 秒合并没有规格场景，由单元测试覆盖。
  - 13.1 清单：1 `no-secrets.int`（15 个秘密，先断言每类审计都有记录）；2 `query.int`；3 `audit-redact` 每个位置切开、`leak.int` 64 KiB 边界；4 `audit-redact`、`redact.int`；5 `admin-login.int`、`submit.int`；6 `log.test`；7 `files.int`、`exec.int`、`audit-recorder`；8 `audit-api`、`query.int`；9 `audit-writer`、`audit-recorder` 的子账号取这一刻。
  - 留下的：登录失败记用户名时可能记下误填的密码（review.md 第 96 条，请用户定）；网页上的显示在第 16 组。
  - 变异检查（每次只改一处，确认失败后改回，grep 核对）：
    - moor 规则去掉 `as` → 1 个失败；长度 43 改 42 → 8 个失败；
    - Claude 规则字母 3–8 改 3–5 → `abcdefgh12` 失败；正文 20 改 21 → "正好 20 个字符"失败；
    - `StreamScanner` 不接尾巴 → 6 个失败（含 recorder 的下载跨分片）；尾巴只留 20 字节 → 4 个失败；
    - 接线（补 13.3）：去掉网关的 `observer` → commands/exec/files 11 个全失败；去掉订阅的 `attach` → subscription/messages 7 个全失败；去掉 `vm.destroy` 的审计调用 → admin-login 1 个、destroy.int 3 个失败；子账号登录失败记成 login → admin-login 1 个失败。

## 14. 用量（usage-report 全部）

- [x] 14.1 主代理写接口定义：管理端的统计和报表接口，中转端的 `agent/src/usage/` 和 `agent.usage` 的处理函数（决策 14）。验证：`pnpm typecheck` 通过。
- [x] 14.2 派子代理写场景测试：
  - `manager/test/scenarios/usage-report/manager-usage.int.test.ts`：「管理端自己统计用量」三个场景；
  - `agent/test/scenarios/usage-report/agent-usage.int.test.ts`：「中转端上报的用量」的中转端部分，会话记录用 `packages/test-kit/fixtures/transcripts/` 里的；
  - `manager/test/scenarios/usage-report/report.int.test.ts`：「中转端上报的用量」的管理端部分和「用量报表」（假时钟走一小时）。网页上的那一栏标题放第 16 组。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：3 个文件 14 个用例（管理端 10 个、中转端 4 个），写好时全部因未实现失败（报表 404、`tm.app.usage` 不存在、`agent.usage` 回 INTERNAL），之后才接线。一处用例拨时钟 1 小时后后台会话过期，交回子代理改成重新登录（review.md 第 109 条）。
- [x] 14.3 从 orca 摘 `transcript-record-parser.ts`、`claude-usage-dedupe-key.ts`、`claude-model-pricing.ts` 到 `agent/src/usage/`，先原样摘入作为一个提交，文件头写来源，`THIRD_PARTY_NOTICES` 补上。验证：摘入的提交只加这三个文件和 `THIRD_PARTY_NOTICES` 的修改；`npx tsc --noEmit -p .` 通过。
  - 结果：e4bdd34。同一个提交还在 tsconfig 里排除了两个编译不过的文件（review.md 第 103 条），5c47e00 改写后去掉。
- [x] 14.4 实现中转端的扫描和 `agent.usage`（决策 14），补单元测试：符号链接不跟；同一条记录在两个文件里只算一次；按（大小、修改时间）的缓存，文件没变时不重新解析；价格表里没有的模型 `costUsd` 为 `null`。验证：`pnpm test:related agent/src/usage/ agent/test/scenarios/usage-report/` 通过。
  - 结果：`usage-parse.test.ts` 8 个、`usage-scan.test.ts` 11 个。变异：长上下文门槛 `>` 改 `>=`、去掉跨文件共用的去重 Map、缓存只比大小，各有用例失败；去掉跳过符号链接那一行测不出（review.md 第 110 条）。test:related 和 14.5 合并跑，见下。
- [x] 14.5 实现管理端的统计、轮询和报表接口（决策 14）。验证：
  - `pnpm test:related manager/src/usage/ manager/src/agent-ops/ manager/test/scenarios/usage-report/` 通过；
  - 本组的场景测试全部通过。
  - 结果：`manager/test/usage.test.ts` 32 个。变异：去掉上报那份的子账号筛选（单元、场景各 1 个失败）、去掉 onResult 接线（6 个失败）、去掉 `usage.connected`（4 个失败）。test:related 按本组全部改动（中转端和管理端一起，238 个测试文件、1736 个用例）跑，3 个失败都是起子进程的 5 秒超时（`client/test/ui-kit/sandbox.int`、`desktop-client/exec-cli.int`，之前记过的负载敏感），这两个文件 `--maxWorkers=1` 重跑 14 个全部通过；没有留下本次启动的进程。本组场景测试 14 个全部通过。
- [x] 14.6 提交前自查：对照本组的规格逐条看。验证：查出的问题已改掉，或写明留到哪一组。
  - 结果：三条需求、七个场景都有场景测试；网页上的栏目标题留到第 16 组。自查记下的：删除子账号后上报的用量变成"没分配"（review.md 第 107 条，请用户定）；上限和改写 orca 时的出入（第 104、105 条）。

## 15. 中转端：停止时中断失败也停任务（agent-session「停止时一并停掉后台任务」）

- [x] 15.1 列出会受影响的旧测试：grep `CONTROL_FAILED` 和 `reason:` 的 `toEqual`，以及断言"中断失败时不发停止任务指令"的测试，范围是 `agent/test/`、`packages/client-core/test/`、`packages/cli/test/`、`client/test/`、`*.linux.test.ts`。把清单写进本任务下面。验证：清单里每一项都写了文件和断言的位置。

  清单（2026-12-24 grep 的结果）：
  - `agent/test/scenarios/session-helpers.ts:468`：`controlFails` 断言 `error.data` `toEqual({ reason })`。`session.interrupt` 的错误会多出 `step`，给它加一个可省略的 `step` 参数：带了就断言 `{reason, step}`，不带时仍是 `{reason}`，别的控制指令照旧用。
  - `agent/test/scenarios/agent-session/stop-and-list.int.test.ts:191`：「停止指令被拒绝」用 `controlFails(..., 'session.interrupt', ..., 'rejected')`，要改成带 `step: 'stop_task'`（这一处由 15.2 的子代理在 `stop-steps.int.test.ts` 里补 `step` 的断言，这里改成传 `step`，不然会因多出的字段失败）。
  - 不受影响、已核对：`agent/test/sessions.int.test.ts:535`（setModel 的 `{reason}`，不带 `step`）、`:732`、`:759`（`toMatchObject`，部分比较）；`session-control/controls.int.test.ts:58/80/106`、`session-control/dormant.int.test.ts:114`（不是 `session.interrupt`）；`packages/cli/test/scenarios/cli-client/control-lines.int.test.ts:115`（只看错误码）；`client/test/session-bridge.test.ts:536`、`client/test/scenarios/desktop-client/chat-turn.*`（只看错误码，不看 `data`）；`packages/client-core/test/` 里的 `reason` 都是 `FS_FAILED` 的。
  - 断言"中断失败时不发停止任务指令"的旧测试：没有（`agent/test/`、`packages/`、`client/test/`、`*.linux.test.ts` 里都没找到）。
- [x] 15.2 派子代理写场景测试，放在 `agent/test/scenarios/agent-session/stop-steps.int.test.ts`：新加的"中断被拒绝""中断超时""不带 stopTasks 时中断失败"，以及"停止指令被拒绝"新加的 `step` 断言。用录制 `stop-tasks`、`controls-reject` 和故障脚本 `control-rejected`、`stop-task-rejected`，中断超时用 hold 住中断回应的回放。验证：测试能运行，并且因为还没有实现而失败。
  - 结果：4 个用例。写好时连同 stop-and-list 改了 `step` 的那个共 5 个失败：中断被拒绝、超时的 3 个回 `INTERNAL`（原来中断失败时直接抛出原始错误），2 个缺 `step`。"中断被拒绝"的回放是在测试里以 `stop-tasks` 为底换掉第 96 行（现有的 `control-rejected` 只拒绝 `set_model`）；中断超时用 hold 住第 96 行、第一条 `stop_task` 到达时放行；录制在回复进行中有两个任务，规格写"另有一个"，测试断言每个在跑的任务都收到 `stop_task`。
- [x] 15.3 实现决策 15「停止」，按 15.1 的清单改旧测试。`pnpm test:vm` 当组就跑。验证：
  - `pnpm test:related agent/src/sessions.ts packages/protocol/src/ agent/test/scenarios/agent-session/` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。
  - 结果：10a72a6。另补 1 个单元测试（中断和停任务都失败时取中断那一步；"停任务的失败覆盖中断的失败"这个变异原先没有用例抓到）。test:related（271 个测试文件、3045 个用例）5 个失败：`desktop-client/caps-cli.int` 4 个、`exec-cli.int` 1 个，其中 4 个是 5 秒超时，1 个是 caps-cli「列出插件」的断言（`plugin list` 被调用了两次），这两个文件 `--maxWorkers=1` 重跑 17 个全部通过，记进 review.md 范围外。`pnpm test:vm` 29 个文件 101 个用例全部通过。本组场景测试和 stop-and-list 全部通过。
- [x] 15.4 提交前自查：对照本组的规格逐条看；`git diff` 里测试文件的删除行只有 15.1 清单里的。验证：查出的问题已改掉，或写明留到哪一组。
  - 结果：规格的 8 个场景都有用例（回复进行中停止、空闲时停掉、停止指令被拒绝、休眠时停止、stopTasks 不是布尔值在 stop-and-list；中断被拒绝、中断超时、不带 stopTasks 时中断失败在 stop-steps）。删除行只有清单里的两处：`stop-and-list.int.test.ts` 那一行调用、`session-helpers.ts` 的 `controlFails` 注释和 `toEqual({ reason })`。

## 16. 后台网页（admin-console「后台网页」；claude-sign-in「重新授权时的提醒」的网页部分；审计和用量的显示）

- [x] 16.1 先读「审查循环」的安全审查必查项。这一组涉及：后台页面显示来自子账号的内容（XSS 会拿到管理员的会话）。把要测的项写在本任务下面。验证：清单至少包括"审计正文按纯文本显示""授权链接校验通过才设 href""页面 CSP 不允许内联脚本"。

  清单（必查项里和本组相关的是"凭据有没有落地"；其余几项——分配关系、文件路径、拼命令、TLS——本组不涉及：网页只调已有的后台接口，接口的鉴权和校验在前面的组测过）：
  - 审计正文按纯文本显示：子账号发的 `<img src=x onerror=...>` 在审计的对话视图里显示原文，页面里不多出 `img`、标题不变（场景测试 `web.ui`）；`app.js` 里放数据一律 `textContent`/`createElement`，`innerHTML` 只出现在不含数据的静态模板里并有注释（16.4 的 grep）；16.5 把一处 `textContent` 换成 `innerHTML` 做变异检查。
  - 其他来自子账号或 VM 的字段也按纯文本：VM 名、子账号名、健康信息（Claude 账号邮箱、组织名、连接器名）、告警详情、用量里的模型名——同一个放数据的函数，单元测试不另写；场景测试里 VM 名和子账号名用带 `<b>` 的字符串时显示原文（如果用例能顺带覆盖就顺带）。
  - 授权链接校验通过才设 `href`：网页上按决策 12 的规则（`https://claude.ai/` 或 `https://claude.com/` 开头、路径是 `/oauth/authorize` 或 `/cai/oauth/authorize`、不带用户名密码端口、`redirect_uri` 不是本机）再查一遍；不合格的只显示文字、不设 `href`；合格的带 `rel="noopener noreferrer"`、`target="_blank"`。`app.js` 里的检查函数写成可以单独 import 的模块，单元测试用 `link-check.test.ts` 同一批正反例跑（`javascript:`、`data:`、`https://claude.ai.example.invalid/...`、大写主机、带端口、`redirect_uri=http://localhost` 都不设 `href`）。
  - 页面 CSP 不允许内联脚本：静态文件和接口的响应都带决策 7 的 CSP（`script-src 'self'`，没有 `unsafe-inline`、`unsafe-eval`），`index.html` 里没有内联 `<script>`、没有 `on*=` 属性、没有内联 `style`；冒烟测试断言页面加载时没有 CSP 违规（`securitypolicyviolation` 事件为 0）和页面错误。
  - 静态文件只有固定的几个：`/`、`/index.html`、`/app.js`、`/link-check.js`（或同类）、`/style.css`，按名字查表提供，不按请求路径拼文件路径（不读 `ui/` 以外的文件，`/../`、编码过的 `%2e%2e` 都 404）；`Content-Type` 写死，带 `nosniff`；也要过 Host 检查（防 DNS 重绑定）。单元测试在 `admin-server.test.ts`。
  - 凭据不落地：网页不把后台会话 cookie 以外的凭据存进 `localStorage`/`sessionStorage`，cookie 是 HttpOnly（第 4 组已做，这里只核对没有在 JS 里读它）；授权时管理员粘贴的 code 提交后立即清空输入框，不写进 URL（hash 路由里不带 code），不进 `console`。
  - `fetch` 统一带 `X-Moor-Admin: 1`、同源，不带别的 origin。
- [x] 16.2 manager 加 devDependency `playwright` 1.66.1，用 `chromium.launch({ channel: 'msedge' })`；写 `manager/test/ui/ids.ts`（每个要断言的元素的 `data-testid`）和启动后台、登录的脚手架（决策 18「界面测试」）。不写场景测试：这一项是脚手架。补一个冒烟测试 `manager/test/ui/smoke.ui.test.ts`：打开后台首页，出现登录表单，没有页面错误。验证：`pnpm install --frozen-lockfile` 通过；`pnpm test:ui` 里冒烟测试通过；没有下载浏览器。
  - 结果：`pnpm install --frozen-lockfile` 通过，`ms-playwright` 下没有新目录；冒烟测试通过。用的是 `chromium.launchServer({ channel: 'msedge' })` 再 `connect`，为了拿到浏览器进程的 PID 按 PID 收尾（review.md 第 112 条）。同时加了后台网页的静态文件服务（固定文件表，`admin-server.int` 补了一个用例）和 `ui/` 下的骨架（`index.html`、`dom.js`、`link-check.js`），`link-check.js` 和 `agent-ops/link-check.ts` 用同一批样例对照（`ui-link-check.test.ts`）；去掉本机地址那条判断的变异检查让它失败，已改回。
- [x] 16.3 派子代理写场景测试，放在 `manager/test/scenarios/admin-console/web.ui.test.ts`，按 `ids.ts` 找元素：
  - 「后台网页」的"用浏览器登录后台""在网页上建子账号并分配 VM""审计里的 HTML 按原文显示"；
  - claude-sign-in「重新授权时的提醒」的"后台网页在链接旁显示这句提示"；
  - usage-report「用量报表」里那一栏的标题文字。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：子代理写了 6 个用例（规格的 5 处，外加"ready 的 VM 不显示提示"的反例，免得页面总显示提示也能过），6 个都在等页面元素时超时失败（`vm-list`、`sub-create-form`、`audit-row`、`vm-row`、`usage-table`），准备数据和类型检查都过了。等到这份报告后才开始写页面。
- [x] 16.4 实现后台网页（决策 7「网页」）：各页面、授权表单、审计的对话视图、用量表、告警、设置。所有数据用 `textContent` 放进页面。验证：
  - `pnpm test:ui` 里 `manager/test/` 下的界面测试全部通过；
  - `grep -n "innerHTML" manager/src/admin/ui/` 的结果只有不含数据的静态模板，每处都有注释说明。
  - 结果：`pnpm test:ui manager/test/` 2 个文件 7 个用例通过；`grep innerHTML` 只命中 `app.js`、`dom.js` 文件头说"不用 innerHTML"的注释，代码里没有。补了 `manager/test/ui/ids.test.ts`（表里每个值都在 `index.html` 或 `app.js` 里出现、值不重复），把 `audit-more` 改错一个字的变异检查让它失败，已改回。做法记在 review.md 第 113 条。test:related（242 个文件、1758 个用例）只有 `caps-cli.int` 3 个用例 5 秒超时，单独 `--maxWorkers=1` 跑 10 个全过，和前面记过的同一个文件。
- [x] 16.5 提交前自查：对照本组的规格逐条看；按 16.1 的清单逐条过一遍；"审计里的 HTML 按原文显示"做一次变异检查（把一处 `textContent` 换成 `innerHTML`，确认测试失败）。验证：查出的问题已改掉，或写明留到哪一组。
  - 结果：规格「后台网页」要的登录、子账号、VM、授权、审计、用量、告警、设置都有页面；16.1 清单逐条核对：数据都经 `dom.js`（`createTextNode`）；授权链接经 `linkTo` 校验后才设 `href`；`index.html` 无内联脚本和样式；静态文件固定表；`app.js` 不读写 `localStorage`、`sessionStorage`、`document.cookie`，没有 `console` 调用，code 提交时立即清空、不进 URL；`fetch` 只有 `api()` 一处，带 `X-Moor-Admin: 1`、同源。变异检查：对话视图的正文改成 `innerHTML` 后"审计里的 HTML 按原文显示"失败（正文里看不到原文，页面报错），已改回。没有查出要改的问题。

## 17. client-core：取票据和关闭码（desktop-client「每次连接换新的票据」的连接部分）

- [x] 17.1 主代理写接口定义：`ClientOptions.token` 的函数形式、`TokenError`、新的状态 `token_unavailable`、`closed_by_manager`（决策 16）。验证：`pnpm typecheck` 通过；`packages/cli` 和 `client` 不改照样能编译。
  - 结果：`tsc` 通过；`packages/cli` 没改。`client` 改了一处才编译得过：`agent-remote.ts` 的 `nextConnectionState` 对状态种类是穷举的 `switch`，新加的两种状态要有分支，先保持当前状态，第 18 组再按决策 17 处理（review.md 第 114 条）。`ClientErrorKind` 另加了 `token_unavailable`、`closed_by_manager`，给 `waitConnected` 失败时用。
- [x] 17.2 写 client-core 的测试，放在 `packages/client-core/test/token-fn.int.test.ts`（不写场景测试：这是 client-core 的内部接口，对外的场景在第 18 组）：
  - 每次连接前调一次取票据的函数；
  - `network` 照常退避重连，`auth`、`no_vm` 停止；
  - 握手 409 时停止，发出 `no_vm`；
  - 4001 停止；4002、4003 立即重连一次。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：18 个用例，实现前 17 个失败（剩下的"别的关闭码按退避重连"是已有行为）。
- [x] 17.3 实现决策 16。验证：
  - `pnpm test:related packages/client-core/src/ packages/client-core/test/ packages/cli/test/` 通过；
  - 字符串 token 的已有测试一行没改。
  - 结果：`packages/client-core/test/` 9 个文件 180 个用例通过；`client.int.test.ts` 等已有测试没改。变异检查各让对应用例失败、已改回：4002/4003 改走退避（5 个失败）、4001 不停止（1 个）、去掉 409 分支（2 个）、`network` 也停止（1 个）。命令行客户端跟着改了一处（review.md 第 114 条），chat 不再退出的变异让 `manager-close.int` 2 个失败。第一次 test:related 跑的时候改了代码，作废（第 115 条）；改完后重跑（范围另加 `packages/cli/src/`、test-kit 的新文件）246 个文件 1910 个用例，3 个失败：`agent-exec/timeout.test.ts` 一个（超时前的输出为空）和 `exec-cli.int` 两个（一个 5 秒超时，一个调用记录多了一次），都是起子进程、对负载敏感的用例，两个文件单独 `--maxWorkers=1` 跑 12 个全过。

## 18. 桌面使用端（desktop-client 全部）

- [x] 18.1 先读「审查循环」的安全审查必查项。这一组涉及：密码和记住登录的凭据的保存、日志、CSP、远程图片。把要测的项写在本任务下面。验证：清单至少包括"数据目录和日志里没有密码、`moor_rt_`、`moor_tk_`""主窗口不向网关以外的地址发起连接""远程图片不加载"。

  清单（必查项里和本组相关的是"凭据有没有落地""TLS 有没有关校验"；分配关系、文件路径、拼命令本组不涉及：使用端只调已有接口，校验在管理端）：
  - 数据目录和日志里没有密码、`moor_rt_`、`moor_tk_`：登录、改密码、添加带 env 的 MCP、退出后扫数据目录下所有文件和应用日志（场景测试「凭据不进日志和数据文件」「保存的文件里没有凭据和密码原文」）；`log-redact` 对这次的密码、新密码、记住登录的凭据、每张票据精确替换，再加 `moor_rt_`、`moor_tk_` 的格式规则（单元测试，含切在两次写入之间的情况）。
  - 密码不保存：`auth.json` 里只有地址、CA、用户名、`expiresAt` 和 `safeStorage` 加密后的凭据；系统加密存储不可用时不存凭据（场景测试「系统加密存储不可用」）；旧格式（P1c 的 `tokenEnc`）读到时当作没登录并删掉（单元测试）。
  - 凭据不回传界面：IPC 的登录状态（`auth:view`、`auth:changed`）里没有凭据、票据、密码；密码只在 `auth:login`、`auth:changePassword` 的参数里经过一次（单元测试查 view 的字段）。
  - 错误信息不带凭据：登录、换票据、改密码失败时给界面的提示是固定的中文，不拼接管理端回的正文和异常的 message。
  - 主窗口不向网关以外的地址发起连接：CSP `connect-src 'self'`（场景测试「主窗口的 CSP」）；子账号 API 和 WebSocket 都在主进程，只连登录时填的网关地址；登录前不发起任何连接（「必须用子账号登录」"首次启动"之外，"地址不对"断言不发起连接）。
  - 远程图片不加载：`img-src` 去掉 `https:`；回复里 Markdown 图片和 HTML `<img>` 的 `http(s):` 地址换成链接，主进程记下的请求里没有发往 `example.invalid` 的（场景测试「回复里的远程图片」）；`data:`、`file:` 图片保留（单元测试）。
  - TLS 不关校验：`account-api` 只信任登录时给的 CA（没给时用 Node 自带的根证书），和 WebSocket 用同一份；证书校验失败提示"证书校验失败"、不保存（场景测试）。
  - 退出登录先请管理端作废凭据（失败也继续删本地的），删掉后不再自动连接（场景测试「退出登录」）。
- [x] 18.2 主代理写接口定义：`auth-store.ts` 的新形状（地址、CA、用户名、`expiresAt`、加密的凭据），主进程的登录、改密码、退出、取票据函数，停止错误到中文提示的映射函数（决策 17）。更新 `client/test/ui/ids.ts`。验证：`pnpm typecheck` 通过。
  - 结果：`connection.ts`（ConnectionManager 的接口、`loginFailureText`）、`auth-store.ts` 的新形状、`session-bridge.ts` 的 `StopOutcome` 和 `stopFailure`、`preload.js` 的 `authLogin(url, username, password)`、`authChangePassword`、`authRetry`，`ids.ts` 加了 `login.username/password/recordNotice`、`noVm`、`password`。接口定义完时 `tsc` 只剩旧测试里用 `ids.login.token` 的几处（交给场景子代理按 18.3 改写），改写后 `tsc` 通过。
- [x] 18.3 列出会受影响的旧测试：grep `token`、`auth.json`、"token 不对"、`connect-src`、`img-src`，范围是 `client/test/`。把清单写进本任务下面：哪些要按 REMOVED 的需求删掉或改写（「必须先登录」「登录信息加密保存」），哪些只是形状变了。验证：清单里每一项都写了文件、用例名和处理方式。

  清单（grep 范围 `client/test/`；`connect-src`、`img-src`、CSP 没有已有测试命中）：

  按 REMOVED 的需求改写（18.4 子代理，提交说明写明对应哪条需求）：
  - `scenarios/desktop-client/login.ui.test.ts`：「必须先登录」的"首次启动""登录成功""地址不对""证书校验失败"改写成「必须用子账号登录」的同名场景（填用户名、密码）；"token 不对"删掉，换成新需求的"密码不对""被锁定""账号已停用"。「登录信息加密保存」五个用例（"保存的文件里没有 token 原文""重启后自动连接""退出登录""保存的 token 被拒绝""系统加密存储不可用"）改写成「记住登录的凭据加密保存」的五个场景（token 换成记住登录的凭据和密码，"退出登录"另断言管理端收到 `POST /client/api/logout`）。
  - `connection.int.test.ts`（「必须先登录」的内部测试，18.5 主代理改）：`openGateway` 的六个用例（"地址、token、CA 都对""地址不是 wss://""token 不对""没给 CA……tls""CA 不是 PEM 证书""网关不在"）随 `openGateway` 一起删掉：登录改走 `account-api` 再用取票据的函数连接，这些情况由新的 ConnectionManager 用例覆盖（地址不对、证书校验失败、连不上）；"token 不对"不再适用。`ConnectionManager` 的七个用例改写成新形状（用户名密码登录、保存记住登录的凭据、被拒绝提示"登录已失效，请重新登录"）。`isGatewayUrl、trustedCa` 两个、`nextConnectionState` 两个照旧，后者补新状态的用例。

  只是形状变了（照旧断言同样的事，改调用方式）：
  - `auth-store.test.ts` 八个用例、`auth-store.linux.test.ts`「已有的 auth.json 权限放宽过」：`token` 换成 `refreshToken`，另带 `username`、`expiresAt`；`clearToken` 照旧。18.5 主代理改，另补"旧格式的 auth.json 当作没登录，删掉 token 字段"。
  - `scenarios/desktop-client/secrets.ui.test.ts` 四个用例（"登录失败的 token 写进主进程输出时被替换""登录后 token 写进主进程输出和 error.log 时被替换""登录并添加 MCP 后""重启后自动连接，保存的 token 写进主进程输出时被替换"）：需求「凭据不进日志和数据文件」是 MODIFIED，token 换成密码、记住登录的凭据和票据；"登录并添加 MCP 后"按新场景加改密码一步。18.4 子代理。
  - `ui-kit/backend.ts`、`ui-kit/shared.ts`、`ui-kit/backend.int.test.ts` 四个用例：`startUiBackend` 改用 `startTestManager`，`be.token` 换成子账号的用户名密码和取票据的函数；`loginMoor` 填用户名密码。18.4 子代理。
  - `scenarios/desktop-client/chat-bridge.ts`、`resume-bridge.ts`：`createClient` 的 `token: be.token` 换成取票据的函数。用到它们的集成层用例不改。18.4 子代理。
  - `ui/crash-dialog.ui.test.ts`「错误框里的堆栈没有 token 原文」：`api.authLogin(url, token)` 换成 `api.authLogin(url, username, password)`，断言的秘密换成密码。18.4 子代理。
  - `e2e/desktop.e2e.test.ts:239`（P1c 的端到端，`ids.login.token`）：登录改填用户名密码，后端照 `ui-kit` 改。18.4 子代理。
  - `ui/ids.ts`：`login.token` 换成 `login.username`、`login.password`，另加新页面的 id。18.2 主代理。

  不受影响（grep 命中但和登录无关）：`session-bridge.test.ts`、`exec-usage.int.test.ts`、`exec-stats.ui.test.ts`（命中的是用量里的 token 计数）；`scenarios/desktop-client/log-redact.test.ts` 三个用例和 `log-redact.test.ts` 四个用例（脱敏层的接口不变，`moor_rt_`、`moor_tk_` 的格式规则在 18.5 另补单元测试）；`removed.ui.test.ts:311` 断言 `window.api` 里有 `authLogin`，名字保留；`userdata.ui.test.ts` 只经 `loginMoor`。
- [x] 18.4 派子代理写场景测试，放在 `client/test/scenarios/desktop-client/`；`ui-kit` 的 `startUiBackend` 改用 `startTestManager`，另给它加"给子账号分配一台就绪的 VM"的准备函数：
  - 集成层（`*.int.test.ts`）：「每次连接换新的票据」；「被管理端断开」四个场景的状态处理；「停止」的五个提示（用 `SessionBridge` 直接测，故障脚本 `controls-reject`、hold 住的回放、断开的 `via` 代理）；
  - 界面层（`*.ui.test.ts`）：「必须用子账号登录」七个场景；「记住登录的凭据加密保存」五个场景；「没有分配 VM」两个场景；「改密码」三个场景；「被管理端断开」每种关闭码各一个用例；「标题栏显示 VM 名」；「渲染进程隔离」的"主窗口的 CSP""回复里的远程图片"；「凭据不进日志和数据文件」；
  - 按 18.3 的清单，REMOVED 的两条需求对应的旧测试由子代理按新需求改写，提交说明写明对应哪条需求。

  验证：测试能运行，并且因为还没有实现而失败。
  - 结果：分两个子代理。
    - 第一个：`ui-kit` 改用测试管理端（`startUiBackend` 默认建子账号、分到就绪的 vm-a；`withVm:false`、`assignReadyVm`、`ticketFn`），`chat-bridge`、`resume-bridge`、`crash-dialog`、端到端等改形状；集成层 `ticket-reconnect.int`（1）、`closed-by-manager.int`（4）、`stop-prompts.int`（5），10 个全部因"未实现"或 `stop()` 还在抛错而失败。为保留 RPC 记录改了 `manager/src/app.ts`（透传 `onForwardRequest`，review.md 第 119 条）。
    - 第二个：界面层 `login.ui`（12，按 REMOVED 改写）、`no-vm.ui`（2）、`password.ui`（3）、`closed-by-manager.ui`（3）、`title.ui`（1）、`isolation.ui` 加 2、`secrets.ui`（4，改形状）；除「主窗口的 CSP」（CSP 已先改好）外都因缺登录页的元素而失败。删掉的旧用例只有「必须先登录 / token 不对」（由"密码不对""被锁定""账号已停用"取代）。
    - 两处测试本身的错交回子代理改（review.md 第 120 条）；第二个子代理违规用了一次 heredoc（第 121 条）。
- [x] 18.5 实现登录页、`auth-store`、取票据、改密码、退出、没有 VM 的页面、被断开的处理、标题（决策 17），补单元测试：旧格式的 `auth.json` 读到时当作没登录，删掉 token 字段；423 的分钟数向上取整。验证：`pnpm test:related client/src/main/ client/test/scenarios/desktop-client/` 通过（集成层）。
  - 结果：提交 ef74c83（日志脱敏的格式规则）、800ec78（登录、取票据、改密码、退出、没有 VM、被断开、标题）。单元测试：`auth-store.test`（含旧格式）、`connection.int`（`loginFailureText` 含 423 向上取整，握手 401 重试、换票据 403/500 等，40 个）、`log-redact`。集成层场景 10 个通过。变异检查：握手 401 重试、4002 标记、4001 删凭据、标题、PEM 当证书问题，各自的测试都失败，已恢复；`main.js` 交给 ConnectionManager 的 `addSecret` 测不出（第二层格式规则兜住，review.md 第 123 条）。界面测试发现自己写错的一处（选 CA 冲掉密码框，第 124 条），已改。
- [x] 18.6 实现停止的中文提示和 `step` 为 `stop_task` 时按已停止收尾（决策 17）。验证：`pnpm test:related client/src/main/session-bridge.ts client/test/scenarios/desktop-client/` 通过。
  - 结果：提交 7f0225c。`stop-prompts.int` 5 个、`session-bridge.test` 60 个通过；漏列的旧测试（`session-bridge.test` 一个、`chat-turn.ui` 两个）按 MODIFIED 的「停止」改了断言的文字（review.md 第 117 条）。变异检查 `stop_task` 的 `stopped` 改成 false 时单元测试和场景测试都失败。
- [x] 18.7 实现 CSP 和远程图片显示成链接（决策 17「CSP」），`crpage://` 的 CSP 不改。补单元测试：Markdown 图片、HTML `<img>`、`data:` 图片（保留）、`file:` 图片（保留）。验证：
  - `pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过；
  - `pnpm test:ui` 里 `client/test/` 下的界面测试全部通过；
  - 本组的场景测试全部通过。
  - 结果：提交 236bf8d。图片的"单元测试"写成界面层 `client/test/ui/markdown-images.ui.test.ts`（渲染层没有 DOM 的单元测试环境，review.md 第 122 条）。`pnpm test:ui client/test/` 33 个文件 129 个用例里 127 个通过，失败的 2 个是 `chat-turn.ui` 断言旧停止文字的用例，改后这个文件 6 个全部通过；`pnpm test:related client/src/ client/test/scenarios/desktop-client/` 61 个文件 379 个用例全部通过（2026-12-24）。
- [x] 18.8 提交前自查：对照本组的规格逐条看；按 18.1 的清单逐条过一遍；`git diff` 里测试文件的删除行只有 18.3 清单里的。验证：查出的问题已改掉，或写明留到哪一组。
  - 结果：18.1 清单逐条对过：退出登录的顺序是先关连接、再请管理端作废、最后删本地凭据（"先作废后删本地"成立）；`file:` 图片"保留"的含义见 review.md 第 122 条。测试删除行：`connection.int` 按新接口整个重写（18.3 清单里），其中旧 `openGateway` 的"CA 不是 PEM""网关不在"两个用例没有对应的新用例，补了（提交 1192636）；`login.ui`、`secrets.ui`、`auth-store`、`crash-dialog` 的删除都是改名或按 REMOVED 改写；清单外的删除是停止的三个用例（改写，见 18.6）。

## 19. 收尾

- [x] 19.1 派子代理写端到端测试，放在 `manager/test/e2e/p2.e2e.test.ts`，做法照决策 18「端到端」：
  - test-kit 加 `createDevVmProvider()`；
  - **授权失败路径**（独立配置目录的中转端，真 claude）：拿到真链接，`url` 合格；提交不含 `#` 的 code 回 400 `incomplete_code`；提交 `moor-test-AbCd#EfGh` 回 409 `code_rejected`；重新开始后取消，再提交回 `not_started`；授权期限配置成 30 秒，等满后提交回 `not_started`；
  - **收回**：收回这台 VM，中转端收到 `agent.logout` 并以 0 结束，之后用它的接入凭据握手回 401，provider 的 destroy 结束了这个中转端；
  - **健康**：`claudeVersion` 是开发 VM 上的版本，`connectors` 不为 `null`；
  - **对话**（开发 VM 原有登录的中转端，`markReady`，不收回）：用 client-core 发一轮 haiku 消息，审计里有这一轮的消息和 `result`，`usage_manager` 有一行；VM 里 exec `printenv ENABLE_CLAUDEAI_MCP_SERVERS` 输出 `false`。
  - 测完按 PID 结束自己启动的中转端，删掉 `/tmp/moor-test-<运行编号>-*`。

  验证：在 `MOOR_E2E=1` 下能运行；不设时不收集。

  结果（bb023f9）：不设 `MOOR_E2E` 时收集的 322 个文件里没有 `*.e2e.test.ts`；设了能列出 `manager/test/e2e/p2.e2e.test.ts`。真跑在 19.4。授权期限经测试专用入口 `scripts/lib/e2e-agent-main.ts` 传入（review.md 第 126 条）。
- [x] 19.2 统一审查：按 `docs/review-and-testing.md`「审查循环」做功能审查和安全审查。送审前主代理先做场景对照：列出本变更十二份规格的全部场景，逐个写上对应的测试文件和测试名，缺的先补上测试，对照表写进 `review.md` 开头。改动从提案提交算起（`git diff <提案提交>..HEAD`），按模块拆给多个审查子代理：
  - `manager/src/accounts`、`manager/src/admin`、`manager/src/gateway.ts`、`router.ts`、`directory.ts`；
  - `manager/src/vm`、`manager/src/agent-ops`、`manager/src/audit`、`manager/src/usage`、`manager/src/store`、`main.ts`、`app.ts`；
  - `agent/src`、`packages/protocol`、`packages/client-core`；
  - `client/src`；
  - 测试、测试工具和录制。

  安全审查还要查本变更特有的几项：
  - 每个使用端请求转发前都查了 `ownsNow`，没有绕过的路径（流帧、取消、订阅）；
  - 四种 `moor_` 凭据、密码、授权 code 和链接、`sk-ant-` 有没有落进日志、审计、数据库、错误信息；
  - 后台的 Host、Origin、自定义头和 cookie 属性；页面有没有把来自子账号的内容当 HTML；
  - icacls、claude 命令行、`claude auth login` 的 stdin 有没有注入；
  - `account-api`、中转端的额度请求有没有关掉证书校验；
  - `mgr` 的帧有没有可能到使用端；
  - 收回时凭据作废和断开的顺序。

  验证：本轮没有采纳的意见；或者是第 4 次审查，采纳的都不改行为，已经做完。`review.md` 记了每一轮。
  - 结果：用户决定审查只完整做第 1 轮（2026-12-24 约 19:10："别审查了，为了速度，自查一下没问题直接跑测试合并了"）。第 1 轮的意见都已处理；第 2 轮在报告之前就停了，未处理。主代理自查了鉴权、分配关系校验、审计、凭据和脱敏相关的返工，补了 D2 漏掉的 svg（e38904f）。见 `review.md`「不再审查」。
- [x] 19.3 用 merge 把最新的 main 合进分支（architecture.md 和 P3a 冲突时两边的修改都保留），推送前跑 `pnpm scan:secrets`，推送，等 CI。看一次最慢的 10 个用例，超预算又没有注释原因的记进 `review.md`。验证：这次推送的提交上 workflow 的所有 job 都成功。
  - 结果：fbf8a9c 合入 main（aabb678）。第 1 批 CI（run 51561606364）失败，原因是分支引入的，修了（2fd80be、006ec1a）；run 51567795041 在 006ec1a 上 8 个 job 全部通过，见 `review.md`「CI 批次」。之后只改了测试和文档，最后一个提交的 CI 见合并提交。最慢的 10 个用例：8 个是界面层（9 到 11 秒，在界面层的期限之内），另外两个是 exec-stream-timeout.linux 的孤儿用例（10.5 秒）和 powershell.int 的超时用例（10.0 秒）。这两个都是按设计等满 10 秒，自己设了期限，名字里写了原因，没有超预算又不注明原因的。
- [x] 19.4 需用户（已事先同意）：跑 `MOOR_E2E=1 pnpm test:e2e`。同一时间只跑一个端到端测试：开发 VM 上有 P3a 或别的变更在跑，就等它跑完。验证：全部通过。

  发现问题要改代码的，按下面的顺序做：
  1. 改行为前先在 `review.md` 把各种情况列全；
  2. 改代码，单项测试按"改代码时"那一档跑；
  3. 派只读子代理审查这次的改动；
  4. 合回 main 的结果要测过，所以再推送一次等 CI，再跑一次端到端测试。
  - 结果：全量跑了一次，85/89。失败的两个文件查明原因后单独重跑通过：
    - p0-acceptance：测试前提写错了，claude 开着 thinking 时只含 thinking 块的完整消息先于第一条文字增量。按内容块类型改（49f4615），单独跑 3/3。
    - desktop.e2e：宿主机上别的工作区在编译 Rust，Electron 退出慢到分钟级。单独跑 2 次都是 9/9。
    协调会话代用户定：不再重跑全量。见 `review.md`「端到端」。
- [x] 19.5 需用户：真实授权和"退出登录后复制走的凭据还能不能用"的测试，做法照本文件开头「需用户、不能事先同意的事」：
  1. 先提醒用户退出登录可能让开发 VM 原来的登录失效，用户同意后再做；
  2. 在开发 VM 上用 `/tmp/moor-test-<运行编号>-signin` 作为 `claudeConfigDir` 起一个中转端，连到 `startTestManager`；
  3. 用户在后台点"开始授权"，在自己的浏览器里授权，把 code 粘回后台；
  4. 成功后：VM 转为 `ready`，健康信息里 `auth.loggedIn` 为 `true`；
  5. 复制 `.credentials.json` 到另一个临时配置目录，在原处收回这台 VM（会发 `agent.logout`）；
  6. 用复制的那份跑 `claude auth status --json` 和一次 `claude -p --model haiku "reply OK"`，记下结果；
  7. 删掉这两个临时目录。

  验证：
  - 结论写进 design.md 的 Open Questions（改成已回答）和 architecture.md 8.1，单独提交；
  - 两个临时目录都已不存在（`ls` 的输出贴在本任务下面）；
  - 开发 VM 原来的登录：`claude auth status --json` 的 `loggedIn` 仍为 `true`；为 `false` 时请用户重新登录，并记在本任务下面。
  - 结果：用户 2026-12-24 决定不做（原话"真实的 Claude 授权，直接跳过，不做"）。真实授权这条路径（后台发起授权、粘贴 code、退出登录后带走的凭据还能不能用）只用录制和回放测过，没有真实跑过；design.md 的 Open Questions 和 architecture.md 8.1 保持未回答。
- [x] 19.6 收尾说明：向用户报告，内容包括：
  - 完成了哪些功能；
  - 全量测试和端到端测试的结果；
  - 19.5 的结论；
  - 审查记录的位置，`review.md` 里写着"记入收尾报告""待用户决定"的全部条目；
  - 范围外发现的问题；
  - 写提案时自己定下的细节（见 proposal 提交的说明）里，实施中改过的。

  验证：报告已发出，等用户确认。

## Workflow follow-up

- 用户确认后，在分支上归档变更（`/openspec-archive-change`）。
- 用 `git merge --no-ff` 合回 main。合并提交写明：变更名、包含的功能、全量测试和端到端测试的结果、审查记录的位置。
- 合并后删除分支和 worktree，推 main，删掉远端分支。
