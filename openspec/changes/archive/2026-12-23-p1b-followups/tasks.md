# Tasks

每组是一个功能，组内的做法：
1. 先由子代理按规格写场景测试；
2. 再写实现和单元测试；
3. 单项测试（`pnpm test:related <改动的文件...> <本组的场景测试目录>`）通过后一起提交，tasks.md 的勾选随这次提交；
4. 接着做下一组，不逐组审查。

全部完成后在第 4 组统一审查。审查记录写进本变更目录的 `review.md`。标"需用户"的任务，要先经用户同意或由用户完成；本变更没有这类任务。

本变更补测试的行为，P1b 大多已经实现了，所以场景测试的验证不是"因为还没有实现而失败"，而是：测试通过，并且 design.md 列出的变异检查能让它失败。新测试如果没通过，说明现有实现有缺陷，按 design.md「Risks」的做法在本变更里修。

每次提交前跑 `npx tsc --noEmit -p .`，只改测试也要跑。

## 1. 上传、下载按 Ctrl+C（cli-client 的「上传文件」「下载文件」）

- [x] 1.1 派子代理按 `specs/cli-client` 的「上传中按 Ctrl+C」「下载中按 Ctrl+C」，按 design.md 决策 1 修改 `packages/cli/test/scenarios/cli-client/transfer-ctrl-c.linux.test.ts`：
  - `describe` 改成 `cli-client / 上传文件 / 上传中按 Ctrl+C`、`cli-client / 下载文件 / 下载中按 Ctrl+C`；
  - `test` 的名字去掉 `F-cli-2：` 前缀；
  - 文件头的依据改成这两个规格场景，保留一句说明来自审查意见 F-cli-2；
  - 断言和测试步骤都不改。

  验证：
  - `git diff` 里这个文件只改了 `describe`、`test` 的名字和文件头注释；
  - `npx tsc --noEmit -p .` 退出码为 0；
  - `pnpm test:vm` 退出码为 0，输出里这两个用例按新名字通过。

## 2. 补发从消息中间开始和连续缺口（cli-client 的「断线自动重连并补发」；client-core）

- [x] 2.1 派子代理按 `specs/cli-client`「断线自动重连并补发」里新加的 4 个场景，在 `packages/cli/test/scenarios/cli-client/reconnect.int.test.ts` 补场景测试：
  - 4 个场景：「接着订阅时又超出保留范围」「收到事件丢失的通知后接着订阅又超出保留范围」「补发从一条消息的中间开始」「缺口落在一条消息的中间」；
  - 中转端用 `packages/cli/test/fake-agent.ts`，做法和断言按 design.md 决策 2、3；
  - 需要时在 `fake-agent.ts` 加一个回错误响应的帮手；
  - 「缺口落在一条消息的中间」先断言测试数据的形态（决策 2）。

  已有场景的测试不动。

  验证：
  - 4 个测试都能运行；
  - 记下哪些通过、哪些没通过，没通过的交给 2.3。

  结果：4 个都通过（`reconnect.int.test.ts` 9/9）。`fake-agent.ts` 加了 `replyError`。
- [x] 2.2 按 design.md 决策 3 在 `packages/client-core/test/client.int.test.ts` 加两个单元测试：连续两次 `STREAM_GAP`；`subscription_lost` 之后接着订阅时返回 `STREAM_GAP`。用文件里已有的测试服务端。

  验证：两个测试都能运行，记下结果，交给 2.3。

  结果：两个都通过。
- [x] 2.3 变异检查和收尾：
  - 2.1、2.2 有没通过的：先查清是现有实现的缺陷还是测试写错了。
    - 实现的缺陷在这里修，提交说明按修 bug 的规则写，写上引入问题的提交；
    - 测试写错的，回到对应任务改测试，不改断言迁就实现。
  - 按 design.md 决策 2、3 做三处变异检查。一次只改一处，跑对应的测试，确认失败，再改回：
    - 去掉 `packages/cli/src/render.ts` 里"看到 `message_start` 才显示增量"的条件：「补发从一条消息的中间开始」失败；
    - 去掉 `packages/cli/src/main.ts` 的 `onGap` 里的 `renderer.gap()`：「缺口落在一条消息的中间」失败；
    - 把 `packages/client-core/src/client.ts` 里 `doSubscribe` 的 `STREAM_GAP` 分支改成每个订阅只处理一次缺口（记号记在 `recoverFromGap` 里，见 design.md 决策 3）：2.1 的两个连续缺口场景和 2.2 的两个单元测试都失败。

  验证：
  - 三处变异各自让列出的测试失败，结果写进本任务下面；
  - 改回后 `git diff` 里没有变异留下的改动；
  - 本能力的全部场景测试通过：`pnpm test:related packages/cli/src/render.ts packages/cli/src/main.ts packages/client-core/src/client.ts packages/client-core/test/client.int.test.ts packages/cli/test/scenarios/cli-client` 退出码为 0。本组没有改 Linux 测试，那部分在 1.1 已经跑过；
  - `npx tsc --noEmit -p .` 退出码为 0。

  结果：
  - 2.1、2.2 没有失败的测试，没有发现实现缺陷。
  - 变异 1（render.ts 去掉 `this.current !== undefined` 对显示的限制）：「补发从一条消息的中间开始」失败，「缺口落在一条消息的中间」也失败（`gap()` 清掉当前消息后同样靠这个条件）。
  - 变异 2（main.ts 的 `onGap` 去掉 `renderer.gap()`）：「缺口落在一条消息的中间」失败，其余通过。
  - 变异 3：按原写法（只在 `STREAM_GAP` 分支里计数）只有两个"连续两次 `STREAM_GAP`"的测试失败；按修正后的 design.md 决策 3（记号记在 `recoverFromGap`）四个都失败。
  - 改回后 `git status` 里 src 没有改动；`pnpm test:related`（上面的文件加 `packages/cli/test/fake-agent.ts`）24 个文件 192 个用例通过；`pnpm exec tsc --noEmit -p .` 退出码 0（`npx tsc` 在本机解析错路径，main 上也一样，用 `pnpm exec` 代替）。

## 3. test:vm 每个 worktree 用自己的 VM 目录（不写场景测试：开发用的测试脚本，没有规格场景）

- [x] 3.1 按 design.md 决策 4 实现：
  - `scripts/lib/vm-sync.ts`：
    - 加计算 `<slug>` 的函数，平台作为参数，默认 `process.platform`；
    - 加生成 VM 脚本的函数：先检查 `<slug>`，再在 `readRemoteScript()` 前加 `export MOOR_VM_ROOT="$HOME/moor-vm/<slug>"` 一行。
  - `scripts/test-vm.ts`：用这两个函数生成脚本，开始时打印 `test:vm: VM 目录 ~/moor-vm/<slug>`。
  - `scripts/lib/test-vm-remote.sh`：
    - 没有 `MOOR_VM_ROOT`（未设置或为空）时，在标准错误说明原因，以 2 退出，不创建目录；
    - 更新文件头里关于默认目录和"不拼接任何外部输入"的说明。
  - `scripts/test-vm.ts` 的文件头写明 VM 目录的规则。
  - 单元测试写在 `scripts/lib/vm-sync.test.ts`，Linux 测试写在 `scripts/lib/test-vm-remote.linux.test.ts`，各项按决策 4。

  验证：
  - `pnpm test:related scripts/lib/vm-sync.ts scripts/test-vm.ts scripts/lib/vm-sync.test.ts` 退出码为 0；
  - `npx tsc --noEmit -p .` 退出码为 0；
  - `pnpm test:vm` 退出码为 0：
    - 输出里有一行 `test:vm: VM 目录 ~/moor-vm/moor-p1b-followups-<8 位十六进制>`，在测试输出之前；
    - `ssh moor-dev ls ~/moor-vm/<slug>` 能看到 `work`、`lock`、`deps-stamp`；
    - `test-vm-remote.linux.test.ts` 的新用例通过。

  结果：`pnpm test:related scripts/lib/vm-sync.ts scripts/test-vm.ts scripts/lib/vm-sync.test.ts` 退出码 0（97 个文件 709 个用例）；`pnpm exec tsc --noEmit -p .` 退出码 0；`pnpm test:vm` 退出码 0，第一行输出 `test:vm: VM 目录 ~/moor-vm/moor-p1b-followups-5184c844`，21 个文件 71 个用例通过（`test-vm-remote.linux.test.ts` 13 个，含新的 2 个）；`ssh moor-dev ls -a ~/moor-vm/moor-p1b-followups-5184c844` 有 `work`、`lock`、`deps-stamp`。见提交 d385603。
- [x] 3.2 改文档和注释里写着 `~/moor-vm/work` 的地方：
  - `docs/dev-vm.md`：
    - 第 1 节表格「VM 里的工作区」一行，改成 `~/moor-vm/<slug>/work`，写明 `<slug>` 的组成，以及 `pnpm test:vm` 开始时会打印它；
    - SDK 验证和录制的两条 `ssh moor-dev 'cd ~/moor-vm/work && ...'` 改成用 `<slug>`；
    - 加一段清理说明（决策 4「清理」）。
  - 注释：`scripts/sdk-spike.ts`、`packages/test-kit/src/recording.ts`、`packages/test-kit/src/vm.ts`。

  这些改动都是文字，合成一个提交，和 3.1 的代码分开。

  验证：
  - `git grep -n "moor-vm/work"` 只剩两类：
    - `docs/dev-vm.md` 清理说明里提到的旧目录；
    - `packages/test-kit/test/redact.test.ts` 里作为脱敏测试数据的路径（不改）；
  - `npx tsc --noEmit -p .` 退出码为 0。

  结果：`git grep -n "moor-vm/work"` 在代码和 docs 里只剩上面两类；另外是本变更自己的 proposal.md、design.md、tasks.md 描述旧目录的地方（说明变更内容，不改）。`pnpm exec tsc --noEmit -p .` 退出码 0。
- [x] 3.3 按 design.md 决策 4「验证并发」，两个 worktree 同时跑 `test:vm`：
  - 在 `C:\Users\12953\Desktop\moor-test-vm-check` 用 `git worktree add --detach` 建临时 worktree，指向本分支当前的提交；
  - 和本变更的 worktree 同时跑 `node scripts/test-vm.ts`；
  - 跑完删掉临时 worktree（`git worktree remove`），以及 VM 里它对应的 `~/moor-vm/<slug>`。

  出现超时或其他偶发失败时，按 design.md「Risks」的第一条处理，不放宽超时、不加重试。

  验证：
  - 两次都以 0 退出，打印的 VM 目录不同，两次的用时写进本任务下面；
  - `git worktree list` 里没有 `moor-test-vm-check`；
  - `ssh moor-dev ls ~/moor-vm` 里没有它的目录。

  结果：
  - 第一次同时跑（临时 worktree 在 7a31c87）：本 worktree 以 0 退出（75 秒）；临时 worktree 以 1 退出（79 秒），`scripts/lib/e2e-vm-agent.linux.test.ts`「给了 reclaim」报 `Unexpected end of JSON input`。原因：假中转端用 `copyFileSync` 直接拷到测试轮询的路径，目标先建出、后写内容，测试见到文件就读，负载高时读到空文件。是测试自己的竞态（引入：e3c995b），和 VM 目录无关。修正见 6d4557d（先写临时文件再改名），没有放宽超时、没有加重试。
  - 修正后重跑（两边都在 6d4557d）：两次都以 0 退出，都是 77 秒，各 21 个文件 71 个用例通过；打印的 VM 目录分别是 `~/moor-vm/moor-p1b-followups-5184c844`、`~/moor-vm/moor-test-vm-check-bb8a36df`。
  - 另外验证了同一个 worktree 同时跑两次：后一次以 75 退出，提示另一次正在使用 `~/moor-vm/moor-test-vm-check-bb8a36df`；前一次以 0 退出。
  - 已删掉临时 worktree（`git worktree list` 里没有它）和 VM 里的 `~/moor-vm/moor-test-vm-check-bb8a36df`（`ls ~/moor-vm` 只剩 `deps-stamp`、`lock`、`moor-p1b-followups-5184c844`、`work`）。

## 4. 收尾

本变更没有只能在端到端测的场景，也不是阶段的收尾（P1 的端到端测试在 P1c 收尾时跑），所以不写也不跑端到端测试。

- [x] 4.1 统一审查：按 `docs/review-and-testing.md`「审查循环」做功能审查和安全审查，改动从提案提交算起（`git diff <提案提交>..HEAD`）。量小，功能、安全各派一个审查子代理。记录写进 `review.md`。

  安全审查除了必查项，还要查：
  - `<slug>` 拼进 shell 文本之前的检查不能被绕过：目录名里含引号、`$`、反引号、换行、非 ASCII 字符时，要么被过滤掉，要么抛错；
  - VM 脚本没有 `MOOR_VM_ROOT` 时不会落到 `$HOME` 或 `/` 下面去删文件；
  - 新测试只结束自己启动的进程，只碰自己的临时目录和 `moor-test-` 前缀的资源，用的是假凭据。

  验证：本轮没有采纳的意见。

  结果：第 1 轮采纳 F2、F3、S1（5b126f6、9ab8d84），不采纳 F1；第 2 轮只有 R2-1（可不改，不采纳），没有采纳的意见，通过。详见 review.md。
- [x] 4.2 用 merge 把最新的 main 合进分支，再跑 `pnpm test:full`。验证：全部通过。

  结果：main 没有新提交（仍是 3c02782），merge 为 Already up to date。`pnpm test:full` 退出码 0，用时 113 秒：类型检查通过；宿主机 139 个文件 2078 个用例通过；`test:vm`（VM 目录 `~/moor-vm/moor-p1b-followups-5184c844`）21 个文件 71 个用例通过。
- [x] 4.3 向用户报告。内容：
  - 完成了哪些事；
  - 变异检查和并发验证的结果；
  - 全量测试的结果；
  - 审查记录的位置；
  - 过程中有没有改设计、修了哪些缺陷。

  验证：用户回复确认。

  结果：2026-12-23 已向用户报告，用户确认归档并合回 main。

## Workflow follow-up

- 用户确认后，在分支上归档变更（`/openspec-archive-change`），再用 `git merge --no-ff` 合回 main，删掉分支和 worktree。
- 合并提交的说明写明：变更名、包含的功能、全量测试的结果（没有端到端测试）、审查记录的位置。
- 合回 main 后，其他 worktree 合进 main 才会用上自己的 VM 目录；还没合的照旧用 `~/moor-vm/work`，两者可以同时存在。
