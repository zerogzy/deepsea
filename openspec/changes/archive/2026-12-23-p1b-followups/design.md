# Design

## Context

动机见 proposal.md「Why」。现状：

- CLI 的 `upload`、`download` 在 SIGINT 时取消流，最多等 5 秒终止帧，`download` 删掉本地临时文件，以 130 退出（`packages/cli/src/transfer.ts`，p1b design.md 决策 14）。测试是 `packages/cli/test/scenarios/cli-client/transfer-ctrl-c.linux.test.ts`，规格里没有对应的场景，测试名带着审查意见编号 F-cli-2。
- 回复的显示（`packages/cli/src/render.ts`，p1b design.md 决策 14）：
  - 增量只在看到这条消息的 `message_start` 之后才显示；
  - 缺口（`onGap`）时调 `renderer.gap()`，之后的增量不再接着显示；
  - 完整的 assistant 消息到来时，显示它的文字里还没显示过的部分。
  
  所以补发从消息中间开始时，文字不会丢，而是到完整消息到来时整段出现。`render.test.ts` 有单元测试，场景层没有。
- client-core 的 `doSubscribe` 遇到 `STREAM_GAP` 时先调 `recoverFromGap`，再调自己接着订阅（`packages/client-core/src/client.ts`），所以连续几次缺口都会处理。`subscription_lost` 也走 `recoverFromGap` 和 `doSubscribe`。没有测试覆盖连续两次缺口。
- `pnpm test:vm` 把工作区打包，经 ssh 发给开发 VM，在 VM 里执行 `scripts/lib/test-vm-remote.sh`。
  - 这个脚本用 `${MOOR_VM_ROOT:-$HOME/moor-vm}` 作根目录，`$root/work` 放代码，用 `$root/lock` 加 `flock -n` 锁，拿不到锁以 75 退出。
  - 宿主机的 `scripts/test-vm.ts` 不传 `MOOR_VM_ROOT`，所有 worktree 都落到 `~/moor-vm`。
  - 端到端测试的 `syncToVm`（`packages/test-kit/src/vm.ts`）在脚本前加 `export MOOR_VM_ROOT="$HOME/moor-e2e" MOOR_VM_SYNC_ONLY=1`，和 `test:vm` 分开。

## Goals / Non-Goals

**Goals:**
- 规格的每个新场景都有测试，测试名和场景名对上。
- 不同 worktree 可以同时跑 `pnpm test:vm`，互不影响。

**Non-Goals:**
- 不改使用端、管理端、中转端的行为。
- 不改 `session-event-stream` 规格。
- 不改端到端测试的目录和"同一时间只跑一个"的规则。
- 不自动清理 VM 里的旧目录。

## Decisions

### 决策 1：Ctrl+C 只补场景，测试改名

行为和测试都已经有了，只补规格场景（见 specs/cli-client）。测试做两处改动：
- `describe` 改成 `cli-client / 上传文件 / 上传中按 Ctrl+C`、`cli-client / 下载文件 / 下载中按 Ctrl+C`，`test` 的名字去掉 `F-cli-2：` 前缀；
- 文件头的依据改成规格场景，F-cli-2 作为来源保留一句。

测试仍然是 `*.linux.test.ts`：Windows 上 `child.kill('SIGINT')` 直接结束进程，测不到 CLI 自己的处理。

### 决策 2：补发从消息中间开始时保持现在的显示方式

拿不到开头的增量先不显示，等这条消息的完整内容到来时，补上还没显示过的文字。

考虑过的另一种做法：先打一行"（前面部分已丢失）"，再接着显示半截增量。没有采用，原因是：
- 现在的做法不丢字，完整内容到来时就补齐了；
- 先显示半截增量的话，完整内容到来时，要么把前半段补在后半段后面，顺序错乱，要么前半段永远补不上（终端不能回头插入）；
- "有事件丢失"已经单独提示过一行。

代价：缺口之后，这条消息的文字要等完整内容到来才出现。SDK 每个内容块发一条完整的 assistant 消息，紧跟在这个块的增量后面，所以等待时间最多是一个内容块的生成时间。

场景测试用 `packages/cli/test/fake-agent.ts`（测试自己当中转端），序号和消息内容都由测试决定：
- 「补发从一条消息的中间开始」：CLI 用 `chat --session` 接上已有会话。订阅回 `STREAM_GAP`，接着订阅后先发两段增量，不发 `message_start`。等一会儿，断言标准输出里还没有文字；再发完整消息、`message_stop`、`result`，断言标准输出正好是这条消息的文字加结束标记。
- 「缺口落在一条消息的中间」：消息的文字是 `Hello world`。先发 `message_start` 和增量 `Hel`，等它显示出来；再发 `subscription_lost`。重新订阅后，增量 `lo ` 不发（模拟被挤出），直接发 `wor`、`ld`，然后是完整消息。断言标准输出正好是 `Hello world` 加结束标记。测试里先断言"已显示的 `Hel` 加上补发的 `world`"不是完整文字的前缀，确认中间确实丢了一段：没有丢的话，即使不调 `gap()`，输出也是对的，测不出东西。

变异检查（一次只改一处，确认对应的测试失败，再改回）：
- 去掉 `render.ts` 里"看到 `message_start` 才显示增量"的条件，「补发从一条消息的中间开始」失败；
- 去掉 `main.ts` 的 `onGap` 里的 `renderer.gap()`，「缺口落在一条消息的中间」失败。

### 决策 3：连续缺口沿用现在的实现，补两层测试

`doSubscribe` 遇到 `STREAM_GAP` 会递归订阅，不用改代码。补两层测试：

- client-core（`packages/client-core/test/client.int.test.ts`，用文件里已有的测试服务端）：
  - 两次 `STREAM_GAP`（`oldestSeq` 120、150）：`onGap` 依次收到 120、150；`session.subscribe` 的 `afterSeq` 依次是 0、119、149；`ready` 成功；之后序号 150 起的事件照常交给 `onEvent`。
  - 先 `subscription_lost`（120），重新订阅时回 `STREAM_GAP`（150）：`onGap` 依次收到 120、150，`afterSeq` 依次是 119、149。
- CLI 场景测试（`reconnect.int.test.ts`，用 `fake-agent.ts`）：规格里新增的两个场景。断言：
  - 标准错误里两行提示依次是 `seq 120`、`seq 150`；
  - 最后一次订阅的 `afterSeq` 是 149；
  - 之后的事件照常显示；
  - CLI 没有退出。

`fake-agent.ts` 现在只有回成功结果的 `reply`，需要时加一个回错误的帮手。

变异检查：把 `doSubscribe` 的 `STREAM_GAP` 分支改成每个订阅只处理一次缺口（`recoverFromGap` 里记下这个订阅处理过缺口，`STREAM_GAP` 分支见到记号就按其他错误交给 `onError`），四个新测试都失败。记号要记在 `recoverFromGap` 里、不分来源：只在 `STREAM_GAP` 分支里计数的话，「先 `subscription_lost` 再 `STREAM_GAP`」这条路径上 `STREAM_GAP` 分支本来就只走一次，测不出东西（实施时实测：只有两个"连续两次 `STREAM_GAP`"的测试失败）。

### 决策 4：test:vm 每个 worktree 用自己的 VM 目录

宿主机算出 `<slug>`，在 VM 脚本前加一行 `export MOOR_VM_ROOT="$HOME/moor-vm/<slug>"`。VM 里的目录是 `~/moor-vm/<slug>/work`，锁和依赖标记也在 `~/moor-vm/<slug>/` 下。

`<slug>` 的算法写在 `scripts/lib/vm-sync.ts`，由宿主机按 `REPO_ROOT` 计算：
- 名字部分：
  - 取 `REPO_ROOT` 的最后一段，转小写；
  - `[a-z0-9]` 以外的字符换成 `-`，连续的 `-` 合成一个，去掉首尾的 `-`；
  - 截到 32 个字符，再去掉末尾的 `-`；
  - 结果为空时用 `wt`。
- 哈希部分：`path.resolve(REPO_ROOT)` 的 SHA-256 十六进制的前 8 位。Windows 上先转小写，因为 Windows 的路径不分大小写，`C:\` 和 `c:\` 是同一个目录。
- 两部分用 `-` 连起来，例如 `moor-p1b-followups-3f9a0c1d`。

为什么这样算：
- 名字部分是给人看的，在 VM 里能认出是哪个 worktree；
- 哈希部分区分不同位置的同名目录。

其他做法：
- 用分支名：切分支后目录就变了，要重装依赖；分支名里还有 `/`。
- 在 `.dev/` 里存一个随机 ID：多了一份状态，`.dev/` 被删就换了目录。
- 不分目录，拿不到锁时排队等：几个 worktree 轮流覆盖同一个工作目录，依赖清单不同时每次都重装，而且还是串行。

`<slug>` 会拼进 shell 文本。生成脚本的函数先检查 `<slug>` 符合 `^[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{8}$`，不符合就抛错，不发出去。`test-vm-remote.sh` 文件头"不拼接任何外部输入"一句，改成写明只拼这一行，以及拼之前的检查。

`test-vm-remote.sh` 去掉默认目录：没有 `MOOR_VM_ROOT`（未设置或为空）时，在标准错误说明原因，以 2 退出，不创建任何目录。这样漏传的调用方会直接失败，不会悄悄用回共用目录。`syncToVm` 本来就传了 `MOOR_VM_ROOT`，不受影响。

`pnpm test:vm` 开始时在标准输出打印一行 `test:vm: VM 目录 ~/moor-vm/<slug>`。

和旧版共存：
- 还没合进本变更的 worktree 跑 `test:vm` 时，仍然用 `~/moor-vm/work` 和 `~/moor-vm/lock`；
- 新版的 `<slug>` 总以 `-<8 位十六进制>` 结尾，不会是 `work`，所以两种布局可以同时存在；
- 旧版脚本只清理 `~/moor-vm/work` 下的文件，碰不到新目录。

清理：脚本不自动删旧目录，旧版的 worktree 可能还在用。`docs/dev-vm.md` 写明：
- 所有 worktree 都合进本变更后，可以手动删 `~/moor-vm/work`、`~/moor-vm/lock`、`~/moor-vm/deps-stamp`；
- 删掉一个 worktree 后，可以手动删它对应的 `~/moor-vm/<slug>`。

单元测试（`scripts/lib/vm-sync.test.ts`）：
- `<slug>` 的算法：
  - 普通目录名；
  - 含大写、空格、中文、`.` 的目录名；
  - 全是非法字符的目录名，得到 `wt-<哈希>`；
  - 超过 32 个字符的目录名；
  - 不同父目录下的同名目录得到不同的 `<slug>`；
  - Windows 上只差大小写的两个路径得到相同的 `<slug>`（平台作为参数传入，宿主机上就能测）；
  - 结果都符合上面的正则。
- 生成的脚本：第一行是 `export MOOR_VM_ROOT="$HOME/moor-vm/<slug>"`，后面是原脚本；`<slug>` 里含 `"`、`$`、空格、换行时抛错。

Linux 测试（`scripts/lib/test-vm-remote.linux.test.ts`）：没有 `MOOR_VM_ROOT` 时以 2 退出，标准错误里有说明，`HOME` 下没有新建目录。

验证并发（任务 3.3）：
- 用 `git worktree add --detach` 在 `C:\Users\12953\Desktop\moor-test-vm-check` 建一个临时 worktree，指向本分支的当前提交；
- 和本变更的 worktree 同时跑 `node scripts/test-vm.ts`。`test-vm.ts` 只用 Node 自带的模块，临时 worktree 不用装依赖；
- 两边都以 0 退出，打印的 VM 目录不同；
- 之后删掉临时 worktree，以及 VM 里它对应的 `~/moor-vm/<slug>`。

## Risks / Trade-offs

- [开发 VM 只有 2 个 CPU、4 GB 内存，几个 `test:vm` 同时跑时测试变慢，可能撞上测试里的超时] → 任务 3.3 实测两个同时跑。出现超时不放宽超时、不加重试：先按 lessons「负载下的偶发超时」在被测代码里计时，查清原因，再报告用户（可能要给 VM 加 CPU 或内存）。
- [每个 worktree 第一次跑要在新目录里装一次依赖，VM 磁盘上多几份 `node_modules`] → pnpm 从共用的 store 硬链接，占用不大；删掉 worktree 后按 `docs/dev-vm.md` 手动删对应目录。
- [新测试暴露出现有实现的缺陷] → 在本变更里修。按修 bug 的规则写提交说明，写上引入问题的提交；修法不改变规格的要求，不用停下问用户。
- [决策 2 的变异检查依赖测试数据的形态] → 测试里先断言这个形态，见决策 2。
