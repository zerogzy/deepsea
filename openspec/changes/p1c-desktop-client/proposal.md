# Proposal

## Why

P0 到 P1b 做完了中转端、网关和命令行客户端，但子账号要用的是桌面应用。P1c 以 claude-remote 为壳做出 Moor 桌面使用端，让原有的聊天、上传下载、审批提问、切模型都经网关连到 VM 里的中转端。

claude-remote 有几样功能中转端还不支持：附加系统提示、按对话禁用 Skill 和 MCP、分叉、思考摘要、停止时一并停掉后台任务、重开应用后接回进行中的对话。所以中转端要一起补上。

实测还发现中转端有两个 bug，也在这次修：
- 一轮进行中再发消息，轮次计数会卡在"运行中"，会话永远不会被回收；
- 中转端从 P0 起一直没有用 Claude Code 的默认系统提示。

## What Changes

- 导入 claude-remote（9a6ab65，MIT）的桌面应用部分到 `client/`：第一个提交原样导入，之后小步改。
  - 主进程改用 TypeScript 写新模块，用 esbuild 打包，引用 `packages/client-core`。
  - 渲染层仍是纯 JS，`window.api` 的接口基本不变。
- 连接和登录：
  - 登录页填网关地址、客户端 token 和 CA 证书。P1c 用固定 token，P2 换成子账号登录。
  - token 用系统的加密存储保存，不明文落盘。
- 用 `agent-remote` 替换 SSH：接口和 `Remote` 类相同，底层走 `exec`、`exec.stream` 和文件 RPC。原来直接调 `sftp()` 的几处改走文件 RPC。
- 会话桥接：
  - `runClaude` 不再每轮起一个 claude 进程，改为订阅中转端的会话事件，翻译成渲染层原来认得的事件；
  - 卡片的回答改发 `session.answer`，停止、切模型等改发会话指令；
  - 关掉应用对话不停，下次打开时自动接回，并补上漏掉的事件。
- 删掉的功能：
  - SSH 连接和服务器列表、配置向导、VPN、代理、本机模式、在 VM 里登录 Claude 和更新 claude；
  - tmux 和终端视图、手机遥控；
  - 快速输入窗口、Webhook、预览插件和插件商店、软件更新；
  - 读 OAuth token 的模型版本列表、额度探测、汇率、防休眠、新手引导、开机自启。
- 子账号在界面上看不到 Claude 账号信息，也看不到额度：
  - 不显示 5 小时额度和每周额度，没有 `/usage`；
  - 额度用完时只显示通用提示，不带重置时间；
  - 保留按 API 价格估算的美元花费、上下文用量和 `/context` 明细；
  - token 按输入、输出、缓存写、缓存读四类加总数统计，可以按对话、按模型、按天看。
- 保留 Claude 插件、MCP、Skill 的管理：
  - 添加 MCP 时，凭据经 exec 的 stdin 交给 `claude mcp add-json`，不出现在命令行里；
  - 回传 MCP 配置前，在 VM 端去掉 env 和 headers 的值。
- 安全加固：
  - 渲染进程开启 Electron 的 sandbox；
  - 主进程只上传经文件选择框、拖放或粘贴得到的本地文件。
- 品牌和打包：
  - 应用名 Moor，用新图标，数据目录 `%APPDATA%\Moor`；
  - 只出 Windows 便携版 zip，不写注册表，不建快捷方式，不注册协议和文件关联；
  - 系统通知弹不出来时，退回任务栏闪烁加应用内提示。
- 中转端和协议：
  - `session.open` 新增四个参数：`appendSystemPrompt`（附加系统提示）、`disabledSkills`、`disabledMcpServers`（按对话禁用）、`forkAt`（配合 `resume` 分叉）；
  - 总是以 Claude Code 默认系统提示和思考摘要启动 claude，显式加载 user、project、local 三处设置；
  - `session.interrupt` 新增 `stopTasks`：中断当前轮，同时停掉所有在跑的后台任务；
  - `session.list` 每项新增 `cwd`、`model`、`effort`、`permissionMode`、`backgroundTasks`；
  - 新增 `session.pendingRequests`，列出待回答的请求；
  - 修复轮次判定：一轮以 `result` 结束；`result` 之后 claude 又发出初始化消息，算 claude 自己开了新的一轮。
- 测试：
  - 新增界面测试层 `*.ui.test.ts`：用 Playwright 驱动 Electron，在宿主机跑，并入 `pnpm test:full`；
  - 补录 5 段回放：中途插话、后台任务完成后 claude 自己开新一轮、思考摘要、分叉、停止时一并停后台任务；另外录几段 claude 命令行的输出。

不在本变更范围内：
- 子账号登录、多台 VM 的选择页、票据刷新（P2）；
- 审计和用量入库（P2）：P2 设计审计时要覆盖 `session.open` 的新参数和 exec 的 stdin（添加 MCP 的凭据会经过它）；
- Mac 版本：代码不删，也不构建、不测试；
- 终端视图、手机端、自动更新（P4）。

## Capabilities

### New Capabilities

- `desktop-client`：Moor 桌面使用端。规定以下行为：
  - 登录和连接、对话收发、审批和提问卡片、控制指令、停止；
  - 关掉应用后接回、断线补发、历史对话和分叉；
  - 文件上传下载、插件 / MCP / Skill 管理、附加说明；
  - 用量显示和账号信息的隐藏、删掉的功能；
  - 安全加固、便携版打包、通知。

### Modified Capabilities

- `agent-session`：
  - 「开会话」列出新参数；
  - 「列出会话」每项新增字段；
  - 新增需求：轮次的开始和结束、默认系统提示和思考摘要、附加系统提示、按对话禁用 Skill 和 MCP、分叉对话、停止时一并停掉后台任务。
- `session-approval`：新增「列出待回答的请求」。

## Impact

- `client/`：新目录，pnpm 工作区成员，Electron 44.7。
- `agent`：`session.open` 的新参数、轮次判定、`interrupt` 的 `stopTasks`、`session.list` 的新字段、`session.pendingRequests`。
- `packages/protocol`：新方法、新参数和结果的 schema，以及相关上限。
- `packages/client-core`：只在桥接需要时补接口，不改已有行为。
- `packages/test-kit`：
  - 新录制；
  - 界面测试用的脚手架：启动网关和进程内中转端、沙箱 shell、假的 claude 命令行。
- `scripts/`：测试分层加 `ui` 层，`test:full` 加上界面测试，VM 上安装依赖时跳过 Electron 下载。
- 文档：
  - `docs/architecture.md` 的 3.3、第 5 节、第 7 节；
  - `docs/review-and-testing.md` 的测试分层：加界面测试层。按用户 2026-12-22 定的"界面测试并入 test:full"修改。
- `THIRD_PARTY_NOTICES`：登记 claude-remote。
- 已有测试：凡是断言 `session.list` 每项恰好有哪些字段、断言轮次计数行为的，按新规格修改。
