## Context

系统原名 Moor，名字用在显示名、包名、环境变量、凭据前缀、协议事件名、VM 里的用户和路径、Hyper-V 上的资源名、测试资源前缀里。改名前的统计（main 1507d74，不算 `openspec/changes/archive/`）：

- 约 4400 行、626 个文件带旧名字，不同的写法约 840 种；
- 按目录：manager 约 1700 行，client 约 1100，packages 约 770，agent 约 400，openspec/specs 约 160，scripts 约 130，docs 约 130；
- 大小写只有三种：`moor`、`Moor`、`MOOR`，没有别的写法；
- 文件名带旧名字的约 20 个，都在 `manager/hyperv/`、`client/build`、`client/src/renderer/img`、`packages/cli/test/e2e/fixtures`；
- 录制和夹具里约 230 行、50 个文件带旧名字，主要是录制时的真实路径（`/home/moor`、`/tmp/moor-spike-…`）和录制时给 claude 的提示词里的标记（`moor-bash-ok`、`moor-perm-ok` 等）；这些词在流式输出里会被切成两段（`…/tmp/moor-sp` 加 `ike-…`）；
- VM 里的用户 `moor` 是 base 镜像安装时建的（`manager/hyperv/autoinstall/user-data`），所以三层镜像的输入都会变。

用户 2026-12-25 的决定：全部改；显示名 DeepSea；不跑端到端；协调会话起实施会话并盯着，全量测试通过后直接合回 main。选"全部改"时题面写明了要重建镜像、要改 `CLAUDE.md` 和 `docs/review-and-testing.md` 里的名字和前缀规则。

还没有部署过：没有在用的管理端数据目录，没有发出去的使用端安装包，没有在跑的 VM。

## Goals / Non-Goals

**Goals:**

- 仓库里的名字一次改全，改完由测试守着，以后不会再混进旧名字。
- 改名不改任何行为：除了名字，协议、校验、脱敏、隔离的逻辑都和改名前一样。
- 4400 行的改动能机械地核对，审查只需要看不是机械替换的那一小部分。
- 三层镜像能用新名字建出来。

**Non-Goals:**

- 不做新旧名字的兼容，不做数据迁移（没有部署过）。
- 不跑端到端测试（用户决定）。
- 不改开发 VM 本身、本机仓库目录名、git 历史、已归档的变更、录制文件。
- 不清理仓库外面留下的旧名字资源（决策 12 列出来，由用户决定）。
- 不重画图标（图标里没有字母，只改文件名）。
- 不升级任何依赖。

## Decisions

### 决策 1：名字怎么换

三条规则，区分大小写，按子串替换：

| 旧 | 新 | 例子 |
|---|---|---|
| `MOOR` | `DEEPSEA` | `MOOR_TOKEN` → `DEEPSEA_TOKEN`，`MOOR-BUILD` → `DEEPSEA-BUILD`，`MOOR_MASK` → `DEEPSEA_MASK` |
| `Moor` | `DeepSea` | 显示名 `Moor` → `DeepSea`，`MoorClient` → `DeepSeaClient`，`launchMoor` → `launchDeepSea`，`X-Moor-Admin` → `X-DeepSea-Admin`，`MoorHyperV.psm1` → `DeepSeaHyperV.psm1`，`New-MoorError` → `New-DeepSeaError` |
| `moor` | `deepsea` | `@moor/protocol` → `@deepsea/protocol`，`moor_at_` → `deepsea_at_`，`moor-test-` → `deepsea-test-`，`/home/moor` → `/home/deepsea`，`moor-agent.service` → `deepsea-agent.service`，`moorSid` → `deepseaSid`，`io.moor.client` → `io.deepsea.client` |

显示给人看的名字一律是 `DeepSea`（窗口标题、程序名、安装包文件名、后台和登录页标题、文档里的产品名）。中文文档里的"Moor"换成"DeepSea"。

用子串替换而不是逐个词列映射表：大小写只有三种，仓库里没有恰好包含 `moor` 的无关单词（查过：`moorland`、`moorback`、`moortest` 都是测试里故意拿旧名字造的词，见决策 9）。

### 决策 2：例外清单

例外只写在一处（扫描库旁边的一张表），扫描、替换、核对三个命令都读它，每条写明原因。按"文件范围加允许的写法"放行：

| 范围 | 放行的写法 | 原因 |
|---|---|---|
| `openspec/changes/archive/**` | 全部 | 已归档的变更是历史记录 |
| 录制文件：`packages/test-kit/recordings/**`、`packages/test-kit/fixtures/transcripts/**`、`packages/test-kit/fixtures/claude-cli/**` | 全部 | 真实 claude 的输出，逐字节不动（决策 7） |
| 回放录制的测试和测试工具（逐个文件列出） | 只放行录制文件里出现过的写法（扫描时从录制文件里现取） | 这些字面量必须和录制内容相同 |
| 任何文件 | `moor-dev` | 开发 VM 的真实名字（决策 8） |
| `docs/dev-vm.md` | 全部 | 记的是那台真实机器的现状：用户 `moor`、`/home/moor`、ssh 密钥名 |
| `.gitleaksignore` | 全部 | 指纹指向历史提交里的路径和行 |
| `openspec/changes/rename-to-deepsea/**`、`openspec/specs/product-naming/**` | 全部 | 这次改名自己的规格要写出旧名字 |
| product-naming 的场景测试、扫描库自己的单元测试 | 全部 | 要拿旧名字当输入 |
| `docs/architecture.md` | 只放行 `Moor` | 留一句"2026-12-25 由 Moor 改名为 DeepSea" |

实施时先确认录制目录里每个子目录都是真实录制：手写的夹具（比如 `manager/test/hyperv-unit/fixtures`、`manager/test/scenarios/vm-provisioning/fixtures` 里期望的配置文本、`packages/cli/test/e2e/fixtures/moor-test-mcp-server.mjs`）不算录制，照常改名。

"回放录制的测试"那一行必须同时满足两个条件才放行：文件在列表里，写法在录制里出现过。清单以外的写法在这些文件里照样报出（规格场景「例外只放行清单里的写法」）。

### 决策 3：不做兼容

旧名字的环境变量、凭据前缀、cookie、请求头、数据目录名都不再认，不留"两个都认"的过渡。原因：没有部署过；"两个都认"会让凭据格式校验和脱敏规则各多一条分支，是多出来的攻击面。

规格 product-naming「旧名字的凭据和环境变量不再有效」的场景守着这一点。

### 决策 4：改名工具

新的测试手段和工具：一个脚本 `scripts/old-name.ts`，库在 `scripts/lib/old-name.ts`，三个命令共用决策 2 的例外表。

- `scan`：列出受版本管理的文件（`git ls-files`）里例外之外的旧名字，每处给文件、行号、写法；`--summary` 按写法汇总。有发现时退出码 1，没有时 0。场景测试直接调库函数。
- `apply [路径...]`：对给出的路径（不给时是全部受管文件）按决策 1 的三条规则替换，跳过例外。只改文本文件；打印每个文件替换了几处和合计。
- `verify <起点>[..<终点>]`：只读。读这个范围的 diff（不给终点时拿工作区和起点比，提交前自查用），逐个文件核对"旧内容按三条规则替换后是否等于新内容"，列出对不上的行（也就是手工改过的行）和被改名的文件。全部对得上时退出码 0，有手工改动时退出码 1 并列出来。

要求：

- 替换用 `split`/`join` 或 `indexOf` 加 `slice`，不用 `String.replace(a, b)`（lessons：替换串里的 `$&` 等会被解释）。
- 只处理 `git ls-files` 列出的文件，不自己遍历目录；二进制文件（含 NUL 字节的）跳过并在 `scan` 里单独列出文件名带旧名字的。
- 按字节读写，保留原来的换行符和文件末尾有没有换行。
- 脚本对拿不准的输入非 0 退出（lessons）；写完用几种错误输入实际跑一遍。

`apply` 和 `verify` 只在这次变更里用，统一审查通过之后删掉（它们的映射要写出旧名字）；`scan` 和例外表留下，由守卫测试用。

为什么写工具而不是逐处 Edit：4400 行、626 个文件，逐处改既慢又容易漏；工具的输出是确定的，`verify` 能把手工改动从机械替换里分出来，审查只看手工的那部分。这是 lessons「确实要脚本批量改文件时」的那种情况，按那条的要求写。

### 决策 5：提交怎么分

1. 工具（决策 4）和它的单元测试。
2. 主规格里的名字（决策 6），`openspec:`，只含 `apply openspec/specs` 的输出。
3. 文件改名：`git mv`，连带改引用这些文件名的路径，不改别的内容。
4. 代码、测试、配置里的名字：一个提交。内容是 `apply` 的输出，加上为了让构建和测试通过必须同时做的手工修改（决策 9、10），手工修改逐条列在提交说明里，`verify` 的输出和它对得上。
5. 文档：`docs/`、README、`THIRD_PARTY_NOTICES` 一个提交；`CLAUDE.md` 和 `docs/review-and-testing.md` 单独一个提交（规则文件，用户已同意）；踩坑记录单独提交。
6. 守卫测试和例外表的最后一版。
7. 审查通过后删掉 `apply` 和 `verify`。

第 4 步不按"环境变量一批、凭据前缀一批"拆成几个提交：拆开以后每一批都要保证中间状态自洽（一个测试文件里常常同时有几类名字，带前缀检查的代码和传进去的字面量分属不同的写法），出错的机会比一次改完多，而每一批提交前都要跑几乎全部测试。一次改完的提交完全可以由工具重放和核对，回退也是整个回退，半改名的中间状态没有用处。

每个提交都要能构建、相关测试能过。第 4 步的相关测试就是宿主机的全部单元和集成测试、界面测试和 Linux 专有测试，各在本机跑一遍（见 tasks.md 第 4 组）。

### 决策 6：主规格直接改，不写 MODIFIED

现有 29 份主规格里约 160 行带旧名字（凭据前缀、事件名、路径、显示名）。这次只换名字，不改任何需求的行为，所以直接在 `openspec/specs/` 上跑 `apply`，不为每条受影响的需求写 MODIFIED 增量。

理由：

- MODIFIED 归档时整条替换需求，要把几十条需求连同全部场景原样抄一遍再换名字，抄错一处就会悄悄改掉需求；
- 直接替换可以机械核对：`verify` 对这个提交的输出必须是"没有手工改动"；
- 场景名里带旧名字的，测试名在第 4 组由同一个工具按同样的规则替换，两边仍然对得上。

这次改名本身的要求（守卫、不认旧名字）写成新能力 product-naming 的 ADDED 需求，走正常的增量和归档。

### 决策 7：录制不动

录制文件逐字节不改。原因：

- 它们是真实 claude 的输出（`docs/review-and-testing.md`：模拟 claude 的输出要从真实 claude 录制，不凭空编）；
- 录制里的词会被流式输出切成两段，按词替换替不干净；
- 录制里的路径是录制那一刻开发 VM 上的真实路径，开发 VM 没有改名（决策 8）。

回放录制的测试里，和录制内容相同的字面量（`moor-bash-ok`、`/tmp/moor-spike-…`、`/home/moor/…` 等）保持不动，在例外表里按文件列出（决策 2）。判断办法：把这个字面量改成新名字后，回放测试因为和录制对不上而失败的，就是这一类。

以后重新录制时，提示词里的标记用新名字，那时再把对应的测试和例外一起改。

### 决策 8：开发 VM 不动

开发 VM 是一台真实的机器：Hyper-V 里的名字和主机名 `moor-dev`，Linux 用户 `moor`（claude 的登录在 `/home/moor` 下），宿主机 ssh 配置里的别名和密钥 `moor-dev`。这些都不在仓库里，改它们要动用户的 ssh 配置和 VM 里的登录，这次不改。

仓库里对应的写法保持不动：`scripts/lib/vm-sync.ts` 的 `VM_HOST`、两个录制脚本里的 `DEV_VM_HOSTNAME`、`docs/dev-vm.md`、规格和测试里拿 `moor-dev` 当"不相干的 VM"举例的地方。

脚本在开发 VM 上建的目录跟着改名（`~/moor-vm/<slug>` → `~/deepsea-vm/<slug>`，`~/moor-e2e` → `~/deepsea-e2e`）：它们由脚本自己建，新名字的目录第一次用时会重新装依赖。`docs/dev-vm.md` 是整个文件放行的，里面提到这些目录的地方手工改。

### 决策 9：靠长度或形状起作用的地方逐个核对

新名字比旧名字长 3 个字符，形状也不同。机械替换之后，下面这些地方逐个看，要手工改的在第 4 组的提交说明里逐条列出：

- **按前缀逐字符写的正则**：`client/src/main/log-redact.ts` 的 `FORMAT_TAIL_RE` 里有 `moor?|mo?` 这样"凭据开头的前几个字符"的写法，机械替换后只会变成 `deepsea?|mo?`，不对。要重写成覆盖 `deepsea_rt_`、`deepsea_tk_` 每一个真前缀（`d`、`de`、…、`deepsea_`、`deepsea_r`、`deepsea_rt`、`deepsea_t`、`deepsea_tk`）的写法。先 grep 同类写法（`mo?`、`moo`、逐字符的前缀表），一次找全。
- **写死的长度**：凭据总长、前缀长度（注释里"前缀 8 个字符加 43 个"现在是 11 加 43）、`MAX_FORMAT_HOLD` 这类按长度留余量的常量、按长度截断或对齐的输出。
- **测试里拿旧名字造的词**：`moorland`（长得像前缀但不是凭据的反例）、`moortest`（8 个字符、不是十六进制的后缀）、`moorback`。替换后要保持原来要测的性质：`moortest` 那一处测的是"8 个字符但不是十六进制"，机械替换成 11 个字符就变成因为长度不对而不匹配，换一个仍然是 8 个字符、非十六进制的词。
- **有长度上限的名字**：Linux 网络接口名（15 个字符）、unix 套接字路径（108 字节）、Windows 路径（临时目录 `deepsea-test-<运行编号>-…` 每层多 3 个字符）、Hyper-V 的 VM 名和交换机名、主机名和 DNS 标签（63）、Linux 用户名（32）、frp 的代理名、cookie 名。grep 出每一类里带名字的地方，确认没有超。
- **排序和比较**：按名字排序后断言顺序的测试、按字典序比较前缀的代码。

找到的每一处都记进 review.md「实施中自己定下的事项」。

### 决策 10：凭据和脱敏

这是安全相关的部分，逐端写清：

- **管理端签发和校验**：四个前缀常量（`AGENT_TOKEN_PREFIX`、`REFRESH_PREFIX`、`TICKET_PREFIX`、`SESSION_PREFIX`）跟着改。改名前只有登录凭据、票据、后台会话三种有格式正则，接入凭据不查格式、直接按哈希查表；这次补上接入凭据的格式正则（`manager/src/vm/lifecycle.ts` 的 `authenticateAgent` 开头，新前缀加 43 个 base64url 字符，首尾锚定，不匹配就不求哈希、不查缓存），四种凭据从此都先过格式检查（第 1 轮统一审查安全审查第 1 条，协调会话代用户定）。校验只认新前缀；旧前缀的凭据在格式检查这一步就不通过，走和"格式不对"相同的路，返回的错误不变，不查库——改名前建的数据目录里登记过的旧前缀接入凭据也一样。配置文件模式（`ConfigDirectory`）的 token 是不带前缀的 `generateToken()`，按配置里的哈希比，不在这条的范围里。
- **管理端审计脱敏**（`manager/src/audit/redact.ts`）：`deepsea_(at|rt|tk|as)_` 加 43 个 base64url 字符换成 `[已打码:deepsea]`；截断文本末尾的 `deepsea_…` 片段同样换掉；提前返回的判断（`text.includes('moor_')`）跟着改。旧前缀不再脱敏（不会再有旧前缀的真凭据）。
- **使用端日志脱敏**（`client/src/main/log-redact.ts`）：格式规则和分片保留规则按新前缀重写（决策 9 第一条）。规格场景「使用端日志按新前缀脱敏，切成两段写也一样」把每一个切分点都测到；对保留规则做变异检查（去掉某一个前缀长度的保留，对应切分点的用例必须失败）。
- **后台**：cookie 名 `deepsea_admin`，请求头 `x-deepsea-admin`，前端 `app.js` 发的头跟着改。
- **命令行**：`DEEPSEA_TOKEN`、`DEEPSEA_URL`、`DEEPSEA_CA`；报错文字里的变量名跟着改；不读旧变量。
- **凭据扫描**：仓库用 gitleaks 默认规则，没有自定义配置。改名后测试里的假凭据换了写法，可能出现新的发现：每次推送前跑 `pnpm scan:secrets`（输出重定向到文件、单独取退出码），有发现先确认是手写假值，再把指纹加进 `.gitleaksignore`（写明为什么是假的，不照抄被误报的原文），单独提交；拿不准就停下报告协调会话。已有的指纹不动。
- **测试资源前缀**：test-kit 清理残留、Hyper-V 脚本里"只碰测试前缀"的检查都跟着改成 `deepsea-test-`。这些检查是防误删的护栏，改名后对"不带 `deepsea-test-` 前缀的拒绝"的已有测试必须仍然通过；旧前缀 `moor-test-` 的资源从此不在测试的清理范围内（决策 12）。

### 决策 11：镜像

三层镜像的输入都变了（base 的 `autoinstall/user-data` 建用户，router 和 agent 的 guest 文件、provision 脚本，agent 还带中转端的包），哈希全变，全部重建一次。这不算端到端测试：只确认镜像能用新名字建出来，不开测试 VM、不消耗订阅额度。P3b 的经验是这一步能查出只有真实构建才暴露的问题。

- 第 4 组机械替换完、还没提交的时候，先把镜像输入目录（`manager/hyperv/autoinstall`、`provision`、`guest`）通读一遍，确认没有要手改的；之后在后台开始建 base 和 router（base 约 30 到 60 分钟）。之后如果又改了这些目录，停掉重建。
- agent 镜像的输入包含中转端的包（agent、protocol 的源码和几个 `package.json`），要等第 4 组提交、这些输入不再变之后再建。
- 构建只碰构建器自己建的构建 VM 和 `.dev\vm-images`。不碰宿主机上别的 VM 和交换机（`moor-dev`、`moor-test-shared-sw`、用户自己的 VM）。
- 镜像没建成功不合回 main：先查原因，是改名引入的就修。
- 合回后把三个新镜像和清单复制到主仓库的 `.dev\vm-images`。旧镜像不删（决策 12）。

工作区的 `.dev\vm-images\downloads` 已经从主仓库复制了 Ubuntu ISO 和 node 包，不用重新下载。

### 决策 12：仓库外面留下的东西

改名后这些旧名字的东西还在，测试和脚本不再管它们。这次都不删，收尾报告里列给用户：

- 宿主机 Hyper-V：测试用的 Private 交换机 `moor-test-shared-sw`（用管理员权限建的）。以后跑端到端要先用管理员身份建 `deepsea-test-shared-sw`。
- 宿主机临时目录里以前留下的 `moor-test-*` 目录：全局准备只清 `deepsea-test-*`。
- 使用端的旧数据目录 `%APPDATA%\Moor`。
- 主仓库 `.dev\vm-images` 里的四个旧镜像（约 23 GB），哈希对不上，不会再用。
- 主仓库的 `.dev\`（开发用的证书和 token）：`dev-init` 生成的 token 是不带前缀的 `generateToken()`，证书的主机名是 `localhost`、`127.0.0.1`，都不含产品名，改名本身不要求重新生成（第 1 轮统一审查安全审查第 3 条更正：原来写的"token 是旧前缀"不对）；合回后照样在主仓库跑一次 `node scripts/dev-init.ts --force`，让主仓库的开发配置是新代码生成的。跑之前先读 `scripts/lib/dev-init.ts`，确认 `--force` 只覆盖它自己生成的文件，不会动 `.dev\vm-images`；会动的话不要跑，报告协调会话。
- 开发 VM 上的 `~/moor-vm/`、`~/moor-e2e/`、`~/moor-recordings-raw/`。

### 决策 13：测试和审查

- 改名不改行为，所以已有测试除了名字不该有别的变化。`verify` 列出的手工改动里，测试文件的每一处都要在 review.md 里写明原因；不许借改名改弱断言、加 skip、删测试、放宽期限。
- 新的场景测试只有 product-naming 的两条需求：「旧名字的凭据和环境变量不再有效」在第 4 组，由子代理在替换之前写好并确认失败（那时旧前缀还是合法的）；「仓库里只用新名字」在第 7 组，写出来时仓库已经改完，改用变异检查证明它会失败（往一个受管文件里加一处旧名字；从例外表去掉一条）。
- 统一审查按 `docs/review-and-testing.md`「审查循环」做。给审查子代理的材料除了完整 diff，还有 `verify` 的输出：机械替换的部分由工具核对，审查的人重点看手工改动、例外表、决策 9 和 10 列出的地方。安全审查除了必查项，逐条核对决策 10。
- 端到端测试不跑（用户 2026-12-25 决定）。端到端测试文件里的名字照样替换，但没有跑过。review.md 里写明没在真实环境验证的：VM 里的用户、目录、服务名，Hyper-V 上的 VM 和交换机名，VM 找管理端的主机名和证书里的名字，使用端安装包的新名字和数据目录，对话整条链路。

## Risks / Trade-offs

- [机械替换改坏了靠长度或形状起作用的代码] → 决策 9 逐类列出要查的地方；使用端日志脱敏的分片规则有专门的场景和变异检查；全部测试在本机和 CI 各跑一遍。
- [例外放得太宽，旧名字从例外里漏回来] → 例外按"文件范围加写法"放行，回放测试只放行录制里出现过的写法；规格有"例外只放行清单里的写法"的反例场景。
- [VM 里和 Hyper-V 上的改名没有端到端验证] → 镜像构建能验证安装、建用户、装服务这一段；开机后的行为（中转端连回管理端、升级、隔离）没有验证，写进 review.md 和收尾报告，留到用户部署时第一次验证。
- [镜像构建几个小时，拖长工期] → base 和 router 在第 4 组中途就开始建，和后面的组并行。
- [本机测试受宿主机负载影响，出现和改名无关的超时] → 超时的文件单独重跑一次用来判断；单独跑通过的记进 review.md，由 CI 判定；CI 上的失败按 `docs/review-and-testing.md` 拿 main 对照。
- [改名后假凭据触发凭据扫描] → 决策 10；每次推送前扫描，退出码不是 0 不推。
- [新名字让某个路径或名字超长，只在 CI 或真实 VM 上暴露] → 第 4 组提交后就推一次分支跑 CI，不等后面的组；真实 VM 上的留到用户部署。

## Migration Plan

没有部署过，不迁移。

开发环境在合回后要做的（由实施会话在收尾时做）：主仓库重新装依赖（包名变了），重新生成 `.dev\`（决策 12），复制新镜像（决策 11）。

回退：整个变更是一个合并提交，`git revert -m 1` 即可回到旧名字；回退后旧镜像缓存仍在主仓库，可以直接用。

## Open Questions

没有。
