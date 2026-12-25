# rename-to-deepsea 审查记录

## 场景对照（8.2）

`pnpm spec:coverage rename-to-deepsea --strict`：合计 12 个场景，对上 12 个，没对上 0 个（「登记过的旧前缀接入凭据」是第 1 轮统一审查后加的）。

| 需求 | 场景 | 测试文件 | 测试名 |
|---|---|---|---|
| 旧名字的凭据和环境变量不再有效 | 旧前缀的接入凭据 | `manager/test/scenarios/product-naming/old-credentials.int.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 旧前缀的接入凭据 |
| 旧名字的凭据和环境变量不再有效 | 登记过的旧前缀接入凭据 | `manager/test/scenarios/product-naming/old-credentials.int.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 登记过的旧前缀接入凭据 |
| 旧名字的凭据和环境变量不再有效 | 旧前缀的登录凭据和票据 | `manager/test/scenarios/product-naming/old-credentials.int.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 旧前缀的登录凭据和票据 |
| 旧名字的凭据和环境变量不再有效 | 旧名字的后台 cookie | `manager/test/scenarios/product-naming/old-admin.int.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 旧名字的后台 cookie |
| 旧名字的凭据和环境变量不再有效 | 旧名字的后台请求头 | `manager/test/scenarios/product-naming/old-admin.int.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 旧名字的后台请求头 |
| 旧名字的凭据和环境变量不再有效 | 只设了旧名字的环境变量 | `packages/cli/test/scenarios/product-naming/old-env.int.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 只设了旧名字的环境变量 |
| 旧名字的凭据和环境变量不再有效 | 审计按新前缀脱敏 | `manager/test/scenarios/product-naming/audit-redact.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 审计按新前缀脱敏 |
| 旧名字的凭据和环境变量不再有效 | 使用端日志按新前缀脱敏，切成两段写也一样 | `client/test/scenarios/product-naming/log-redact.test.ts` | product-naming / 旧名字的凭据和环境变量不再有效 / 使用端日志按新前缀脱敏，切成两段写也一样 |
| 仓库里只用新名字 | 扫描通过 | `scripts/test/scenarios/product-naming/only-new-name.test.ts` | product-naming / 仓库里只用新名字 / 扫描通过 |
| 仓库里只用新名字 | 新加的旧名字会被报出 | `scripts/test/scenarios/product-naming/only-new-name.test.ts` | product-naming / 仓库里只用新名字 / 新加的旧名字会被报出 |
| 仓库里只用新名字 | 例外只放行清单里的写法 | `scripts/test/scenarios/product-naming/only-new-name.test.ts` | product-naming / 仓库里只用新名字 / 例外只放行清单里的写法 |
| 仓库里只用新名字 | 开发 VM 的名字 | `scripts/test/scenarios/product-naming/only-new-name.test.ts` | product-naming / 仓库里只用新名字 / 开发 VM 的名字 |

## 实施中自己定下的事项

- 第 1 组：录制目录（`packages/test-kit/recordings/` 等三处）照 design 决策 2 整个放行；其中 `README.md`（录制目录和 `faults/` 下的说明）是手写的，不算"录制里出现过的写法"的来源，`faults/*.json` 是在真实录制上改出来的故障录制，算来源。
- 第 1 组：例外表里 `docs/architecture.md` 不按"只放行 `Moor` 这个写法"做，而是只放行落在"由 Moor 改名为 DeepSea"这句话里的那一处：按写法放行会让 `apply` 把这份文档里所有的显示名都留成旧名字。
- 第 1 组：写法（扫描报出的"这一处的写法"）取旧名字向两边扩到字母、数字、`_`、`-` 为止；判断"录制里出现过"时用宽写法（再算上 `.`、`/`、`~`），看它是不是录制数据里的子串，免得 `@moor/protocol` 这类写法因为录制里有 `/home/moor` 的 `moor` 而被放行。（第 1 轮统一审查后改掉了：回放测试的例外改成逐个文件列出录制里的完整短语，见「统一审查第 1 轮」。）
- 第 1 组：`verify` 里按规则改的文件名只报出来、不算手工改动（第 3 组的提交全是改名）；新增、删除的文件和不按规则的改名算手工改动。

## 第 2 组里被替换的需求名和场景名（第 4 组核对测试名）

- Scenario：中转端按 moor-manager 校验证书 → 中转端按 deepsea-manager 校验证书
- Requirement：moor 用户和登录方式 → deepsea 用户和登录方式
- Scenario：以 moor 运行 → 以 deepsea 运行

## 本机因为宿主机负载没通过、交给 CI 判定的测试

- 第 3 组（2026-12-25 16:16–16:40）：`client/test/ui/markdown-images.ui.test.ts`、`smoke.ui.test.ts` 本机超时（Electron 起来了，窗口 10 秒内没出现）。宿主机上别的工作区在编译 Rust（15 个 rustc、12 个 cargo，CPU 七成以上）。对照：把图标临时恢复成旧名字（`main.js` 那一行和 `moor-icon.png`），smoke 3 次里过 1 次、挂 2 次；改名后挂 3 次。两边都会挂，不是改名引起的。界面测试由 CI 判定。

## 第 4 组：决策 9、10 逐类核对

**按前缀逐字符写的正则**（grep `mo?`、`moo`、`moor?`、`moor_(`、`moor_[` 等）：只有 `client/src/main/log-redact.ts` 的 `FORMAT_TAIL_RE` 一处。重写成按前缀表算：末尾是完整前缀加 base64url 字符，或者是 `deepsea_rt_`、`deepsea_tk_` 某一个的开头 1 到 10 个字符（`d`、`de`、…、`deepsea_`、`deepsea_r`、`deepsea_rt`、`deepsea_t`、`deepsea_tk`）。机械替换后的 `deepsea?|mo?` 会漏掉 `dee`、`deep`、`deeps`、`deepse` 这几种切法。

**写死的长度**：
- `log-redact.ts` 注释"前缀 8 个字符加 43 个"改成 11 加 43；`MAX_FORMAT_HOLD = 128` 大于 54，不改。
- 管理端四个格式正则（`REFRESH_PATTERN`、`TICKET_PATTERN`、会话的 `TOKEN_PATTERN`、审计的 `DEEPSEA_TOKEN_PATTERN`）是"前缀加 `{43}`"，前缀跟着换，长度不受影响；接入凭据当时按哈希查库，没有格式正则（第 1 轮统一审查后补上了，见「统一审查第 1 轮」安全 1）。
- 外泄检测 `STREAM_TAIL_BYTES = 255` 大于凭据长度 54，不改。
- 审计截断尾巴 `/deepsea_[A-Za-z0-9_-]*$/` 和提前返回的 `includes('deepsea_')` 是机械替换的结果，行为和改名前一样（末尾只剩前缀的一部分时不换，那里没有凭据内容）。
- 镜像输入哈希取 16 位，构建 VM 名 `deepsea-build-<16 位>-router` 37 个字符，命名管道 `deepsea-build-<VM 名>` 去掉 `deepsea-` 后 43 个字符，在 `PIPE_NAME_PATTERN` 的 80 以内。

**拿旧名字造的词**：
- `manager/test/backup-prune.test.ts` 的 `moortest`：测的是"8 个字符但不是十六进制的后缀"，机械替换成 `deepseatest`（11 个字符）会变成因为长度不对而不匹配，手工改成 `deeptest`（8 个字符，`p`、`t`、`s` 不是十六进制）。
- `client/test/log-redact.test.ts` 的 `moorland` → `deepsealand`：仍是"含名字但不是凭据"的反例，不改。
- `client/test/e2e/desktop.e2e.test.ts` 的 `moorback` → `deepseaback`：只是让 claude 回的一个词，不改。

**有长度上限的名字**：Hyper-V VM 名（`deepsea-vm-<12 位>` 22 个字符，规则上限 63）、Linux 用户名 `deepsea`、主机名 `deepsea-manager`、`deepsea-build`、nftables 表名 `deepsea`、frp 代理名 `deepsea-client`、cookie 名 `deepsea_admin` 都没超。路由 VM 网卡 MAC 由 `deepsea-router:<名字>` 的哈希算出，值变了，测试都是调函数算的，不写死。临时目录每层多 3 个字符，留给测试运行暴露。

**凭据和脱敏（决策 10）**：四个前缀常量、四个格式正则、审计打码 `[已打码:deepsea]`、后台 cookie 和 `x-deepsea-admin`、后台 `app.js` 发的头、命令行的 `DEEPSEA_TOKEN`/`DEEPSEA_URL`/`DEEPSEA_CA` 都是机械替换，替换后不再认旧名字（没有"两个都认"的分支）。测试资源前缀 `deepsea-test-` 的护栏同样是机械替换。

**`.dev\` 重新生成**：读过 `scripts/lib/dev-init.ts`，`--force` 只删掉再新建它自己的 7 个文件（`ca.crt`、`ca.key`、`server.crt`、`server.key`、`agent.token`、`client.token`、`manager.json`），不碰 `.dev\vm-images`。已在工作区跑过。

**lockfile**：apply 之后 `pnpm install`（不带 `--frozen-lockfile`）没有再改 `pnpm-lock.yaml`，diff 只有 6 处 `@moor/*` → `@deepsea/*`，没有版本变化。

**测试运行暴露的、上面漏掉的两类**（第 4 组跑测试时发现）：
- 拿名字截出来的定长弱密码：`'moor-te'`（7 个字符，比密码下限 8 少 1）被换成 `'deepsea-te'`（10 个字符），弱密码变成合规密码，测"密码太短回 400"的 6 个文件全部拿到 201/204。改成 `'deepsea'`（7 个字符）：`manager/test/data-dir.int.test.ts`、`admin-console/admins.int`、`admin-console/init.int`、`sub-accounts/accounts.int`、`admin-actions.int`、`password.int`。
- 排序后比较的列表：`data-dir.int.test.ts` 的 `sans()` 把证书 SAN 排序后比，`DNS:moor…` 排在 `DNS:localhost` 后面，`DNS:deepsea…` 排到前面。期望值按新顺序重排（两处），内容不变。
- 另派了一个只读子代理按"替换后长度变了、代码依赖长度"逐块查 apply 的 diff，结果见下。

## 第 4 组：回放录制的测试里改回旧写法的字面量（决策 7）

录制里出现过的、测试拿来和录制比对的值保持录制时的旧写法，等以后重新录制时再一起换：
- `packages/test-kit/src/redact.ts` 的脱敏假值 `AUTH_STATUS_PLACEHOLDERS`（`moor-test@example.invalid`、`Moor Test Org`）和 `SIGN_IN_LINK_QUERY`（`moor-test-query`）：录制里写的就是这几个值，`findSecrets` 只放过和它们完全相同的串。用它们断言的测试跟着保持旧值：`recordings.test`、`redact.test`、`cli-replay.test`、`scripts/redact-recording.test`、`agent/test/scenarios/claude-sign-in/derived-recordings.ts`、`vm-health/health.int`、`agent-connection/mgr-methods.int`、manager 的 `vm-health/admin-only.int`、`claude-sign-in/duplicate.int`。
- 录制的连接器名 `claude.ai Moor Test Docs` 和插件前缀 `plugin:moor-test:`：`recordings.test` 的假名单、`cli-replay.test`、`agent/test/health-parts.test`（用录制的那一处）、agent 的 `vm-health/connectors.int`。手写的健康信息里的连接器名（manager `vm-health/*`、`protocol` 的 `p2.test`）不回放录制，用新名字。
- 会话录制里的命令和输出：`moor-perm-dir`、`moor-perm-ok`（`session-approval/request-answer.int`、`settle.int`）、`moor-bash-ok`（`agent-session/list-permissions.int`）、`moor-no-such-model`（`agent/test/sessions.int`）。
- 命令行录制里的 MCP 名 `moor-mcp`（`client/test/scenarios/desktop-client/caps-fixtures.ts` 的 `MCP_NAME` 和 `caps-cli.int` 里描述录制形态的两处注释）。规格 desktop-client 的场景里示例名写的是 `deepsea-mcp`（第 2 组机械替换），测试用录制里的名字；示例名不是要求的一部分，不改规格。`MCP_SECRET` 在录制里已脱敏成 `redacted`，用新名字。
- 写进 stdin 的 code（`moor-test-AbCd#EfGh` 等）：回放对 `in` 行只要求有一行，任意文本都能匹配，用新名字。
- 判断办法：测试失败、且失败值正是录制里的旧写法的，改回；没有失败的不改。护栏的 `recorded` 例外列这些文件（第 7 组定稿）。

## 本机因为宿主机负载没通过、交给 CI 判定的测试（第 4 组）

- `agent/test/scenarios/agent-files/ops.int.test.ts`「条目太多：10001 个文件」：`afterEach` 删 10001 个文件超过 10 秒。对照：在 main（1507d74）上交替跑同一用例，分支 2 次都挂、main 2 次里挂 1 次，和改名无关。
- manager 的登录类用例（`sub-accounts/lockout`、`refresh`、`ticket-api`、`password` 等）并发跑时一批 5 秒超时，单并发重跑全部通过。当时宿主机别的工作区的 rustc/cargo 占约 5 GB 内存，空闲内存 3–8 GB。
- agent 的 `connection.int`「连续发出远超上限总量的事件不会断开」、`main.int`（启动、退出码 2）、`agent-connection/tls.int`（退避间隔）：单并发重跑仍有失败；拿 main 交替跑同样三个文件，main 也挂（main 挂 3 个、分支挂 2 个），和改名无关。
- `client/test/scenarios/desktop-client/caps-cli.int`：并发跑时一个用例超时，残留的 `mcp remove` 调用串进下一个用例。单并发对照：main 挂 4 个、分支全过。

## 第 4 组测试结果（2026-12-25）

- `test:host` 按目录分批跑（`--maxWorkers` 2 到 3，每批不超过 10 分钟）：agent、packages、scripts、client、manager 全部跑过。剩下的失败都是上一节列的负载超时，已经单独重跑过或拿 main 对照过。
- `test:ui`：完整跑一遍，39 个文件 151 个用例全过（19:00–19:25，和镜像构建同时跑）。
- `test:vm`：34 个文件 170 个用例全过。
- 4.2 的 7 个场景测试全过；`spec:coverage rename-to-deepsea 4`：7 个场景都对上。
- `log-redact.ts` 变异检查：跳过前缀开头 3 到 6 个字符（`dee`…`deepse`）的保留后，`product-naming/log-redact.test` 和 `client/test/log-redact.test` 的切分点用例都失败；恢复后 `git diff` 确认还原，重跑通过。
- 护栏 `recorded` 例外改成整词判定（录制里只是子串的写法不放行），补了单元测试并做了变异检查（换回子串判定，新用例失败）。收紧后抓到 `redact.test.ts` 的反例 `xmoor-test`，按写法单独放行。
- `verify` 修了一个误报：`.gitattributes` 里 `*.ps1 eol=crlf` 的文件在工作区是 CRLF、提交里是 LF，以前整文件都报成手工改动。提交里没有 `\r` 时，工作区的 CRLF 按 LF 比，并补了单元测试。

## 镜像构建（5.1）中途的两次失败

- 17:01 第一次：后台命令被 Claude Code 在内存紧张时停掉。构建 VM 卡在 Starting；按路径核对在工作区 `.dev\vm-images\work` 下以后，用 Stop-VM、Remove-VM 删掉。
- 18:02 第二次（改用独立进程启动，不挂在会话的后台 shell 上）：开机 60 秒第一次往控制台输入 `yes` 时，`TypeKey` 返回 32775（当前状态不允许这个操作），构建立即失败。当时宿主机在跑界面测试，别的工作区在编译 Rust。改名没有碰到启动相关的文件。
- 19:14 第三次：过了这个时间点，没有出错。
- 留给用户：构建器在回答 autoinstall 时，只要有一次按键失败就放弃整个构建。宿主机负载高、开机慢的时候，第一次输入可能正好赶上键盘还没就绪。可以考虑把这段时间里的 32775 当成"下一轮再试"。这是 p3a 以来就有的行为，不在这次改名的范围里，这次没有改。

## 端到端没跑：没在真实环境验证的（8.1）

用户 2026-12-25 决定这次不写、不跑端到端测试。端到端测试文件里的名字照样替换了，但没有运行过。下面这些只有单元、集成测试和镜像构建覆盖，还没在真实环境跑过，留到用户第一次部署时验证：

- VM 里的用户、目录、服务名：用户 `deepsea`、`/home/deepsea`、`/opt/deepsea/agent-<版本>`、`/var/lib/deepsea`，以及 `deepsea-agent.service`、`deepsea-claude-update.timer`、`deepsea-agent-upgrade`。镜像构建只验证到"装进去了"（第 5 组），开机后中转端以 `deepsea` 运行、连回管理端、在线升级都没有跑过。
- 路由 VM：`deepsea-router.service`、`deepsea-router-gateway`、nftables 表 `deepsea`、dnsmasq 配置 `deepsea.conf`。构建验证到装好；按 VLAN 转发和隔离没有跑过。
- Hyper-V 上的 VM 和交换机名：`deepsea-vm-<12 位>`、`deepsea-sw`、`deepsea-router`；测试用的 `deepsea-test-shared-sw` 还没有建（要用管理员身份建，见下一节）。
- VM 找管理端的主机名 `deepsea-manager`、中转端入口证书 SAN 里的 `deepsea-manager`：单元测试和集成测试覆盖到了，真实 VM 里的解析和校验没有跑过。
- 使用端安装包的新名字（`DeepSea` 便携版 zip、`io.deepsea.client`）和数据目录 `%APPDATA%\DeepSea`：界面测试在临时数据目录里跑过，安装包没有在一台干净的机器上解开运行过。
- 对话整条链路（使用端 → 管理端 → 中转端 → claude，用新前缀的凭据和票据）：集成测试用模拟的 claude 跑过，真实的 VM 和 claude 没有跑过。

## 仓库外面留下的旧名字资源（决策 12，留给用户决定）

这次都不删：
- 宿主机 Hyper-V 上测试用的 Private 交换机 `moor-test-shared-sw`。以后跑端到端前，要先用管理员身份跑 `manager\hyperv\install-network-admin.ps1` 建 `deepsea-test-shared-sw`。
- 宿主机临时目录里以前留下的 `moor-test-*` 目录：全局准备现在只清 `deepsea-test-*`。
- 使用端的旧数据目录 `%APPDATA%\Moor`（如果装过）。
- 主仓库 `.dev\vm-images` 里的四个旧镜像（base-758e2d6f86210d05、router-cd82205d7cccf453、agent-a8604109e4b20494、agent-20420acda01f1a9d，约 23 GB），哈希对不上，不会再用。
- 开发 VM `moor-dev` 上的 `~/moor-vm/`、`~/moor-e2e/`、`~/moor-recordings-raw/`。这次 `test:vm` 已经新建了 `~/deepsea-vm/<slug>`。
- 主仓库的 `.dev\` 在合回后由 8.8 重新生成，不留旧前缀的 token。

## CI（4.7）

- 第 4 组提交后第一次推分支（ceb5b4a，包含 .gitleaksignore 的新指纹）：运行 51769691363，8 个 job 全部成功（linux、host 1–3、ui 1–2、typecheck、secrets）。本机因为负载超时的那些用例在 CI 上都通过了。

## 第 7 组：守卫

- 场景测试 `scripts/test/scenarios/product-naming/only-new-name.test.ts`（子代理写的），四个场景。源码里不写旧名字的字面量，用 `OLD` 拼出来，所以不用进例外表。「扫描通过」读全部受管文件，单独设 30 秒超时，注释写明了原因（本机约 0.4 秒）。
- 例外表定稿（7.2）：逐条去掉再扫，每条都会多出命中，只有 `openspec/specs/product-naming/` 例外。它要等 8.6 归档、规格合进 `openspec/specs/product-naming/spec.md` 以后才用得上，所以保留，并在原因里写明。"回放录制的测试"的 19 个文件逐个去掉后都会多出命中，说明每个都确实有和录制相同的字面量。
- 变异检查（7.3），每次做完都用 `git diff` 确认已还原：
  1. 往 `agent/src/config.ts` 加一行旧名字：「扫描通过」失败；
  2. 去掉"任何文件里的 `moor-dev`"那一条：「扫描通过」和「开发 VM 的名字」失败；
  3. 给"回放录制的测试"列表里的第一个文件加一条整个文件放行：「例外只放行清单里的写法」失败。
- `spec:coverage rename-to-deepsea 7`：4 个场景都对上；`pnpm check` 带上守卫测试和例外表通过。

## 第 5 组：镜像

三个镜像都建好了，在工作区 `.dev\vm-images`，构建日志里没有失败的步骤：
- base `5b75eb1e63c2d97b`（19:14–19:22，第三次构建；前两次失败见上面「镜像构建（5.1）中途的两次失败」）；
- router `95cd264770d37d75`（19:22–19:24）；
- agent `fff8dc6bd73bc598`（19:26–19:35，在第 4 组提交 5c2b9a0 之后）。清单里的输入是 `guest/agent/deepsea-agent.service`、`deepsea-claude-update.timer`、`deepsea-agent-upgrade` 等新名字。构建脚本（`set -e`）一路跑到 `DEEPSEA-BUILD done`，`useradd ... deepsea`、`/opt/deepsea`、`/var/lib/deepsea`、`systemctl enable deepsea-agent.service deepsea-claude-update.timer` 都执行成功；claude 2.1.352、node v24.24.0。

## 统一审查第 1 轮（8.3）

四个只读子代理：功能审查按模块分三路（manager；agent、packages 和根配置；client、scripts、docs、CLAUDE.md 和 openspec），另加一路安全审查。材料是 `git diff -M c556508..HEAD` 按模块拆开的补丁、`pnpm old-name verify` 的输出、本变更的规格和设计，以及上面的场景对照表。

采纳的（每条单独提交）：

| 来源 | 意见 | 处理 | 提交 |
|---|---|---|---|
| 功能（client、scripts、文档）1 | 回放测试的例外按"宽写法在录制里作为整词出现过"放行太宽：录制里有光秃的 `Moor`、`moor`，流式残片 `moor-`、`moor-b`，以及 `moor-test@`，19 个文件里再写回这些写法守卫都不报 | 改成逐个文件列出录制里的完整短语（假邮箱、假组织名、连接器名、命令输出、MCP 名），旧名字要落在列出的短语里、短语在录制里出现过；补反例单元测试和守卫用例 | 735e17f |
| 功能（client、scripts、文档）4 | `anywhere`（`moor-dev`）不看前一个字符，`xmoor-dev` 也放行 | 内容和文件名扫描都要求前一个字符不是字母、数字、`_`、`-`；补反例 | f48394e |
| 功能（agent、packages、根配置）1 | `session-control/controls.int` 的否定断言 `not.toContain('deepsea-no-such-model')` 比的是录制里没有的串，恒真（第 4 组按"测试失败才改回"找录制写法，否定断言不会失败） | 改回录制里的模型名；按"否定断言里的新名字在录制里有对应旧写法"扫了全仓库，其余 4 处是测试自己写的输入 | 5f773e9 |
| 功能（manager）1 | `gateway-routing/p2-logs.int` 的假票据主体含名字，改名后变成 46 个字符，在格式检查就被拒，不再走"格式对、查不到" | 主体截回 43 个字符，加格式和长度的前提断言 | 142ee07 |
| 功能（client、scripts、文档）2 | `client/test/log-redact.test` "末尾是 m、mo 时暂留"改名后不再暂留，测不到原来的路径 | 改成 `deeps` + `ide…`，断言确实暂留 | a4ca283 |
| 功能（client、scripts、文档）3 | 守卫不看非 UTF-8 文件（UTF-16 的 .ps1 混进来不报） | 「扫描通过」断言被当成二进制的只能是 .png、.ico、.icns | e2cb89f |
| 安全 1 | 中转端接入凭据从来没有格式检查，改名前数据目录里登记过的 `moor_at_` 凭据新代码仍接受，和规格 MUST NOT、决策 10 不符 | 协调会话代用户定选 (a)（理由：决策 10 和规格写的本来就是"格式检查这一步就不通过"，补上第四个格式正则是把代码做成已定的设计，只会更严，合法签发的凭据不受影响；(b) 只改设计文字要靠"没有旧数据目录"这个仓库外的前提，MUST NOT 没有测试守着）。先改 design.md 决策 10、规格加场景「登记过的旧前缀接入凭据」，再加场景测试（先因未实现失败）和 `authenticateAgent` 开头的格式检查；`vm-lifecycle.test` 里手写的 `deepsea_at_nope` 换成格式对的输入，断言不变。改行为，第 2 轮复审带上 | e130d32、76f73eb |
| 安全 2 | 规格要拒绝 `moor_as_`，没有测试 | 后台 cookie 场景补"旧前缀的会话凭据放在新 cookie 里" | 1f43e74 |
| 功能（agent、packages、根配置）2 | cli-client 两处注释把录制里的旧写法写成了新名字 | 改成"旧产品名开头的 …"的说法 | a2a0375 |
| 安全 3（第二点） | 决策 12 说主仓库 `.dev` 的 token 是旧前缀，实际不带前缀 | 更正 design.md | 15eb85e |

不采纳的：

- 功能（client、scripts、文档）5：`log-redact.ts` 末尾的 base64url 串以完整前缀开头、长于 `MAX_FORMAT_HOLD` 时不再检查末尾的半截前缀。改名前就是这个结构，不是改名引入的；触发要凭据前面紧贴一段 74 个字符以上、以完整前缀开头的串，再紧接着下一次写入真凭据的剩余部分。不在这个变更的范围里。
- 功能（manager）2：`hyperv-provider/reconcile.int` 里 `moor-dev`（按决策 8 保留旧名字）不再是"带 VM 名前缀、但不是 `<前缀>vm-`"的边界。这个边界还有 `deepsea-router` 守着，覆盖没丢。
- 安全 3（第一点）：`caps-cli.int` 测试名写 `deepsea-mcp`、实际值是录制里的 `moor-mcp`。测试名照的是 desktop-client 规格的场景原文（规格里写的是 `deepsea-mcp`），spec:coverage 按测试名对场景；值保持录制写法是决策 7，第 4 组「回放录制的测试里改回旧写法的字面量」已说明。`caps-fixtures.ts:41` 的注释同样引的是规格原文。

## 统一审查第 2 轮（8.3）

两个只读子代理（功能、安全），审第 1 轮之后的修改（`git diff -M e6b38f1..HEAD`）。

安全审查：没有改行为的意见。
- 采纳（只补测试）1、2：后台会话、记住登录都存在数据库里，原来的旧前缀用例按哈希本来就查不到，放宽格式正则时守不住。照「登记过的旧前缀接入凭据」的写法，往数据库登记旧前缀、新前缀各一个（新前缀作正对照），断言旧前缀的和格式不对时相同。变异检查（两个正则放宽成也认旧前缀）各自失败。提交 dfca92c。
- 备案（可不改）3：改名前建的 VM 从此连不上，管理端没有换发接入凭据的路径。这是拒绝方向的失效，决策 10 已接受；产品没部署过。

功能审查：
- 采纳（只补测试）1：76f73eb 加格式检查后，`gateway-routing/p2-logs.int` 的假接入凭据（主体 51 个字符）停在格式检查，走不到"查缓存、查不到"。照 142ee07 截成 43 个字符，加前提断言。提交 4c99120。
- 采纳 2：同安全审查第 1 条，已在 dfca92c 处理。
- 采纳（排版）3：`old-name.test` 漏掉的换行和空行（Edit 的替换文本以换行结尾被吞掉）。提交 f3c73d4。
- 不采纳 4：新场景里再断言 vm-a、vm-b 重启后状态相同。两台的建法完全相同（同一个 `createVm`，只差登记的凭据），正对照已经能说明被拒是因为前缀；审查自己也写了"实际已经成立"。
- 第 1 轮不采纳的三条，审查认为理由都站得住。

本轮有采纳的意见（都只补测试、改排版，不改行为），按 8.3 再审一轮。

## 统一审查第 3 轮（8.3）

一个只读子代理（功能和安全一起），审 dfca92c、4c99120、f3c73d4。没有采纳的意见，审查循环结束。
- 不采纳（可不改）：`old-admin.int` 新断言只比状态码和响应体、没比响应头。同一文件原有的旧前缀断言也只比响应体，风格一致；会话放宽正则时状态码已经会变成 200。
- 不采纳（可不改）：`p2-logs.int` 从外部分不出"格式不对"和"查不到"（两者记的原因相同）。这是设计上故意不区分的，前提断言已经守着输入的形状，和已有的 `WRONG_TK_PREFIXED` 一样。

## 8.5：镜像仍然有效

8.4 之后按当前代码重算镜像输入的哈希（调 `buildImages`，给一个一调就抛错的阶段执行器，只核对不构建）：agent `fff8dc6bd73bc598`、router `95cd264770d37d75` 都命中工作区 `.dev\vm-images` 的缓存；agent 的哈希包含 base 的全部输入，base `5b75eb1e63c2d97b` 也没变。5c2b9a0 之后的提交没有改到镜像输入（中转端包的文件、`manager/hyperv/` 下的文件）。

## `verify` 列出的手工改动和原因（8.6）

`pnpm old-name verify c556508..HEAD` 在 8.3 开始时（e6b38f1）列出 69 项，逐项对上原因如下。8.3 之后的修改各自的原因见三轮统一审查和提交说明；`verify` 本身在 8.4 删掉了。

- **改名的文件（13 个）和"删除 + 新增"的 5 个小文件**：按三条规则改名，git 把 5 个小文件（`guest/agent/` 的 `.sh`、`.service`、`needrestart-*.conf`，`guest/router/` 的 gateway `.service`）认成删除加新增；按规则替换后和新文件逐字节相同（第 1 轮功能审查 manager 一路核对过）。`verify` 只报改名、不算手工改动（「实施中自己定下的事项」第 1 组）。
- **新增文件**：旧名字工具和守卫（第 1、7 组）、product-naming 的场景测试（第 4、7 组）、本文件。
- **`client/src/main/log-redact.ts`**：按前缀逐字符写的正则重写成按前缀表算（「第 4 组：决策 9、10 逐类核对」）。
- **长度、排序相关的测试**：`audit-recorder.test`、`backup-prune.test`、`data-dir.int`、`hyperv/resources.test`、`hyperv-unit/guest-files.test`、`hyperv-unit/image.test`、`hyperv-unit/router-config.test`、`audit-log/no-secrets.int`、`audit-log/redact.int`、`gateway-routing/p2-logs.int`、`sub-accounts/handshake.int`、`packages/cli/.../download.int`（注释）：新名字长 3 个字符、`d` 排在 `l` 前面，见「第 4 组：决策 9、10 逐类核对」的长度、拿旧名字造的词、"测试运行暴露的两类"和子代理逐块核对的结果。
- **弱密码**：`admin-console/admins.int`、`admin-console/init.int`、`sub-accounts/accounts.int`、`sub-accounts/admin-actions.int`、`sub-accounts/password.int`（以及 `data-dir.int`）：`'moor-te'` 机械替换后变成合规密码，改成 7 个字符的 `'deepsea'`，边界值 `deepsea1` 带长度断言（同上一节）。
- **回放录制的测试**：`agent/test/health-parts.test`、`agent-connection/mgr-methods.int`、`agent/test/sessions.int`、`caps-cli.int`、`caps-fixtures.ts`、`links.ui.test`、`vm-health/admin-only.int`、`test-kit/src/redact.ts`、`test-kit/test/cli-replay.test`、`test-kit/test/redact.test`：和录制相同的字面量保持旧写法（「第 4 组：回放录制的测试里改回旧写法的字面量」）；其中 `verify` 也会列出已换成新名字的行，因为按例外 `apply` 会保留旧写法，这类行不是手工改动。
- **文档**：`docs/architecture.md`（产品名那一行写明改名）、`docs/dev-vm.md`（决策 8，只改脚本建的目录）、`docs/lessons.md` 和 `lessons-summary.md`（第 6 组新加的三条踩坑记录）、`tasks.md`（勾选）。
- **`.gitleaksignore`**：给改名后的假凭据加了一条指纹（ceb5b4a），原有指纹不动。
- **`package.json`**：加 `old-name` 脚本（第 1 组）。

## 关机前的状态（2026-12-25 20:50 前后）

用户要关机，协调会话让停在安全的地方。

- 做到哪一步：8.1–8.5 完成；8.6 的 review.md 已补全（104b90e，tasks.md 里 8.6 已勾），**归档还没做**（还没移动任何文件，`openspec/changes/rename-to-deepsea/` 原样在）。8.7、8.8 没开始，没有推送过 8.3 之后的提交（分支上最后一次推送和 CI 是 ceb5b4a，运行 51769691363）。
- 最后一个提交：104b90e（本节是它之后单独的一个提交）。
- 工作区：除本节外没有没改完的文件，`git status` 干净。
- 后台进程：没有自己启动的测试、构建 VM 或 ci:wait 在跑；`.dev\vm-images\work` 下没有构建 VM 的残留。
- 开机后接着做：
  1. 8.6 的归档：`openspec/specs/product-naming/spec.md` 是新能力，增量只有 ADDED，按 openspec-archive-change 同步规格（新建主规格）后移到 `openspec/changes/archive/2026-12-25-rename-to-deepsea`（日期按开机当天会变，tasks 不要求固定日期）；归档后删掉例外表里变更目录那条（`openspec/changes/rename-to-deepsea/`），`pnpm old-name scan` 退出码 0，提交。注意本节的日期 12-25 和归档目录名可能不一致，不影响。
  2. 8.7：merge 最新的 main，`pnpm scan:secrets` 输出到文件、单独取退出码，0 才推送，`pnpm ci:wait`。
  3. 8.8：合回、清理、主仓库同步，发 worker_done。

## 归档（8.6 后半，2026-12-25 重启后接手的会话）

- 增量规格只有 ADDED，按 openspec-archive-change 内联合并：新建 `openspec/specs/product-naming/spec.md`，两条需求和全部场景逐字照搬（和增量比过）。增量里没有 `## Purpose`，`openspec archive` 会填 TBD；主规格里别的 29 份都有 Purpose，这里照 proposal.md「Capabilities」那一句写了一段，不改任何要求。`openspec validate --specs` 30 份全部通过。
- 场景测试文件头的「依据：openspec/changes/rename-to-deepsea/specs/…」归档后路径失效，照以前几次归档的做法不改（只是注释）。
- 归档时 tasks 是 30/32：8.7（推送和 CI）、8.8（合回和清理）按 tasks.md 的顺序本来就排在归档之后。

## 推送和 CI（8.7）

- bf8bf45：归档后从例外表删掉变更目录那一条。验证：`openspec/changes/` 下只剩 `archive`，`pnpm old-name scan` 0 处，`pnpm check`（例外表和两个守卫测试）19 passed，`tsc --noEmit -p .` 通过。
- 这个 worktree 里 `npx tsc` 解析到了错误的路径（`C:\Users\12953\Desktop\typescript\bin\tsc`，找不到模块），和代码无关；改用 `node node_modules/typescript/bin/tsc --noEmit -p .`，和 `pnpm check` 里的类型检查是同一条命令，都通过。
- merge main：Already up to date（main 仍是 1507d74）。
- `pnpm scan:secrets` 退出码 0（没有发现）后推送 `change/rename-to-deepsea`（ceb5b4a..bf8bf45）。
- CI 运行 51781535850（bf8bf45）：8 个 job 全部成功。
- 之后的 8.7、8.8 勾选和本节只改 tasks.md、review.md，不再单独推分支，随合并提交由 main 的 CI 再跑一遍。
