## Why

用户 2026-12-25 决定把这套系统从 Moor 改名成 deepsea（显示名 DeepSea）。GitHub 仓库本来就叫 deepsea。现在还没有部署过，没有要迁移的数据，也没有发出去的凭据，这时候把名字改全代价最小；部署之后再改，就要迁移数据目录、作废已发的凭据、重建已有的 VM。

## What Changes

用户定的四件事（2026-12-25）：全部改；显示名写成 DeepSea；不跑端到端测试；实施由协调会话起新会话并盯着，全量测试通过后直接合回 main。

名字按三条规则换：`Moor` → `DeepSea`，`moor` → `deepsea`，`MOOR` → `DEEPSEA`。

- 显示名：使用端的程序名、窗口标题、安装包文件名（`DeepSea-<版本>-win-x64.zip`）、应用 ID（`io.deepsea.client`）、数据目录（`<appData>/DeepSea`）；后台和登录页的标题；命令行客户端的命令名和报错前缀（`deepsea:`）；文档。
- **BREAKING** 环境变量：`MOOR_*` 全部改成 `DEEPSEA_*`（`DEEPSEA_TOKEN`、`DEEPSEA_URL`、`DEEPSEA_CA`、`DEEPSEA_E2E` 等）。
- **BREAKING** 凭据和线上格式：凭据前缀 `moor_at_`、`moor_rt_`、`moor_tk_`、`moor_as_` 改成 `deepsea_*`；后台的 cookie `moor_admin` 改成 `deepsea_admin`，请求头 `X-Moor-Admin` 改成 `X-DeepSea-Admin`；协议里的事件名 `moor_session_state`、`moor_request_settled`、`moor_event_omitted` 改成 `deepsea_*`。日志和审计的脱敏规则跟着新前缀。
- **BREAKING** VM 和 Hyper-V：VM 里的用户（`deepsea`）、目录（`/home/deepsea`、`/opt/deepsea`、`/etc/deepsea`）、服务名（`deepsea-agent.service` 等）；Hyper-V 上的 VM 名（`deepsea-vm-<id>`）、交换机（`deepsea-sw`）、路由 VM（`deepsea-router`）、构建 VM；VM 里用来找管理端的主机名（`deepsea-manager`）；PowerShell 模块（`DeepSeaHyperV.psm1`）。base、router、agent 三层镜像的输入都变了，全部重建。
- 包名 `@moor/*` 改成 `@deepsea/*`；代码里的类名、函数名、变量名；测试资源前缀 `moor-test-` 改成 `deepsea-test-`。
- 不做兼容：旧名字的环境变量、凭据、cookie、请求头一律不认。
- 新增一条守卫：仓库里受版本管理的文件不再出现旧名字，例外写在一张清单里，由测试守着。
- 规则文件：`CLAUDE.md` 的标题、`~/moor-e2e`、`moor-test-` 前缀，`docs/review-and-testing.md` 里的 `MOOR_E2E`、`moor-test-` 前缀跟着改（用户已同意）。

不改的：

- 已归档的变更（`openspec/changes/archive/`）和 git 历史；
- 真实 claude 的录制文件，以及回放它们的测试里和录制内容相同的写法；
- 开发 VM 本身：它的名字 `moor-dev`、里面的用户 `moor`、ssh 别名和密钥（那是一台真实的机器，不在仓库里）；
- 本机的仓库目录名（`claude-ssh`）；
- `.gitleaksignore` 里的指纹（指向历史提交）。

## Capabilities

### New Capabilities

- `product-naming`: 仓库里只用新名字（守卫和例外清单）；旧名字的凭据、环境变量、cookie、请求头不再有效。

### Modified Capabilities

没有用 MODIFIED 增量改的能力。现有 29 份主规格里的名字（约 160 行）直接在主规格上做机械替换，不改任何需求的行为，理由和核对办法见 design.md 决策 6。

## Impact

- 代码：改名前约 4400 行、626 个文件带旧名字（不算归档的变更），分布在 manager、client、packages、agent、scripts、docs、openspec/specs、`.github`。
- 文件改名：`manager/hyperv/` 下的 guest 文件和 `MoorHyperV.psm1`、使用端的图标文件、一个测试夹具，共约 20 个。
- 依赖：`pnpm-lock.yaml` 跟着包名重新生成，不升级任何依赖。
- 镜像：三层镜像重建一次（后台跑，几个小时）。旧镜像缓存不再命中。
- CI：workflow 里的环境变量名跟着改；job 和分片不变。
- 对外：还没有部署，没有要迁移的东西。仓库外面留下的旧名字资源（宿主机上的测试交换机、临时目录、使用端的旧数据目录、开发 VM 上的旧目录）列在 design.md 决策 12，由用户决定删不删。
- 端到端测试不跑（用户决定）。VM 里和 Hyper-V 上的名字改了以后，真实环境里只有"镜像能建出来"这一项验证过，其余留到用户部署时第一次验证。
