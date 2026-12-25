# Tasks

## 怎么做

**每组的做法**

每组是一件事，组内先写场景测试（有的话）、再做实现和单元测试，单项测试通过后一起提交，tasks.md 的勾选随这次提交，接着做下一组，不逐组审查。审查记录写进本变更目录的 `review.md`。标"需用户"的任务要先经用户同意或由用户完成；本变更里标了"需用户"的都已经同意（见下），做到时不用停。

- 涉及安全的组（第 4 组），先读 `docs/review-and-testing.md`「审查循环」的安全审查必查项和 design.md 决策 9、10。
- 场景测试由子代理写：只看本变更的 specs、design.md 和公共测试工具，不看实现。
- 每个提交前都跑 `npx tsc --noEmit -p .`，只改测试也跑。
- 本机并发加 `--maxWorkers=4`。本机因为宿主机负载超时的用例，单独重跑那个文件一次用来判断；单独跑通过的记进 `review.md`，由 CI 判定，不放宽期限、不加重试。
- 改名用 design.md 决策 4 的工具做；工具之外的手工修改用 Edit 或 Write。不另写一次性脚本。
- 改名不改行为。测试文件里除了名字之外的每一处改动，都要在 `review.md`「实施中自己定下的事项」里写明原因；不改弱断言、不加 skip、不删测试、不放宽期限。

**审查**

全部完成后在第 8 组统一审查，按 `docs/review-and-testing.md`「审查循环」做。

**用户已同意的事**（2026-12-25），做到时不用停：

- 改 `CLAUDE.md` 和 `docs/review-and-testing.md` 里的名字和前缀规则（只换名字，不改规则的意思）；
- 重建三层镜像（后台跑；只碰构建器自己建的构建 VM 和 `.dev\vm-images`）；
- 全量测试通过、镜像建成、自查没问题后，直接归档、合回 main、推送、清理，再把结果发给协调会话。

**不做的事**

- 端到端测试不跑（用户 2026-12-25 决定）。端到端测试文件里的名字照样替换，不删、不加 skip。
- 不录制真实 claude，不动录制文件。
- 不碰开发 VM 的名字、用户和登录，不升级它上面的 claude。
- 不碰宿主机上别的 VM、交换机和用户自己的 frpc。
- 不删仓库外面留下的旧名字资源（design.md 决策 12），只在收尾报告里列出。

**拿不准的时候**

不停下来等用户。用 `orca orchestration ask` 把问题发给协调会话（实施提示词里有它的会话 ID），写清选项和你的推荐；等回复的时候接着做不依赖答案的任务。

## 1. 改名工具（design 决策 2、4）

不写场景测试：这一组是工具，规格场景在第 7 组用它；单元测试照写。

- [x] 1.1 `scripts/lib/old-name.ts` 和例外表：三条替换规则（决策 1）、例外表（决策 2 的每一行，回放录制的测试文件列表先留空，第 4 组填）、`scan`、`apply`、`verify` 的库函数。按决策 4 的要求写（不用 `String.replace(a, b)`；只处理 `git ls-files` 的文件；跳过二进制；按字节读写、保留换行）。验证：单元测试通过，至少覆盖：三种大小写各替换对；一行里有多处；替换串和原文里有 `$&`、`` $` `` 时照字面处理；CRLF 和文件末尾没有换行的文件替换后换行不变；二进制文件不动；例外的四种放行方式（整个目录、整个文件、任何文件里的 `moor-dev`、只放行录制里出现过的写法）各有一个放行用例和一个不放行的反例；`verify` 对"纯机械替换"的 diff 报没有手工改动，对多改了一个字的 diff 报出那一行，对改了文件名的报出改名。
- [x] 1.2 `scripts/old-name.ts` 命令行和 `package.json` 里的 `old-name` 脚本：`scan [--summary]`、`apply [路径...]`、`verify <起点>[..<终点>]`（不给终点时拿工作区比）。验证：不带命令、未知命令、`verify` 的范围写错、路径不存在，都以非 0 退出并打印用法（实际各跑一遍）；`pnpm old-name scan --summary` 在这时退出码 1，合计和 design.md Context 里的数量级对得上（约 4400 行）。
- [x] 1.3 提交前自查：`pnpm check` 带上这一组新加的文件；工具自己的源文件和测试已经在例外表里或不含旧名字的字面量。验证：`pnpm check` 通过。提交（`repo:`）。

## 2. 主规格里的名字（design 决策 6）

不写场景测试：只换名字，不改需求。

- [x] 2.1 `pnpm old-name apply openspec/specs`。验证：`pnpm old-name verify HEAD` 对工作区的结果（或提交后 `verify HEAD~1..HEAD`）是没有手工改动；`pnpm old-name scan` 在 `openspec/specs` 下没有发现；`openspec validate --specs --strict` 通过；`git diff --stat` 的增删行数相等。
- [x] 2.2 通读 diff 里场景名和需求名被替换的行，记下它们（第 4 组核对测试名跟着变了）。提交（`openspec:`，说明里写明只含工具的输出、依据决策 6）。

## 3. 文件改名

不写场景测试：只改文件名和引用它们的路径。

- [x] 3.1 `git ls-files | grep -i moor` 列出文件名带旧名字的（不含例外目录），逐个 `git mv` 成新名字（决策 1 的规则）。连带改引用这些文件名的路径（代码、测试、打包配置、provision 脚本里的源文件路径），不改别的内容。验证：`git ls-files | grep -i moor` 只剩例外目录里的；`npx tsc --noEmit -p .` 通过；`pnpm test:related` 带上引用了这些文件的测试，通过；`git status` 里这些文件显示为 renamed。
- [x] 3.2 提交（标题写主要的模块，正文列出全部改名的文件）。

## 4. 代码、测试和配置里的名字：product-naming「旧名字的凭据和环境变量不再有效」

- [x] 4.1 先读 `docs/review-and-testing.md`「审查循环」的安全审查必查项，和 design.md 决策 9、10。
- [x] 4.2 派子代理写 product-naming「旧名字的凭据和环境变量不再有效」的场景测试。材料：`pnpm spec:brief rename-to-deepsea 4` 的输出。每个场景的去处：
  - 「旧前缀的接入凭据」「旧前缀的登录凭据和票据」「旧名字的后台 cookie」「旧名字的后台请求头」：集成层，`manager/test/scenarios/product-naming/`；
  - 「只设了旧名字的环境变量」：集成层，`packages/cli/test/scenarios/product-naming/`；
  - 「审计按新前缀脱敏」：单元层，`manager/test/scenarios/product-naming/`；
  - 「使用端日志按新前缀脱敏，切成两段写也一样」：单元层，`client/test/scenarios/product-naming/`，切分点用循环取遍，不抽样。
  测试名写完整的字面量（不用模板拼，lessons）。这些文件要拿旧名字当输入：在例外表里按写法放行（只放行当输入用的那几种旧写法），写完先 `git add`，让 4.3 的 `apply` 能照常替换它们引用的辅助函数名。验证：测试能运行，并且失败（这时旧前缀还是合法的、新前缀还不认）。
- [x] 4.3 `pnpm old-name apply`（全部受管文件）。然后：
  - `pnpm install`（不带 `--frozen-lockfile`）重新生成 `pnpm-lock.yaml`，看 diff 只有包名的变化、没有版本变化；
  - 工作区的 `.dev\` 重新生成（`node scripts/dev-init.ts --force`，先按决策 12 确认它不动 `.dev\vm-images`）；
  - 按决策 9 逐类 grep 并处理：按前缀逐字符写的正则、写死的长度、拿旧名字造的词、有长度上限的名字、排序和比较。每一处记进 `review.md`；
  - 按决策 10 逐端核对凭据和脱敏；
  - 填例外表里"回放录制的测试"的文件列表（决策 7 的判断办法），把这些文件里和录制内容相同的字面量改回去。
  验证：`npx tsc --noEmit -p .` 通过；`pnpm old-name scan --summary` 剩下的只在文档（第 6 组）里。
- [x] 4.4 镜像输入通读（决策 11）：读一遍 `manager/hyperv/autoinstall`、`provision`、`guest` 下替换后的文件，确认没有要手改的，然后做 5.1（后台），不等它。验证：5.1 已经开始。
- [x] 4.5 跑测试，各一遍：`pnpm test:host --maxWorkers=4`、`pnpm test:ui`、`pnpm test:vm`（开发 VM 上会新建 `~/deepsea-vm/<slug>`，第一次要装依赖）。失败的逐个看：改名引起的就修；本机负载引起的超时按开头的规定处理。验证：三个命令都通过，或者剩下的失败都已单独重跑通过并记进 `review.md`；4.2 的场景测试全部通过；`client/src/main/log-redact.ts` 的分片保留规则做变异检查（去掉某一个前缀长度的保留，对应切分点的用例失败；恢复后 `git diff` 确认还原）。
- [x] 4.6 提交前自查：
  - `pnpm old-name verify HEAD` 对工作区列出的手工改动，和准备写进提交说明的清单逐条对上；
  - 测试文件的删除行里没有被改弱的断言（`git diff` 里看）；
  - 2.2 记下的场景名、需求名，对应的测试名跟着变了；
  - 按安全审查必查项过一遍：凭据没有进日志、审计、错误信息；测试里是假凭据；"只碰测试前缀"的护栏测试仍然通过；
  - `pnpm scan:secrets`（输出重定向到文件，单独取退出码）是 0；不是 0 按决策 10 处理。
  验证：以上各项都满足。提交：一个提交，标题用主要的模块，正文写机械替换的文件数和行数、逐条列出手工修改、跑了哪些测试。
- [ ] 4.7 推一次分支跑 CI，不等后面的组（推送前再跑一次 `pnpm scan:secrets`）。CI 有失败的，拿 main 对照，是改名引入的按 bug 修（单独提交，写 `引入：<4.6 的提交>`）。验证：这次推送的提交上 workflow 的所有 job 都成功，或者失败的原因已经查明并修了。

## 5. 重建镜像（design 决策 11）

不写场景测试：镜像构建不是规格场景，是对改名的一次真实验证。需用户：已同意。

- [ ] 5.1 在后台建 base 和 router 镜像（在 4.4 之后开始）。之后如果又改了 `manager/hyperv/autoinstall`、`provision`、`guest`，停掉重建。验证：`.dev\vm-images` 里有新哈希的 base、router 镜像和清单；构建日志里没有失败的步骤。
- [ ] 5.2 4.6 提交之后建 agent 镜像（它的输入包含中转端的包）。验证：`.dev\vm-images` 里有新哈希的 agent 镜像和清单；清单里的用户、目录、服务名是新名字。
- [ ] 5.3 构建失败时先查原因：改名引入的就修（单独提交，写引入的提交），修完重建；不是改名引入的，把日志里的失败步骤发给协调会话。验证：三个镜像都建成，或者协调会话已经回复怎么办。

## 6. 文档

不写场景测试：文档。

- [x] 6.1 `pnpm old-name apply docs README.md THIRD_PARTY_NOTICES`（存在的才带；`docs/lessons.md`、`docs/lessons-summary.md` 先不带）。手工部分：`docs/dev-vm.md`（整个文件放行）里提到脚本所建目录的地方改成新名字，机器本身的名字和用户不动；`docs/architecture.md` 加一句"2026-12-25 由 Moor 改名为 DeepSea"；`docs/hyperv.md`、`docs/operations.md` 里的命令和资源名读一遍，确认和代码里的新名字一致（交换机名、防火墙规则名、环境变量、服务名）。验证：`pnpm old-name scan` 在 `docs/`（除两份踩坑记录）下没有发现；文档里引用的命令、文件路径在仓库里都存在（逐个 grep）。提交（`docs:`）。
- [ ] 6.2 `CLAUDE.md` 和 `docs/review-and-testing.md`（需用户：已同意）：标题、`~/moor-e2e`、`moor-test-` 前缀、`MOOR_E2E`。只换名字，不改规则的意思。验证：`pnpm old-name verify` 对这两个文件是没有手工改动。单独提交（`docs:`，说明里写明用户 2026-12-25 同意）。
- [ ] 6.3 `docs/lessons.md` 和 `docs/lessons-summary.md` 里的名字：`pnpm old-name apply` 这两个文件。单独提交（`docs:`）。本变更里自己踩的坑另外追加、另外提交。验证：`pnpm old-name scan` 在这两个文件里没有发现。

## 7. 守卫：product-naming「仓库里只用新名字」

- [ ] 7.1 派子代理写 product-naming「仓库里只用新名字」的四个场景测试，单元层，放 `scripts/test/scenarios/product-naming/`（确认 vitest 能收集到）。材料：`pnpm spec:brief rename-to-deepsea 7` 的输出和 `scripts/lib/old-name.ts` 的函数签名。「扫描通过」对真实仓库扫描；另外三个在临时目录里造文件测。「扫描通过」要读全部受管文件，超过单元层 0.1 秒的预算，在测试里注释写明原因。验证：四个测试通过（这时仓库已经改完）。
- [ ] 7.2 例外表定稿：每条有原因；没有用到的条目删掉；"回放录制的测试"的文件列表里每个文件都确实有和录制相同的字面量。验证：`pnpm old-name scan` 退出码 0。
- [ ] 7.3 变异检查（一次只做一处，做完用 `git diff` 确认还原）：往一个不在例外里的受管文件加一行旧名字，「扫描通过」失败；从例外表去掉"任何文件里的 `moor-dev`"那一条，「扫描通过」失败；把"回放录制的测试"改成整个文件放行，「例外只放行清单里的写法」失败。验证：三次变异各自让对应的测试失败。
- [ ] 7.4 提交前自查：`pnpm spec:coverage rename-to-deepsea 7` 四个场景都对上；`pnpm check` 带上 `scripts/test/scenarios/product-naming` 通过。提交（`repo:`）。

## 8. 收尾

- [ ] 8.1 端到端测试：不写、不跑（用户 2026-12-25 决定）。在 `review.md` 里列出没在真实环境验证的：VM 里的用户、目录、服务名；Hyper-V 上的 VM 和交换机名；VM 找管理端的主机名和证书里的名字；使用端安装包的新名字和数据目录；对话整条链路。验证：`review.md` 里有这一节。
- [ ] 8.2 场景对照：`pnpm spec:coverage rename-to-deepsea --strict`，把对照表写进 `review.md` 开头（11 个场景，逐条写测试文件和测试名）。验证：合计行里没有缺测试的场景。
- [ ] 8.3 统一审查，按「审查循环」做：范围 `git diff <提案提交>..HEAD`，功能、安全各派审查子代理（只读），量大按模块拆。给审查子代理的材料：完整 diff、`pnpm old-name verify <提案提交>..HEAD` 的输出、本变更的 specs 和 design.md。功能审查必查两项之外，重点看手工改动和例外表；安全审查必查项之外，逐条核对 design.md 决策 10。采纳的逐条改、每条单独提交；不采纳的在 `review.md` 写明理由。验证：本轮没有采纳的意见；或者是第 4 次审查，采纳的都不改行为，已经做完。
- [ ] 8.4 删掉 `apply` 和 `verify`（命令、库函数、它们的测试、替换规则里只有它们用到的部分），留下 `scan`、例外表和守卫测试。验证：`pnpm old-name scan` 退出码 0；`pnpm check` 通过；删掉后例外表里不再需要的条目一并删掉。单独提交（`repo:`）。
- [ ] 8.5 确认三个镜像都已建成（第 5 组）。验证：5.1、5.2 的验证都满足。没建成不往下走。
- [ ] 8.6 `review.md` 写清：实施中自己定下的事项、`verify` 列出的手工改动和原因、审查意见和处理、没在真实环境验证的、仓库外面留下的旧名字资源（design.md 决策 12）。归档变更（`/openspec-archive-change`），提交。验证：`openspec/changes/` 下只剩 `archive`；`openspec/specs/product-naming/spec.md` 存在；`pnpm old-name scan` 退出码 0（归档后例外表里变更目录那一条可以删掉）。
- [ ] 8.7 用 merge 把最新的 main 合进分支，`pnpm scan:secrets` 没有发现后推送，等 CI（`pnpm ci:wait`）。验证：这次推送的提交上 workflow 的所有 job 都成功。有失败按 `docs/review-and-testing.md`「什么时候跑什么」处理；CI 上出现每次不同的计时敏感失败时，停下把运行号和失败的用例发给协调会话，不靠重推碰运气。
- [ ] 8.8 合回和清理（已同意）：
  - `git merge --no-ff` 合回 main，合并提交写明变更名、改了哪些类别的名字、CI 运行号、端到端没跑和没验证的事项、审查记录的位置；推 main，等 main 的 CI；
  - 删远端分支、worktree 和留下的 `node_modules`；
  - 主仓库：`pnpm install --frozen-lockfile`（包名变了）；按决策 12 重新生成 `.dev\`；把三个新镜像和清单复制到 `.dev\vm-images`（旧镜像不删）；
  - 把结果发给协调会话：合并提交号、main 的 CI 运行号、三个镜像的哈希、留给用户的事（决策 12 的清单和审查里记下不改的意见）。
  验证：main 上的 CI 全部 job 成功；`git worktree list` 里没有本变更的 worktree；主仓库 `pnpm old-name scan` 退出码 0。
