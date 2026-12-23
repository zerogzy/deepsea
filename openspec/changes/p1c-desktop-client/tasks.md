# Tasks

## 怎么做

**每组的做法**

每组是一个功能，组内按以下顺序做：
1. 接口还没有时，先由主代理写接口定义；
2. 再派子代理按规格写场景测试；
3. 然后写实现和单元测试；
4. 提交前主代理自查（见每组最后一项），单项测试通过后一起提交，tasks.md 的勾选随这次提交，接着做下一组，不逐组审查。

单项测试分两档（`docs/review-and-testing.md`「什么时候跑什么」）：
- 改代码时：`pnpm test:related <改动的文件...> <本组的场景测试文件...>`；
- 一组提交前：`pnpm test:related <改动的文件...> client/test/scenarios/desktop-client/`。

场景放在哪一层按 design.md 决策 14「场景放在哪一层」：主进程逻辑写集成测试（`*.int.test.ts`），界面层每条需求一般只留一两个用例。

改代码、测试和文档一律用 Edit 或 Write，不写一次性脚本（`docs/lessons.md` 2026-12-23）。

16.3 起按 2026-12-23 晚合进来的新规则做（38cb3cb，`docs/review-and-testing.md`）：
- 改代码时单项测试只跑"改代码时"那一档，不每次跑整个场景目录；
- 测试在后台跑时不重新构建、不改被测代码，否则结果不作数；
- 要改行为时，先在 `review.md` 把各种情况列全再改；修一种写法前先 grep 出所有同类写法，一次改完；
- 第 4 次审查采纳的意见都不改行为（只补测试、改注释）时，做完直接往下走，不停下。

**审查和标"需用户"的任务**
- 全部完成后在第 16 组统一审查，审查记录写进本变更目录的 `review.md`。
- 标"需用户"的任务，要先经用户同意或由用户完成。

**用户已事先同意的事**（2026-12-22），做到时不用再问：
- 第 2 组用开发 VM 的订阅额度（haiku）录制 5 段回放和 claude 命令行的输出；
- 第 16 组跑一次端到端测试（真实 claude 加 Moor 桌面应用）；
- 第 1 组按"界面测试并入 test:full"修改 `docs/review-and-testing.md`。

**开工前**
- p1b-followups 必须已经合回 main。
- 在本分支 `git merge main`（用 merge，不用 rebase）。
- 在本 worktree 跑一次 `node scripts/dev-init.ts`。

**怎么找代码**
- 规格在本变更的 `specs/`，做法在 `design.md`，按决策编号引用。
- claude-remote 的代码只从 `reference/claude-remote` 读。

## 1. 设计文档（不写场景测试：这一组只改文档）

- [x] 1.1 按 design.md 决策 15 修改 `docs/architecture.md` 的 3.3、5.2、第 7 节，单独提交。验证：
  - 这次提交只改了 `docs/architecture.md`；
  - 3.3 的方法列表里有 `session.pendingRequests`；
  - 5.2 的"新增"一行没有"分到多台 VM 时的选择页"；
  - 5.2 的"品牌"一行没有"改更新源"。
- [x] 1.2 需用户（已事先同意）：按决策 15 修改 `docs/review-and-testing.md`「什么时候跑什么」，加上界面测试层和 `pnpm test:ui`，单独提交，提交说明写明依据是用户 2026-12-22 的决定。验证：
  - 这次提交只改了这一个文件；
  - 文件里写明 `*.ui.test.ts` 在宿主机 Windows 上跑；
  - 文件里写明 `pnpm test:full` 包括 `pnpm test:ui`。

## 2. 录制和测试数据（不写场景测试：这一组是测试数据，供第 3–15 组用）

- [x] 2.1 `scripts/sdk-spike.ts` 加 `midturn`、`bg-after`、`thinking`、`fork`、`stop-tasks` 五个场景，做法照决策 14「录制」：
  - 选项和改好后的中转端一致，即 preset 系统提示、`thinking`、`settingSources`；
  - 每个场景先断言进入了要测的状态，没进入就以非 0 退出。

  验证：
  - `npx tsc --noEmit -p .` 通过；
  - 在宿主机运行这个脚本，以 2 退出并打印用法（不在开发 VM 里）；
  - 在开发 VM 上以不存在的场景名运行，以 2 退出。
- [x] 2.2 需用户（已事先同意）：在开发 VM 上录制这五个场景，用 `redact-recording.ts` 脱敏后放进 `packages/test-kit/recordings/`，更新 `recordings/README.md`：
  - 场景表；
  - "SDK 依次写入"表；
  - 录制时确认的事项：`midturn` 只有一个 `result`；`bg-after` 第一段 claude 自己开的一轮正常结束、第二段被中断；`thinking` 的思考文本非空；`fork-2` 的 `session_id` 等于指定的 ID；`stop-tasks` 两个任务都出现 `stopped`。

  验证：
  - `pnpm test:related packages/test-kit/test/recordings.test.ts` 通过（查不到邮箱和 token 形式的字符串）；
  - 每段录制用 `createReplaySpawn` 按 README 写的顺序写入时，都以 README 写的退出码结束（在 `packages/test-kit/test/` 里加一个检查录制可回放的单元测试）。
- [x] 2.3 需用户（已事先同意）：录制会话记录和 claude 命令行的输出，做法照决策 14「录制」：
  - 五个场景在 VM 上的会话记录文件，放进 `packages/test-kit/fixtures/transcripts/`；
  - claude 命令行的输出，放进 `packages/test-kit/fixtures/claude-cli/`，每个文件头写明命令、录制时间和版本；
  - `mcp`、`plugin`、`--version` 用临时的 `CLAUDE_CONFIG_DIR` 录。

  都脱敏后提交。验证：
  - 扫描这两个目录查不到邮箱和 token 形式的字符串：把 `recordings.test.ts` 的扫描范围扩到这两个目录；
  - VM 上 `~/.claude.json` 里的 `mcpServers` 和录制前相同。
- [x] 2.4 加故障脚本 `faults/stop-task-rejected`、`faults/quota-rejected`，做法照决策 14「故障脚本」。README 写明依据。验证：两个脚本能用 `loadFaultScript` 加载，回放时分别出现 `stop_task` 的拒绝回应和 `status: 'rejected'` 的 `rate_limit_event`（单元测试）。

## 3. 中转端：轮次的开始和结束（agent-session「轮次的开始和结束」）

- [x] 3.1 列出断言了 `turns` 计数行为的测试：grep `turns`、`pendingTurns`、"轮次"，范围包括 `agent/test/`、`*.linux.test.ts` 和 P1a 的场景测试。把清单写进本任务下面，作为 3.3 的输入。验证：清单里每一项都写了文件和断言的位置（没有就写"无"）。

  清单：无。grep 范围是 `agent/test/`、`packages/cli/test/`、`packages/client-core/test/`、`manager/test/`、`scripts/`（含 `*.linux.test.ts`、e2e）。命中的 `turns`、"轮次"都是注释、用例名，或者是按 `result` 切轮次的测试辅助函数（`packages/cli/test/e2e/p0-acceptance.e2e.test.ts` 的 `splitTurns`、`packages/cli/test/scenarios/cli-client/helpers.ts` 的按轮拼文字）。用 `two-turn` 录制的 `agent-session/open-send.int.test.ts`「连续两轮对话」、`session-event-stream/subscribe.int.test.ts`、`client-gone.int.test.ts`、`cli-client/chat.int.test.ts` 都是等上一轮的 `result` 之后才发下一条，不依赖"一轮进行中连发两条要等两个 `result`"的旧计数。没有测试直接断言 `pendingTurns` 或 `turns` 的值。
- [x] 3.2 派子代理按 `specs/agent-session` 的「轮次的开始和结束」写场景测试，放在 `agent/test/scenarios/agent-session/turns.int.test.ts`：
  - 用 test-kit 的 `startTestGateway`、`startTestAgent`、`createReplaySpawn`；
  - 用录制 `midturn` 和 `bg-after`，`reclaim.idleMs` 配得很短；
  - 子代理只读规格、design.md 决策 6、test-kit 的代码和 `recordings/README.md`，不读 `agent/src/`。

  验证：测试能运行，并且因为还没有实现而失败（"一轮进行中再发一条消息"的会话不休眠；"中断 claude 自己开的一轮"收不到中断）。
- [x] 3.3 实现决策 6「轮次判定」：`inTurn` 取代 `turns`，`pendingTurns` 和 `interrupt` 跟着改。同时按 3.1 的清单改旧测试（只改断言了旧计数行为的，其余不动），补单元测试。验证：
  - `pnpm test:related agent/src/sessions.ts agent/test/scenarios/agent-session/` 通过；
  - 本组的场景测试全部通过；
  - 变异检查：把"观察到 `system/init` 置为 `true`"去掉，"claude 自己开的新一轮"失败；把"`result` 置为 `false`"改回计数，"一轮进行中再发一条消息"失败。

## 4. 中转端：开会话的新参数（agent-session「开会话」「接上一个旧对话」「同一个对话同时只有一个会话」「默认系统提示和思考摘要」「附加系统提示」「按对话禁用 Skill」「按对话禁用 MCP 服务器」「分叉对话」）

- [x] 4.1 主代理写接口定义，不含实现：
  - `packages/protocol`：`session.open` 的新参数类型、决策 7 的常量、`normalizeMcpServerName` 的签名；schema 先写成拒绝一切新参数的占位；
  - `agent`：`FindMessage` 类型和 `SessionManagerOptions.findMessage`；
  - `test-kit`：`startTestAgent` 的 `findMessage` 选项。

  验证：`pnpm typecheck` 通过。
- [x] 4.2 派子代理按 `specs/agent-session` 上面这八条需求写场景测试，放在 `agent/test/scenarios/agent-session/open-options.int.test.ts` 和 `fork.int.test.ts`：
  - 断言 `ReplayProcess.args` 和 `inputs` 里的 initialize 请求；
  - 分叉用录制 `fork-1`、`fork-2` 和注入的 `findConversation`、`findMessage`；
  - 思考用录制 `thinking`；
  - 参数校验的用例另放在 `packages/protocol/test/scenarios/agent-session/open-params.test.ts`。

  「开会话」「接上一个旧对话」「同一个对话同时只有一个会话」原有的场景已有测试，只是描述改了，不重写，子代理核对这些测试的断言仍符合新文字。「分叉后还没发消息就休眠」里"claude 有没有写下记录"的真实情况，由第 16 组的端到端测试覆盖。

  验证：新测试能运行，并且因为还没有实现而失败。
- [x] 4.3 实现 protocol 的 schema 和 `normalizeMcpServerName`，按决策 6「参数校验」，数组用 `failFastArray`。补单元测试，包括"帧上限内塞满非法元素"的解码耗时测试。验证：
  - `pnpm test:related packages/protocol/src/ packages/protocol/test/scenarios/agent-session/` 通过；
  - 解码耗时测试在 1 秒内完成。
- [x] 4.4 实现中转端：决策 6 的 SessionSettings、startRun 的默认选项、附加系统提示、禁用列表、分叉（含回收时现查记录），补单元测试。验证：
  - `pnpm test:related agent/src/sessions.ts agent/test/scenarios/agent-session/` 通过；
  - 本组的场景测试全部通过；
  - 变异检查：去掉 `systemPrompt` 的 preset，"开新对话"失败；去掉回收时的现查，单元测试"分叉后已写下记录就改用 resume"失败。

## 5. 中转端：停止、列出会话、列出待回答的请求（agent-session「停止时一并停掉后台任务」「列出会话」；session-approval「列出待回答的请求」）

- [x] 5.1 主代理写接口定义，不含实现：
  - `session.interrupt` 的 `stopTasks`；
  - `SessionInfo` 的新字段；
  - `session.pendingRequests` 的方法名、参数和结果类型；
  - 结果 schema 先写成占位。

  验证：`pnpm typecheck` 通过。
- [x] 5.2 列出断言了 `session.list` 每项恰好有哪些字段的测试，以及测试替身手写的 `session.list` 回应：grep `pending:`、`claudeSessionId`、`toEqual` 和 `sessions`，范围包括 `packages/cli/test/`（含 `fake-agent.ts`）、`packages/client-core/test/`、`agent/test/`、`manager/test/`、`*.linux.test.ts`。把清单写进本任务下面，作为 5.4 的输入。验证：清单里每一项都写了文件和断言的位置。

  清单（2026-12-23 grep）：
  - 断言每项恰好有哪些字段（经 `listed()` 和 `toEqual`）：`agent/test/scenarios/session-helpers.ts:105` 的 `listed()` 本身；用它的有 `agent/test/scenarios/agent-session/dormant.int.test.ts:82,116,117,118`、`interrupt-close.int.test.ts:77,118`、`ended-retention.int.test.ts:71,99`、`list-permissions.int.test.ts:61,62`，`agent/test/scenarios/session-idle-reclaim/idle.int.test.ts:73`、`unattended.int.test.ts:121`，`agent/test/scenarios/agent-connection/session-survives-disconnect.int.test.ts:92`。
  - 测试替身手写的回应（解码或类型检查会要求新字段）：`packages/cli/test/fake-agent.ts:55`；`packages/cli/test/scenarios/cli-client/reconnect.int.test.ts:369`；`packages/client-core/test/client.int.test.ts:250–253`（`toEqual({sessions:[item]})`）；`agent/test/scenarios/agent-connection/helpers.ts:98`（FakeSessions）、`connect.int.test.ts:31,50`、`heartbeat.int.test.ts:136`、`reconnect.int.test.ts:104`（这一处 grep 时漏了，5.4 跑测试时发现补上）。
  - 5.4 跑测试时发现、grep 时漏掉的（`packages/protocol/test/` 不在原定范围里，cli 的一处误判为不受影响）：`packages/cli/test/scenarios/cli-client/sessions.int.test.ts:88`（直接比 `session.list` 的一项）；`packages/protocol/test/codec.test.ts:302`、`p1a-methods.test.ts:210`、`scenarios/wire-protocol/frame-format.test.ts:169,172`（合法项缺新字段）。
  - 查过、不受影响的：`packages/cli/test/scenarios/cli-client/sessions.int.test.ts:97`（比的是命令行输出的五列，命令行不用新字段）；`manager/test/router.test.ts:154`（网关不解码结果）；`manager/test/scenarios/gateway-routing/slow-link.linux.test.ts`（只发 `session.list`，不看结果形状）；`sessions: []` 的空回应；e2e 测试里的 `toMatchObject`（只比部分字段）。`agent/test/sessions.int.test.ts:656,849` 的 `listed` 是局部函数，只读 `state`、`pending`；`scripts/` 下没有。
- [x] 5.3 派子代理按规格写场景测试：
  - `specs/agent-session`「停止时一并停掉后台任务」、「列出会话」新加的两个场景，放在 `agent/test/scenarios/agent-session/stop-and-list.int.test.ts`；
  - `specs/session-approval`「列出待回答的请求」，放在 `agent/test/scenarios/session-approval/pending-requests.int.test.ts`；
  - 用录制 `stop-tasks`、`background-stop`、`perm-allow` 和故障脚本 `stop-task-rejected`；
  - 参数校验（`stopTasks` 不是布尔值）放在 protocol 的场景测试目录。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 5.4 实现 schema、中转端的停止流程、`list` 的新字段和 `pendingRequests`（决策 6、7）。同时按 5.2 的清单改旧测试，补单元测试；`pnpm test:vm` 当组就跑（lessons「改协议形状时……当组就跑 `pnpm test:vm`」）。验证：
  - `pnpm test:related packages/protocol/src/ agent/src/sessions.ts agent/test/scenarios/agent-session/ agent/test/scenarios/session-approval/` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。

## 6. 导入 claude-remote（不写场景测试：这一组是原样导入）

- [x] 6.1 按决策 1 原样拷贝 claude-remote 9a6ab65 的桌面应用部分到 `client/`，在 `THIRD_PARTY_NOTICES` 登记。提交说明写明来源仓库和 commit，这个提交不改任何文件内容。验证：
  - `client/` 下的文件和 `reference/claude-remote` 对应文件逐字节相同（用 `git diff --no-index --stat` 检查）；
  - `client/LICENSE` 存在；
  - `THIRD_PARTY_NOTICES` 里有 claude-remote 的仓库、commit 和版权声明。

## 7. 使用端工程和界面测试脚手架（不写场景测试：这一组是工程和测试工具，供第 8–15 组用）

- [x] 7.1 按决策 2 把 `client/` 加进工作区：包名、依赖、Electron 44.7.x、放行构建脚本；在 `test:vm` 的远端脚本里设 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`。验证：
  - `pnpm install --frozen-lockfile` 在宿主机退出码为 0；
  - `pnpm test:vm` 通过，VM 上没有下载 Electron（远端日志里没有 electron 的下载记录）。
- [x] 7.2 删掉三样东西，各一个提交。它们会在测试启动应用时联网、挂全局键盘钩子、挡住界面：
  - `boot.js` 和 `updater.js`（软件更新），`main` 改指向打包产物；
  - 快速输入：`quick*` 和 `uiohook-napi`；
  - 新手引导 `tour.js`。

  验证：每个提交后 `pnpm --filter @moor/client build` 退出码为 0，`git grep` 在 `client/src` 里找不到被删模块的引用。
- [x] 7.3 按决策 2 用 esbuild 打包主进程和 preload，加 `build`、`start` 命令；还没删的原生依赖（`ssh2`）暂时标为 external；根 `tsconfig.json` 加上 `client/` 的 TS 文件。验证：
  - `pnpm --filter @moor/client build` 退出码为 0，产出 `out/main.js`、`out/preload.js`；
  - `pnpm typecheck` 通过。
- [x] 7.4 数据目录改用 `MOOR_USERDATA`，取代 `CR_USERDATA`，路径计算写成纯函数（决策 13）。验证：`git grep CR_USERDATA client/` 没有结果；单元测试覆盖有 `MOOR_USERDATA` 和没有两种情况。
- [x] 7.5 按决策 14「界面测试层」改 `scripts/lib/test-layers.ts`、`package.json`，补 `test-layers.test.ts` 的用例。验证：
  - `pnpm test:related scripts/lib/test-layers.ts` 通过；
  - Linux 上不收集 `ui` 层（单元测试断言）。
- [x] 7.6 按决策 14 写测试工具：
  - test-kit：`sandboxShell`、网关的 RPC 记录器、`startTestAgent` 的沙箱 exec；
  - `client/test/ui-kit/`：`buildOnce`、`startUiBackend`、`launchMoor`、`stubs`、假 claude 命令行、`python3` 转发。

  补单元测试：
  - 沙箱里 `python3` 的 `expanduser('~')` 落在沙箱目录；
  - 假 claude 匹配不到参数时以 2 退出；
  - RPC 记录器记下方法和参数；
  - 故意放一个失败的界面测试，确认 `pnpm test:ui` 的退出码不是 0（lessons），确认后删掉。

  验证：`pnpm test:related packages/test-kit/src/ client/test/ui-kit/` 通过。
- [x] 7.7 主代理写 `client/test/ui/ids.ts`，作为界面测试的接口定义，列出第 8–15 组场景要断言的元素的 `data-testid`。另写冒烟测试 `client/test/ui/smoke.ui.test.ts`（决策 14）。验证：
  - `pnpm typecheck` 通过；
  - `pnpm test:ui` 里冒烟测试通过：主窗口出现，没有页面错误，没有写真实的 `%APPDATA%`（测试前后 `%APPDATA%\Moor` 和 `%APPDATA%\Claude 远程助手` 的存在状态不变）。

## 8. 渲染进程隔离和数据目录（desktop-client「渲染进程隔离」「数据目录」）

- [x] 8.1 派子代理按这两条需求写场景测试，放在 `client/test/scenarios/desktop-client/isolation.ui.test.ts`：
  - 用 `launchMoor` 和 `ids.ts`；
  - 「数据目录」的"默认的数据目录"写成单元测试 `client/test/scenarios/desktop-client/userdata.test.ts`，测决策 13 的纯函数。

  验证：测试能运行，并且因为还没有实现而失败：claude-remote 原来是 `sandbox: false`。
- [x] 8.2 按决策 12 打开 sandbox，preload 只用 `require('electron')`，加 `setWindowOpenHandler` 和 `will-navigate` 的处理。验证：
  - `pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过；
  - 冒烟测试通过；
  - 本组的场景测试全部通过。

## 9. 连接和登录（desktop-client「必须先登录」「登录信息加密保存」）

- [x] 9.1 主代理写接口定义：`client/src/main/agent-remote.ts` 和 `auth-store.ts` 的导出签名（决策 3、4），不含实现。验证：`pnpm typecheck` 通过。
- [x] 9.2 派子代理按这两条需求写场景测试，放在 `client/test/scenarios/desktop-client/login.ui.test.ts`：
  - 用 `startUiBackend`（测试网关的 CA、token）、`launchMoor`、`stubs`（`safeStorage.isEncryptionAvailable`、文件选择框）；
  - "保存的 token 被拒绝"用 test-kit 网关重新配置 token。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 9.3 实现 `auth-store.ts` 和登录页，补单元测试：没有 safeStorage 时不写 token；退出登录删 token；写文件后 `chmod`。验证：`pnpm test:related client/src/main/auth-store.ts` 通过。
- [x] 9.4 实现 `agent-remote.ts`（决策 4），补单元测试：
  - 每个方法映射到哪个 RPC；
  - `exitCode` 为 `null` 时 `code` 为 -1；
  - `truncated` 时 `err` 加说明；
  - 下载前检查本机文件名。

  验证：`pnpm test:related client/src/main/agent-remote.ts` 通过。
- [x] 9.5 用 agent-remote 取代 SSH，各一个提交：
  - 删 `ssh.js`、`hostexec.js`、`netpick.js`、`proxy.js`、`localhost.js`、`vpn.js`、`vpn-ui.js`、`setup.js` 和 `setup:auth*`；
  - `servers.js` 改成只有一台 VM；
  - 删掉 `ssh2` 依赖和它的 external。

  验证：
  - 每个提交后 `pnpm --filter @moor/client build` 和冒烟测试都通过；
  - 最后 `pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过；
  - 本组的场景测试全部通过。

## 10. 对话收发（desktop-client「新建对话」「流式显示回复」「显示思考摘要」「回复中追加消息」「一轮结束」「claude 自己开的新一轮」「停止」「审批、提问和计划卡片」「卡片在别处结束时收起」「切换模型、effort 和权限模式」「后台任务」「断线重连和补发」）

- [x] 10.1 主代理写 `client/src/main/session-bridge.ts` 的导出签名和新 ev 的类型（决策 5），不含实现。验证：`pnpm typecheck` 通过。
- [x] 10.2 派子代理按这十二条需求写场景测试，放在 `client/test/scenarios/desktop-client/chat-*.ui.test.ts`：
  - 用 `startUiBackend` 加录制 `single`、`bash`、`thinking`、`midturn`、`bg-after`、`stop-tasks`、`perm-*`、`ask-question`、`plan-approve`、`controls`、`controls-reject`、`background-stop`；
  - 用 RPC 记录器断言中转端收到的参数；
  - 用第二个使用端模拟"另一个使用端回答了"；
  - 断线用 `startUiBackend` 的断开和恢复。

  "查看任务输出"读的是 Linux `/tmp` 下的输出文件，宿主机上跑不通：界面这一侧用沙箱里放好的输出文件测面板显示，读取脚本本身在 10.4 写成 `client/test/vm-scripts/task-output.linux.test.ts`。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 10.3 实现会话桥接：事件翻译、新 ev、一轮结束的合成、指令映射、卡片回答（决策 5），补单元测试：
  - 3 秒计时被事件重置；
  - `system/init` 取消计时；
  - 计划批准的模式映射；
  - `alwaysRule`；
  - 中途插话不另算一轮。

  验证：`pnpm test:related client/src/main/session-bridge.ts` 通过。
- [x] 10.4 改 `runClaude` 和相关 IPC，改用桥接；`tasks:stop` 改走 `session.stopTask`；写 `task-output.linux.test.ts`。验证：
  - `pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。
- [x] 10.5 主代理给界面测试脚手架加两样（决策 14「界面层的提速」）：`startUiBackend` 按用例换 claude 回放的接口；同一个测试文件共用一套后端和一个已登录应用的辅助函数（每个用例新建对话）。补 `client/test/ui-kit/` 的测试。验证：`pnpm test:related client/test/ui-kit/` 通过。
- [x] 10.6 派子代理按决策 14「场景放在哪一层」重排第 10 组的场景测试：
  - 主进程逻辑的场景改写成桥接集成测试 `client/test/scenarios/desktop-client/chat-*.int.test.ts`（`startUiBackend` + `MoorClient` + `SessionBridge`，断言 ev 和 RPC 记录）；
  - `chat-*.ui.test.ts` 每条需求只留一两个用例，测渲染和操作，改用 10.5 的共用应用；
  - 交给子代理的是规格、design.md、接口（`session-bridge.ts` 的导出、`ids.ts`、ui-kit）和现有的 `chat-*.ui.test.ts`，不给实现代码。

  按规则场景测试由子代理改，主代理不自己改。验证：
  - 列出十二条需求的全部场景，每个场景都有对应的测试（写进本任务下面）；
  - `pnpm test:related client/test/scenarios/desktop-client/chat-*` 全部通过；
  - 记下改前、改后 `chat-*` 测试的总耗时。

  结果：改前 5 个文件 24 个用例（全在界面层）110.76 秒；改后 11 个文件 42 个用例（集成层 22、界面层 20）79.49 秒。场景和测试的对应（int 为 `chat-*.int.test.ts`，ui 为 `chat-*.ui.test.ts`）：
  - 断线重连和补发 / 回复中断线后恢复：connection.int、connection.ui
  - 断线重连和补发 / VM 离线：connection.ui
  - 断线重连和补发 / 没连上时发消息：connection.int、connection.ui
  - 新建对话 / 选好设置后发第一条消息：basic.int、basic.ui
  - 新建对话 / 打开计划模式：basic.int；界面上的计划开关在 cards.ui「批准计划」里断言
  - 流式显示回复 / 单轮回复、工具调用：basic.int、basic.ui
  - 显示思考摘要 / 思考摘要：basic.int、thinking.ui（要关掉应用后扫数据目录，单独起应用）
  - 回复中追加消息 / 中途插话：basic.int、basic.ui
  - 一轮结束 / 回复结束：turn.int（按规格的 3 秒安静期，超出 2 秒预算，测试里注明）、turn.ui
  - 一轮结束 / 有后台任务时不算结束：turn.int
  - claude 自己开的新一轮 / 后台任务完成后 claude 自己回复：turn.int、turn.ui
  - 停止 / 回复进行中停止：turn.int、turn.ui
  - 审批、提问和计划卡片 / 允许、回答提问、批准计划：cards.int、cards.ui
  - 审批、提问和计划卡片 / 拒绝、本次对话总是允许：cards.int
  - 卡片在别处结束时收起 / 另一个使用端回答了、请求作废：cards.int、cards.ui
  - 切换模型、effort 和权限模式 / 切换成功、切换失败：controls.int、controls.ui
  - 后台任务 / 停掉一个后台任务：controls.int、controls.ui
  - 后台任务 / 查看任务输出：controls.ui；VM 上的读取由 `client/test/vm-scripts/task-output.linux.test.ts` 覆盖
- [x] 10.7 提交前自查：对照本组规格，每个场景都有测试、测试名按「能力 / 需求 / 场景名」；`git diff` 里没有改弱的断言。验证：`pnpm test:related client/test/scenarios/desktop-client/` 通过。

## 11. 接回和历史（desktop-client「关掉应用对话不停」「事件超出保留范围时从会话记录重建」「历史对话」「分叉」「删除对话」）

- [x] 11.1 派子代理按这五条需求写场景测试，逐个场景写明放在哪一层（决策 14）：
  - 集成层 `resume-*.int.test.ts`：接回时从哪个序号订阅、按 `request_id` 去重、缺口时从会话记录重建、退出时不发 `interrupt`、删除和分叉发给中转端的参数。用 `startUiBackend` 的小事件缓冲和断开、沙箱里的 `fixtures/transcripts/`、录制 `fork-1`、`fork-2`；
  - 界面层 `resume-*.ui.test.ts`：每条需求一般只留一两个用例，例如重启后对话还在并显示接回的回复（用 `launchMoor` 的退出和重启）、打开一个历史对话、"从这里分叉"的菜单、删除对话的确认。不测重启的用例用 10.5 的共用应用。

  历史对话的列表和读取脚本，另写 `client/test/vm-scripts/history.linux.test.ts`。

  验证：测试能运行，并且因为还没有实现而失败。

  结果：集成层 10 个、界面层 8 个、Linux 6 个。实现前 18 个场景用例里 16 个失败；有 2 个已经通过：分叉的 `session.open` 参数（桥接在第 10 组已支持），以及界面上回复中退出不停会话（原本就不停会话）。场景和测试的对应：
  - 关掉应用对话不停 / 回复中退出应用：resume-reattach.int、resume-restart.ui
  - 关掉应用对话不停 / 重新启动后接回：resume-reattach.int（关闭期间结束、还在进行、cleared 三个细节）、resume-restart.ui
  - 关掉应用对话不停 / 接回时有待回答的请求：resume-reattach.int（只有 pendingRequests 有、两边都有时去重）、resume-restart.ui
  - 事件超出保留范围时从会话记录重建 / 缺口超出保留范围：resume-gap.int、resume-gap.ui
  - 历史对话 / 列出历史对话、继续一个历史对话：resume-conversations.ui、`client/test/vm-scripts/history.linux.test.ts`
  - 分叉 / 从一条回复分叉：resume-conversations.int、resume-conversations.ui
  - 删除对话 / 删除一个对话：resume-conversations.int（会话在、不在两个细节）、resume-conversations.ui
- [x] 11.2 实现启动接回、缺口重建、退出不停会话、删除对话、"从这里分叉"、`/fork`、`/subtask`（决策 5），补单元测试：
  - 接回时按 `request_id` 去重；
  - 列表里没有的 `sid` 被清掉；
  - `window-all-closed` 不发 `interrupt`。

  验证：
  - 改代码时 `pnpm test:related <改动的文件...> client/test/scenarios/desktop-client/resume-*` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。
- [x] 11.3 提交前自查：对照本组规格，每个场景都有测试、测试名按「能力 / 需求 / 场景名」；`git diff` 里没有改弱的断言。验证：`pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过。

## 12. 经 exec 的 claude 功能和用量（desktop-client「自动起标题」「旁问」「本轮改过的文件」「上下文用量和明细」「花费和 token 统计」「不显示 Claude 账号信息和额度」）

- [x] 12.1 派子代理按这六条需求写场景测试，逐个场景写明放在哪一层（决策 14）：
  - 集成层 `exec-*.int.test.ts`：主进程侧发给中转端的 exec 命令、假 claude 命令行的 `claude-calls.jsonl`、返回给渲染层的数据（标题、旁问回答、改过的文件、`/context` 明细、过滤后的模型列表、花费和 token 统计、没有账号和额度字段）；额度用完用故障脚本 `quota-rejected`；模型列表的 initialize 响应用录下的那份，把里面的邮箱换成 `moor-account@example.invalid`；
  - 界面层 `exec-*.ui.test.ts`：每条需求一般只留一个用例，测显示和入口（标题出现在列表里、旁问面板、`/usage` 打开统计页、界面上没有额度显示），用 10.5 的共用应用。

  模型列表的 VM 端过滤脚本，另写 `client/test/vm-scripts/models.linux.test.ts`。

  验证：测试能运行，并且因为还没有实现而失败。

  结果：集成层 10 个（exec-cli.int 7、exec-usage.int 3）、界面层 10 个（exec-cli.ui 7、exec-stats.ui 2、exec-models.ui 1）、Linux 4 个。界面层在做界面之前，exec-cli.ui 和 exec-stats.ui 的 9 个里有 7 个失败；没失败的 2 个是 /status（那时已改完）和"收到额度事件"（原本额度就不显示在对话里，这条测的是"不显示"）。实现中发现一处测试缺陷退回子代理改：没开始的对话旁问时，假 claude 没匹配上录制就不读 stdin，改为用 `useUnstartedBtwFixture` 补一份录制。场景和测试的对应：
  - 自动起标题 / 第一轮结束后起标题：exec-cli.int、exec-cli.ui
  - 旁问 / 旁问：exec-cli.int（已开始、没开始的对话两个细节）、exec-cli.ui
  - 本轮改过的文件 / 一轮里新建了文件：exec-cli.int、exec-cli.ui
  - 上下文用量和明细 / 上下文明细：exec-cli.int、exec-cli.ui
  - 花费和 token 统计 / 一轮之后的统计：exec-usage.int、exec-stats.ui
  - 花费和 token 统计 / 输入 /usage 或 /cost：exec-stats.ui
  - 不显示 Claude 账号信息和额度 / 收到额度事件：exec-usage.int、exec-cli.ui
  - 不显示 Claude 账号信息和额度 / 额度用完：exec-usage.int、exec-cli.ui
  - 不显示 Claude 账号信息和额度 / 模型列表：exec-cli.int、exec-models.ui、`client/test/vm-scripts/models.linux.test.ts`
  - 不显示 Claude 账号信息和额度 / /status：exec-cli.int、exec-cli.ui

  实现时自定的几处：本轮改过的文件全部列出（文档类在前，程序、中间文件、来源不确定的在后、颜色淡），不再把后者收进"点击查看"，因为规格要求列出这一轮改过的文件；统计页金额写成四位小数的美元（`$x.xxxx`，汇率按 design.md 一起删了）；旧统计的键「模型|强度|服务器|对话」迁移时去掉服务器一段；`/context` 改为应用自己处理，不再发给对话；旁问面板开着时 Esc 先收起面板。
- [x] 12.2 实现决策 8、10：标题、旁问、改过的文件、`/context`、模型列表的过滤、`/status`、`/usage` 和 `/cost` 打开统计页、统计去掉服务器维度、删掉额度显示。删 `usage.js`，删 `claude:account`、`modelVersions`、`usage:refresh`、`claude:update`，各一个提交。验证：
  - 改代码时 `pnpm test:related <改动的文件...> client/test/scenarios/desktop-client/exec-*` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。
- [x] 12.3 提交前自查：对照本组规格，每个场景都有测试、测试名按「能力 / 需求 / 场景名」；`git diff` 里没有改弱的断言。验证：`pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过。

## 13. 文件和能力管理（desktop-client「上传文件」「只上传用户选中的文件」「下载文件」「Skill、MCP 和插件管理」「MCP 凭据不经命令行、不回传」「按对话禁用 Skill 和 MCP 服务器」「附加说明」）

- [x] 13.0 主代理先读 `docs/review-and-testing.md`「审查循环」的安全审查必查项和 16.2 里本变更特有的安全项（上传白名单、exec 拼接注入、MCP 凭据），按它们检查 13.1 的测试清单和 13.2、13.3 的做法，缺的补进本组任务。验证：本组任务里写明每个安全项在哪个测试里测。

  结果：对照现有代码（`main.js` 的 `files:upload`、`files:uploadTo`、`app:saveTemp`、`caps:skillAdd`、`files:download`、`files:downloadDir`、`caps:mcp*`、`caps:plugin*`）列出本组的安全项和测在哪里：
  - S1 上传白名单的判定（单元 `client/test/upload-allowlist.test.ts`）：没选过的路径拒绝，且不 `stat`、不读；选过的文件夹下的文件可以；跳过符号链接；`<选过的目录>/../x` 解析后在外面的拒绝；选过 `/a` 时 `/ab/x` 拒绝（前缀不算）。
  - S2 所有上传入口都过白名单（界面层，经 `window.api` 调）：`files:upload` 和 `files:uploadTo` 用没选过的路径都被拒绝、中转端没收到 `fs.upload`；`api.pathForFile` 传字符串或渲染层自己造的 `File` 登记不了路径；拖放只带 `text/uri-list`（没有真实文件）时什么也不上传。Skill 添加用主进程自己的选择框，选中的文件夹登记进白名单再上传。
  - S3 粘贴临时文件的名字（集成层或单元）：`saveTemp` 的名字含 `..`、`/`、`\` 时，写出的文件仍在本次的临时目录里。
  - S4 Skill 名拼进 VM 路径（集成层）：文件夹名或 `SKILL.md` 里的 name 为 `..`、以 `.` 开头时拒绝，VM 上 `~/.claude` 下没有写入。现有正则允许 `..`，要改。
  - S5 下载的本地路径（集成层）：VM 上的文件名 `con.txt`、`a:b.txt`、`a\b.txt` 下载时提示改名、本地不写；下载文件夹时文件夹本身的名字不能用（如 `..\x`）也一个文件不写、L 外面没有新文件。现有 `files:downloadDir` 没检查文件夹本身的名字，要改。
  - S6 exec 拼接注入（集成层）：MCP 名、插件名含 `;`、`$(...)`、引号、空格时在 exec 之前拒绝，假 claude 没被调用；工作目录含单引号和 `$(touch <标记文件>)` 时，起标题、`/context`、旁问、MCP 列表照常跑且标记文件没有出现。
  - S7 MCP 凭据（见 13.1 的安全项）：命令行里没有 env、headers 的值（集成层）；stdin 的 JSON 里有（集成层）；VM 上的列表脚本去掉值（`client/test/vm-scripts/caps.linux.test.ts`）；传给渲染进程的数据里没有值，包括 MCP 详情（界面层）；`add-json` 失败时 claude 的输出里带了值，返回给渲染层的错误里这些值被替换掉（集成层，假 claude 的录制里回显值）；主进程日志文件里没有值（界面层，加完、列完后读日志目录）。
- [x] 13.1 派子代理按这七条需求写场景测试，逐个场景写明放在哪一层（决策 14）：
  - 集成层或单元层：上传白名单的判定（集合外拒绝、文件夹、符号链接）、exec 命令行里有没有 MCP 的 env 值、MCP 名和插件名的拼接、列表去掉值、按对话禁用传给 `session.open` 的参数、附加说明的保存；
  - 界面层 `files-*.ui.test.ts`、`caps-*.ui.test.ts`：必须经过渲染层的，例如文件选择框和保存框（用 `stubs`）、拖放（Playwright 构造 `DataTransfer`，带测试临时目录里的真实文件）、传给渲染进程的数据里没有 env 和 headers 的值、管理页能增删、勾选框。用沙箱的家目录和假 claude 命令行。

  MCP 列表去掉值的 VM 端脚本，另写 `client/test/vm-scripts/caps.linux.test.ts`。

  安全项（审查规则「凭据不出现在日志里」）：exec 的命令行参数里没有 env 的值，在集成层测；传给渲染进程的数据里没有 env、headers 的值，在界面层测。另外照 13.0 的 S2～S7 写（S1 是 13.2 的单元测试，由主代理写）。

  验证：测试能运行，并且因为还没有实现而失败。

  结果：34 个用例，实现前 33 个失败。实现时退回子代理改了三处测试缺陷：
  - `files.int.test.ts` 数 parent 下的文件时没排除 makeTempDir 写的 `moor-test.pid`；
  - `caps.ui.test.ts`「改了说明不影响已有对话」：假 claude 不写会话记录，中转端 resume 前查不到对话。
    改成给共用应用传 `findConversation`，只认本用例登记过的对话 ID 和工作目录；
  - `chat-helpers.ts` 的 `filesContaining` 读到应用运行时 Chromium 锁着的 LevelDB `LOCK` 文件报 EBUSY。
    只对列出的空锁文件跳过，其他读不了的文件报错并带上路径。
- [x] 13.2 实现 `upload-allowlist.ts` 并接进所有上传入口：去掉 `text/uri-list` 的退路，preload 登记 `pathForFile`（决策 12）。补单元测试：
  - 集合外的路径被拒绝、没有读文件；
  - 文件夹下的文件可以上传；
  - 跳过符号链接；
  - 带 `..` 解析到外面的、只是前缀相同的路径被拒绝（13.0 的 S1）。

  验证：`pnpm test:related client/src/main/upload-allowlist.ts` 通过。

  结果：单元测试 11 个通过；变异检查去掉跳过符号链接有 2 个失败，去掉 `..` 的判断有 4 个失败（be57e7a）。
  接进入口的提交是 deb161e：选择框、粘贴临时文件、preload 用 `sendSync` 登记的真实拖放路径进白名单；
  `files:upload`、`files:uploadTo` 先查白名单，不在里面的不 stat、直接 `ok:false`。
- [x] 13.3 实现决策 9：MCP 用 `add-json` 加 stdin、列表去值、按对话禁用的勾选框、附加说明的设置和本机记录。验证：
  - 改代码时 `pnpm test:related <改动的文件...> <本组的场景测试文件...>` 通过；
  - `pnpm test:vm` 通过；
  - 本组的场景测试全部通过。

  结果：提交是 15817bf（caps.ts）、9944c99（附加说明）、7534ee2（界面）。`pnpm test:vm` 26 个文件 92 个用例通过。
  本组的场景测试都通过：caps-cli.int 10、files.int 3、caps.ui 10、files.ui 6、caps.linux 4。tasks 没写到、实现时定的几处：
  - 设置页关掉（右上角、Esc、点外面）也保存，去掉「取消」。规格要求关掉设置页时保存额外说明，页上其他开关本来就是改了马上生效；
  - 对话的禁用列表在发出第一条消息后锁定（勾选框禁用）。原来的界面写着"从下一条消息开始生效"，和规格「对话开始后不能改」不符；
  - 雾灰主题（启动后默认切过去）的侧栏底部藏了「设置」，底栏加一个齿轮。`open-settings` 跟着主题放在看得见的那个入口上；
  - 设置页、能力面板每次打开都重新读列表。读的时候先只显示"正在读取"，免得读完重画时正在点的按钮被换掉；
  - 上传目录取对话的工作目录。新对话页上填了工作目录时，`chatCwd()` 也认它（文件面板、能力列表跟着用）；
  - `insideRoot` 认盘符开头的路径，盘符开头的把 `\` 统一成 `/` 再比较（只在测试里中转端跑在 Windows 宿主机上时出现）。
- [x] 13.4 提交前自查：对照本组规格，每个场景都有测试、测试名按「能力 / 需求 / 场景名」；`git diff` 里没有改弱的断言；13.0 列出的安全项逐条有测试。验证：`pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过。

  结果：`pnpm test:related client/src/ client/test/scenarios/desktop-client/` 跑了 41 个文件。第 13 组和之前各组的 40 个文件 260 个用例全部通过。
  失败的只有第 14 组先写好的 `removed.ui.test.ts`（7 个，等第 14 组删完才会通过）。
  已有测试文件只改了 `chat-helpers.ts`（加 `moor`、`filesContaining` 的锁文件例外）和 `ids.ts`（加 testid），没有删断言。
  场景对照（desktop-client）：
  - 上传文件 / 选择文件上传、同名文件已存在、拖放文件夹：`files.ui.test.ts` 同名用例；
  - 只上传用户选中的文件 / 选过的文件可以上传、请求上传没选过的文件：`files.ui.test.ts` 同名用例。白名单的判定在 `client/test/upload-allowlist.test.ts`；
  - 下载文件 / 下载一个文件：`files.ui.test.ts`；下载文件 / 文件名在本机不能用（含下载文件夹）：`files.int.test.ts`；
  - Skill、MCP 和插件管理 / 添加一个 Skill、删除一个 MCP 服务器、列出插件：`caps.ui.test.ts` 同名用例，命令行和名字检查在 `caps-cli.int.test.ts`；
  - MCP 凭据不经命令行、不回传 / 添加带 env 的 MCP 服务器、列出带 env 的 MCP 配置：
    - `caps-cli.int.test.ts`：命令行和 stdin、出错时去值；
    - `caps.ui.test.ts`：推给渲染进程的数据、详情、数据目录；
    - `client/test/vm-scripts/caps.linux.test.ts`：VM 上的列表脚本；
  - 按对话禁用 Skill 和 MCP 服务器 / 禁用后开对话、对话开始后不能改：`caps.ui.test.ts`；
  - 附加说明 / 新对话带上额外说明、改了说明不影响已有对话、设置页的提示：`caps.ui.test.ts`。
  13.0 的安全项：
  - S1 单元测试；
  - S2 `files.ui`「请求上传没选过的文件」；
  - S3、S5 `files.int`；
  - S4、S6 `caps-cli.int`；
  - S7 `caps-cli.int`、`caps.linux`、`caps.ui`。

## 14. 删除其余功能（desktop-client「删掉的功能」）

- [x] 14.1 派子代理按「删掉的功能」写场景测试，放在 `client/test/scenarios/desktop-client/removed.ui.test.ts`，按 `ids.ts` 和规格里的功能名查设置页、主菜单、斜杠命令列表和 `window.api`。整个文件只启动一次应用（10.5 的共用应用），各用例只查界面。验证：测试能运行，并且因为还没有删完而失败。

  结果：7 个用例，删除前全部失败（主界面、设置页、主菜单、斜杠命令列表、统计页里还有 SSH、tmux、远程控制、手机、拓展功能等词；`window.api` 和 IPC 通道里还有 tmux、plugins、relay 等）。
- [x] 14.2 按决策 11 的表删掉剩下的模块，每个模块一个提交：
  - 先处理别处对它的调用；
  - `notes.js` 里的主题切换挪走；
  - 汇率、防休眠、开机自启、模型版本列表、额度探测、Webhook、预览插件和商店、手机遥控、tmux 和终端视图一并删掉，连同 `preload.js` 里的函数和 `package.json` 里不再用的依赖、脚本。

  验证：
  - 每个提交后 `pnpm --filter @moor/client build` 和冒烟测试都通过；
  - 最后 `pnpm test:related client/src/ client/test/scenarios/desktop-client/removed.ui.test.ts` 通过；
  - 本组的场景测试全部通过。

  结果：
  - 删除提交：
    - tmux 和终端视图（含 vendor 里的 xterm）；
    - 手机遥控（remote.js、e2e.js、nacl、qrcode 和只给手机端用的脚本）；
    - Webhook；
    - 预览插件和商店（先单独提交 plugin-protocol.js 改名为 page-protocol.js，网页预览的 crpage:// 留在里面）；
    - 更新说明 notes.js 和 CHANGELOG.md（雾灰主题的一次性切换挪进 app.js 启动流程）；
    - 防休眠；开机自启；
    - 「检查更新」提示；切换服务器的残留。
  - 每个提交后都跑了 build 和 smoke.ui.test.ts，都通过。
  - 汇率、模型版本列表、额度探测在前面的组清理 servers.js、usage.js 时已经删掉。这次确认 main.js 和 preload.js 里没有对应的通道和函数，removed.ui.test.ts 的 IPC 用例也覆盖了。
  - 另加一个提交：主菜单和斜杠命令列表补上 ids.ts 里定的 testid（main-menu-button、main-menu、slash-menu、slash-item），removed.ui.test.ts 要用。

  实施时自定的：
  - 主题切换原来在启动 1.5 秒后由 notes.js 做，现在启动时直接做，界面测试一启动就是雾灰。
  - 保留的：
    - `haptic.js`：不在决策 11 的表里；
    - `power:wake`、`onWake`：睡醒后核对还在跑的对话；
    - `backgroundThrottling: false`：只改了注释；
    - `.pl-*` 样式：caps.js 的插件列表还在用。
  - `check-renderer.js` 去掉核对 `mobile/e2e.js` 的一段：mobile/ 早已不在，这段一直报错，现在脚本能跑通了。
  - `scripts/dist-test.sh`、`make-icon.py` 属于打包和图标，留给第 15 组处理。

  验证：
  - `pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过：41 个文件、267 个用例，220 秒；
  - removed.ui.test.ts 7/7 通过。
- [x] 14.3 提交前自查：对照本组规格，每个场景都有测试、测试名按「能力 / 需求 / 场景名」；`git diff` 里没有改弱的断言。验证：`pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过。

  结果：
  - 规格「删掉的功能」两个场景都有测试：「设置页和菜单」拆成主界面、设置页、主菜单、斜杠命令列表、/usage 五个用例；「渲染进程拿不到这些接口」拆成 window.api、IPC 通道两个用例。
  - 测试名按本目录的写法「需求 / 场景名」，能力由目录表示。
  - removed.ui.test.ts 提交（36404ff）后没有改过。
  - 门禁见 14.2 的验证。

## 15. 安全、品牌、打包和通知（desktop-client「外部链接和授权链接」「凭据不进日志和数据文件」「便携版」「通知」）

- [x] 15.0 主代理先读 `docs/review-and-testing.md`「审查循环」的安全审查必查项和 16.2 里本变更特有的安全项（外链、token 的保存和日志），按它们检查 15.1 的测试清单和 15.2 的做法，缺的补进本组任务。验证：本组任务里写明每个安全项在哪个测试里测。

  结果：本组涉及的安全项和测试位置。
  - **T1** 客户端 token 原文不进数据目录、`error.log` 和应用进程的 stdout/stderr。在 `secrets.ui.test.ts` 测：
    - 用正确 token 登录、对话、退出；
    - 另外用一个错的 token 登录失败一次，日志和数据目录里同样找不到它。错 token 也是凭据，连接错误的文字也走脱敏层（决策 3）。
  - **T2** MCP 的 env、headers 的值不进数据目录和日志。在 `secrets.ui.test.ts` 测。
  - **T3** 脱敏层的判定。在单元层 `client/test/scenarios/desktop-client/log-redact.test.ts` 测：
    - 按已知 token 精确替换；
    - 跨两次写入拼起来的 token 也被替换；
    - 不含 token 的文字原样输出。
  - **T4** 主进程只把 `http:`、`https:` 交给 `shell.openExternal`。在 `links.ui.test.ts` 测两种情况：
    - 点回复里的链接；
    - 渲染进程直接调 `window.api.openExternal('file:///…')`、`javascript:`，不能只靠渲染层判断。
  - **T5** 点链接后应用窗口不跳转（will-navigate、setWindowOpenHandler）。在 `links.ui.test.ts` 测。
  - **T6** `claude.ai`、`claude.com`、`anthropic.com` 的链接不显示授权卡片。在 `links.ui.test.ts` 测。
  - **T7** 打包后的主进程和 preload 代码里没有写注册表、开机自启、协议注册、快捷方式、跳转列表的接口。在 `package.ui.test.ts` 测，解开 asar 搜。
  - **不涉及的必查项**：
    - 分配关系校验：使用端不校验，由网关做；
    - 文件 RPC 路径穿越、命令拼接：前面的组已测，本组不改；
    - TLS 校验：前面的组已测，本组不改。

  定给 15.1 的接口（测试先按它写）：
  - 脱敏层 `client/src/main/log-redact.ts`：
    - `createRedactor()` 返回 `{ addSecret(value), redact(text), writer(sink) }`；
    - `writer(sink)` 返回 `{ write(chunk), flush() }`，替换成 `[REDACTED]`；
    - `write` 把末尾可能是某个秘密开头的一段留到下一次写入再判断，`flush` 写出留下的部分。
  - 打包脚本 `node client/scripts/dist.mts --out <目录>`：先构建，再用 electron-builder 出 Windows x64 zip 到这个目录。
- [x] 15.1 派子代理按这四条需求写场景测试，放在 `client/test/scenarios/desktop-client/`，逐个场景写明放在哪一层（决策 14）：
  - 日志脱敏的判定（按已知 token 替换、跨两次写入拼起来的 token）在单元层或集成层测；
  - `links.ui.test.ts`：用 `stubs` 的 `shell.openExternal`；
  - `secrets.ui.test.ts`：跑一段登录和对话之后扫描数据目录和日志，一个文件只启动一次应用；
  - `notify.ui.test.ts`：用 `stubs` 的 `Notification` 失败；
  - `package.ui.test.ts`：跑 `dist`，产物放到 `moor-test-*` 临时目录。打包本身慢，不受界面层 10 秒预算限制，在测试里注释写明。

  安全项「凭据不出现在日志和审计记录里」在 `secrets.ui.test.ts` 测：使用端这一侧的日志和数据文件；审计是 P2 的事。

  验证：测试能运行，并且因为还没有实现而失败。

  结果：5 个文件 13 个用例，实现前 12 个失败。
  - `log-redact.test.ts` 3 个：模块还没有。
  - `links.ui.test.ts` 4 个：
    - 回复里的链接没有 testid；
    - 主进程只放行 https，不放行 http；
    - 授权卡片没有 testid，`AUTH_HOST_RE` 还含 claude.ai。
  - `notify.ui.test.ts` 2 个：
    - 回复完成的系统通知默认关着；
    - 通知失败后回到前台没有应用内提示。
  - `package.ui.test.ts` 2 个：`dist.mts` 还没有。
  - `secrets.ui.test.ts` 1 个，实现前已通过：现有应用没有把这几个串写进数据目录、`error.log`、stdout/stderr。
    - 子代理确认了扫描本身有效：数据目录里扫得到网关地址；MCP 秘密确实传到了 `claude mcp add-json`；错 token 确实得到「token 不对」。
    - 这个用例守的是回归，脱敏层的判定由 `log-redact.test.ts` 测。

  测试工具的改动：
  - `stubs.cjs`：`Notification.show` 一律替换并记录，不真弹通知；`flashFrame` 记录后照常执行。
  - `launch.ts`：`MoorApp.output()` 返回主进程的 stdout、stderr。

  「窗口不在前台」的做法：用 CDP 关掉 Playwright 的焦点模拟，再在主进程开一个小窗口抢走焦点。
- [x] 15.2 实现决策 12 的外链和授权卡片、决策 3 的日志脱敏层，补单元测试：脱敏层按已知 token 精确替换；跨两次写入拼起来的 token 也被替换。验证：`pnpm test:related client/src/` 通过。

  结果：
  - 脱敏层 `log-redact.ts`：按秘密从长到短精确替换；`writer` 留下末尾可能是秘密开头的一段，退出时 `flush`。
    - 接到主进程的 stdout、stderr 和 `error.log`。
    - 登录时（包括失败的）和自动连接读出保存的 token 时各注册一次。
    - 单元测试 `client/test/log-redact.test.ts` 4 个，测边界：秘密的前缀互相重叠、分成多段写入、`flush`、空串。
  - 外链：主进程 `openExternalUrl` 只放行 `http:`、`https:`，窗口打开、跳转、`open:external` 三处都经过它。
  - 授权卡片：`AUTH_HOST_RE` 去掉 claude.ai、claude.com、anthropic.com。
  - 补测：`secrets.ui` 原来实现前就通过，守不住接线。
    - 让子代理补了三个用例，在主进程里把 token 写进 stdout、stderr 和 `error.log`：
      - 错 token；
      - 登录后；
      - 重启自动连接后。
    - 变异检查：
      - 去掉输出包装，3 个用例失败；
      - 去掉自动连接时的注册，重启的用例失败；
      - 去掉协议检查，「渲染进程直接调打开接口」失败；
      - 授权卡片的域名加回 claude.ai，「Claude 的登录链接」失败。
  - `pnpm test:related client/src/` 的结果合在 15.4 的门槛里。
- [x] 15.3 实现决策 13：
  - 品牌：产品名、`appId`、图标从 `openspec/changes/p1c-desktop-client/icon/` 拷进 `client/build/`；
  - `dist` 出 zip；
  - 删 `nsis` 和 `publish` 配置；
  - `setAppUserModelId`；
  - 通知的退路。

  验证：
  - 改代码时 `pnpm test:related <改动的文件...> <本组的场景测试文件...>` 通过；
  - 本组的场景测试全部通过。

  结果：
  - 通知：
    - 三类系统通知默认开（老用户已保存的设置不变）。
    - 系统不支持或通知 `failed` 时，窗口不在前台则闪任务栏，并告诉界面。
    - 界面记下最要紧的一条（等你回答 > 出错 > 回复完），回到前台时 toast 提示一次。
    - 变异检查：去掉 toast，「系统通知发不出来」失败。
  - 品牌：
    - 产品名 Moor，appId 和 `setAppUserModelId` 为 `io.moor.client`；
    - 界面上的「Claude 远程助手」都换成 Moor；
    - 临时粘贴目录改名 `moor-paste`。
  - 图标：
    - `client/build/` 换成 Moor 的 `icon.ico`、`icon.png`（1024）和 `moor-icon.svg`；
    - 窗口和托盘用 `src/renderer/img/moor-icon.png`（256）。原来的 `src/icon.png` 不在 `files` 里，打包后会找不到，所以挪进渲染层目录。
  - 打包：
    - `client/scripts/dist.mts` 先 bundle，再跑 electron-builder 出 zip；
    - `files` 另排除 `node_modules` 和 `out/*.map`。electron-builder 会把生产依赖带进 asar，排除后 asar 从 11M 降到 1.7M；
    - afterPack 除了图标，还把 exe 版本信息的 ProductName 等写成 Moor：`signAndEditExecutable: false` 时留的是 Electron；
    - 删掉 mac、dmg 配置和 Mac 签名（Mac 不构建），以及 `dist-test.sh`、`make-icon.py`；
    - 手动启动解出的 `Moor.exe`：窗口标题 Moor，stderr 为空。
  - 场景测试 `notify.ui` 2/2、`secrets.ui` 4/4、`links.ui` 4/4、`package.ui` 2/2（约 55 s）、`log-redact` 3/3 通过。
  - 没改：版本号仍是 claude-remote 的 1.10.4，产物名 `Moor-1.10.4-win-x64.zip`；规格和设计没规定版本号，留到 16.5 报告。
- [x] 15.4 提交前自查：对照本组规格，每个场景都有测试、测试名按「能力 / 需求 / 场景名」；`git diff` 里没有改弱的断言；15.0 列出的安全项逐条有测试。验证：`pnpm test:related client/src/ client/test/scenarios/desktop-client/` 通过。

  结果：
  - 规格的覆盖：
    - 「外部链接和授权链接」「凭据不进日志和数据文件」「便携版」「通知」的每个场景都有同名测试；
    - 「数据目录」的「默认的数据目录」在前面的组的 `userdata.test.ts`。
    - 「改到别的目录」当时漏了，原来误记成也在 `userdata.test.ts`。16.2 送审前对照时发现，补了 `userdata.ui.test.ts`。
  - `secrets.ui` 重写后，原有断言全部保留，只是变量 `be` 改名为 `backend`。
  - T1–T7 的测试位置同 15.0。
  - 门槛 47 个文件、286 个用例全部通过，耗时 315 s。

## 16. 收尾

- [x] 16.1 派子代理写端到端测试，放在 `packages/cli/test/e2e/p1c-agent.e2e.test.ts` 和 `client/test/e2e/desktop.e2e.test.ts`。照 `packages/cli/test/e2e/` 下 P0–P1b 端到端测试的做法，用真实 claude（haiku），覆盖以下几类：
  - **中转端**：
    - 工作目录的 `CLAUDE.md` 要求回复末尾带 `MOOR-CLAUDE-MD`，回复里有它（证明默认系统提示和 project 设置生效）；
    - `appendSystemPrompt` 要求带 `MOOR-APPEND`，回复里有它；
    - 思考文本非空；
    - 中途插话后会话能休眠；
    - 后台任务完成后 claude 自己开的一轮显示为 `running`；
    - `stopTasks` 停掉真实的后台任务；
    - 分叉：真实的 `getSessionMessages` 找得到分叉点、找不到时报 `NO_SUCH_CONVERSATION`；
    - 分叉后还没发消息就休眠，再发消息能正常回复；
    - 用工作目录的 `.mcp.json` 配一个 stdio 测试 MCP 服务器，`disabledMcpServers` 禁用它后 `init.tools` 里没有它的工具，另一个对话里有。
  - **桌面应用**：登录、收到回复、批准一次 Bash、上传和下载一个文件、切模型、停止、退出后重开接回、从一条回复分叉、继续一个历史对话。

  验证：在 `MOOR_E2E=1` 下能运行；不设时不收集。

  结果（b58f1ea）：
  - 两个文件按上面各条逐项写了用例，MCP 那一项另加了 stdio 测试服务器 `fixtures/moor-test-mcp-server.mjs`。
  - 不设 `MOOR_E2E` 时不收集；能不能运行在 16.4 验证。
  - 子代理估计可能不稳的几项：
    - MCP：`.mcp.json` 的服务器经工作目录的 `settings.local.json` 同意，没在 VM 上实测；
    - 两个标记：靠 haiku 遵守说明；
    - 后台任务完成后自开一轮的时机；
    - 切到 sonnet 时自动加的 `[1m]`。
- [x] 16.2 统一审查：按 `docs/review-and-testing.md`「审查循环」做功能审查和安全审查。送审前主代理先做场景对照：列出本变更三份规格的全部场景，逐个写上对应的测试文件和测试名，缺的先补上测试，对照表写进 `review.md` 开头交给审查子代理。改动从提案提交算起（`git diff <提案提交>..HEAD`），按模块拆给多个审查子代理：
  - `agent` 加 `packages/protocol`；
  - `client/src/main`；
  - `client/src/renderer`；
  - 测试和测试工具。

  安全审查还要查本变更特有的几项：上传白名单有没有绕过的入口；sandbox 是否在所有窗口都开着；exec 命令拼接有没有注入（MCP 名、插件名、Skill 名、工作目录）；MCP 凭据会不会进命令行和日志；token 的保存和日志。

  验证：本轮没有采纳的意见；`review.md` 记了每一轮。

  结果：审了 4 轮，返工 3 轮。第 4 轮仍有该采纳的意见（1 条补测试、3 条改注释、1 条加分支），按规则停下报告用户；用户决定做前 4 条、加分支的 H3 不做记进报告，做完不再开第 5 轮，直接进 16.3。各轮意见和处理见 `review.md`。
- [x] 16.3 用 merge 把最新的 main 合进分支，再跑 `pnpm test:full`。看一次最慢的 10 个用例，超预算又没有注释原因的记进 `review.md`。验证：全部通过。

  现状（2026-12-23 21:30）：
  - 2bcb382 上 `test:full` 全部通过；最慢的 10 个用例已记进 `review.md`（1e56317），不用再看。
  - 之后又有三处改动，要在最新提交上重跑一次 `test:full`：
    - 2dd33ff：notify-fallback.ui 的修改；
    - 39d6a9c：界面测试启动应用的期限，所有界面用例都经过它；
    - 38cb3cb：合进 main 的 4 个纯文档提交，这次不用再 merge main。
  - 跑之前确认宿主机空闲：
    - 没有本会话留下的后台命令和进程，按 PID 查；
    - 没有进程长期占满一个核（上次是 explorer）。有的话先报告用户处理，不结束不是自己启动的进程。
  - 跑的过程中不构建、不改代码。宿主机层又大批 5 秒超时的，按「全量测试失败时」拿 main 对照。

  结果（6a431bf，2026-12-23 21:34–21:45）：跑之前宿主机空闲，CPU 最高的进程 0.08 核，没有本会话留下的进程。`test:full` 全部通过：类型检查通过；宿主机层 177 个文件 2639 个测试（84 秒）；界面层 28 个文件 115 个测试（479 秒）；VM 26 个文件 92 个测试（73 秒）。跑完没有留下进程。
- [x] 16.4 需用户（已事先同意）：跑 `MOOR_E2E=1 pnpm test:e2e`。同一时间只跑一个端到端测试：开发 VM 上有别的变更在跑就等它跑完。验证：全部通过。

  发现问题要改代码的，按下面的顺序做：
  1. 改行为前先在 `review.md` 把各种情况列全；
  2. 改代码，单项测试按"改代码时"那一档跑；
  3. 派只读子代理审查这次的改动；
  4. 合回 main 的结果要测过，所以再跑一次 `test:full` 和端到端测试。

  结果（163455b，2026-12-23 21:49–21:54）：6 个文件 35 个测试全部通过，没有跳过，用时 289 秒。6 个文件包括本变更的 `p1c-agent.e2e.test.ts` 和 `desktop.e2e.test.ts`。日志里有一行"另一次 test:vm 正在使用 ~/moor-e2e"和一行 tar 写入错误，都来自 `vm.e2e.test.ts`「中转端运行期间 syncToVm 拿不到锁」，是这个用例故意制造的，不是失败。没有要改代码的问题。跑完没有留下进程。
- [x] 16.5 收尾说明：向用户报告，内容包括：
  - 完成了哪些功能；
  - 全量测试和端到端测试的结果；
  - 审查记录的位置；
  - `review.md` 里写着"记入 16.5 报告""待用户决定"的全部条目，包括：
    - 第 4 轮采纳的 H1、H2、H4、H5 和对应提交；
    - 没做的 H3；
    - 留给用户定的 R8、A2、F3 和 F2 的剩余部分；
    - 缺「引入」那一行的 9980b76；
    - 超预算又没有注释原因的慢用例；
  - 范围外发现的问题；
  - 便携版 zip 的位置。

  验证：报告已发出，等用户确认。

  结果：报告已发出（2026-12-23）。便携版用 `node client/scripts/dist.mts --out` 打到主仓库的 `.dev/dist/p1c-desktop-client/Moor-1.10.4-win-x64.zip`（不进仓库，删 worktree 后还在）。

## Workflow follow-up

- 用户确认后，在分支上归档变更（`/openspec-archive-change`）。
- 用 `git merge --no-ff` 合回 main。合并提交写明三样：变更名、包含的功能、全量测试和端到端测试的结果和审查记录的位置。
- 合并后删除分支和 worktree。
