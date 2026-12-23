# Tasks

## 怎么做

**每组的做法**

每组是一个功能，组内按以下顺序做：
1. 接口还没有时，先由主代理写接口定义；
2. 再派子代理按规格写场景测试；
3. 然后写实现和单元测试；
4. 提交前主代理自查（见每组最后一项），单项测试通过后一起提交。tasks.md 的勾选随这次提交，然后接着做下一组，不逐组审查。

单项测试分两档（`docs/review-and-testing.md`「什么时候跑什么」）：
- 改代码时：`pnpm test:related <改动的文件...> <本组的场景测试文件...>`；
- 一组提交前：`pnpm test:related <改动的文件...> manager/test/scenarios/<本组的能力>/`。

场景放在哪一层，按 design.md 决策 10「场景放在哪一层」：
- 能在单元和集成层测的都放那里；
- 要真实 Hyper-V 的只放端到端层，统一在第 10 组写。

改代码、测试和文档一律用 Edit 或 Write，不写一次性脚本（`docs/lessons.md` 2026-12-23）。

**审查和标"需用户"的任务**
- 全部完成后在第 10 组统一审查，审查记录写进本变更目录的 `review.md`。
- 标"需用户"的任务，要先经用户同意或由用户完成。

**用户已事先同意的事**（2026-12-23、2026-12-24），做到时不用再问：
- 操作 Hyper-V：建、删 `moor-test-` 前缀的交换机、VM、磁盘和 VM 目录；构建镜像时建、删 `moor-test-<运行编号>-build-*` 构建 VM。
- 下载 Ubuntu Server ISO 和 Node 二进制包（都校验哈希），以及构建时装 claude 的官方安装脚本和 npm 依赖。
- 构建黄金镜像和路由镜像，放在本 worktree 的 `.dev/vm-images/`。
- 只读检查宿主机：防火墙规则、网卡地址、用户组。
- 跑本变更的端到端测试（第 10.4 项）。它不登录 Claude、不耗订阅额度。

**会停下来找用户的情况**（除此之外不停）：
- 建 Private 交换机返回权限错误（`permission`）：
  - 停下，请用户以管理员身份跑一次 `manager/hyperv/install-network-admin.ps1`，这个脚本只建交换机（design.md「Risks」第 1 条）；
  - 用户跑完后，端到端测试改为使用这个已建好的交换机，把它的名字记进 `docs/hyperv.md`。
  - 测试仍然不碰没有 `moor-test-` 前缀的资源。所以用户要建的交换机名用 `moor-test-shared-sw`，用户确认后它算测试资源，但残留清理不删它。
- 宿主机前提检查不通过，比如防火墙没有允许 node 入站：停下报告缺什么，测试不改防火墙。
- 自动回答 `Continue with autoinstall?` 40 分钟内没成功（决策 7）：停下报告，附串口日志的位置。
- `docs/review-and-testing.md` 规定要停的情况：返工 3 轮后第 4 次审查仍有要改行为的意见，或者全量测试有本次引入、返工 3 轮仍修不好的失败。

**开工前**
- 在本 worktree 先 `pnpm install --frozen-lockfile`，再 `node scripts/dev-init.ts`（踩坑要点：新 worktree 先装依赖再跑 dev-init）。
- 本变更和 P2（`change/p2-manager`）并行：
  - 不改 `packages/test-kit` 的文件；
  - 不改已有的规格；
  - 不碰 P2 新增的 `manager/src/` 模块；
  - `docs/architecture.md` 只改第 6 节，以及 4.4 里"Hyper-V 编排"那一条。

**怎么找代码**
- 规格在本变更的 `specs/`，做法在 `design.md`，按决策编号引用。
- 开发 VM 当初怎么装的，见 `docs/dev-vm.md` 第 8 节。

## 1. 设计文档（不写场景测试：这一组只改文档）

- [x] 1.1 按 design.md 决策 11 修改 `docs/architecture.md` 第 6 节和 4.4 的"Hyper-V 编排"那一条，单独提交。验证：
  - 这次提交只改了 `docs/architecture.md`；
  - `git diff` 只落在第 6 节和 4.4 的那一条；
  - 第 6 节写着 `10.64.0.0/18`、`VLAN 2–4094`、路由 VM 上行接 Default Switch，并说明端口 ACL 方案不采用。
- [x] 1.2 新建 `docs/hyperv.md`，先写"宿主机前提"一节：Hyper-V Administrators、Default Switch、防火墙允许 node 入站、约 10 GB 磁盘空间。用法部分留标题，第 7、8、9 组各自补上。验证：文件存在，"宿主机前提"一节写了上面四项。

## 2. 参数校验和 VLAN 换算（vm-provisioning「建 VM 的参数先校验」；vm-network-isolation「按 VLAN 号分配地址」）

- [x] 2.1 先读 `docs/review-and-testing.md`「审查循环」的安全审查必查项（这一组挡住注入的第一道）。主代理写接口定义，不含实现：
  - `manager/src/hyperv/validate.ts`：参数类型、规则常量、校验函数；
  - `manager/src/hyperv/vlan.ts`：`vlanAddresses(v)`；
  - `manager/src/hyperv/vms.ts`：对外 API 的签名，可以注入 runner，测试时换成记录调用的假 runner。

  验证：`pnpm typecheck` 通过。
- [x] 2.2 派子代理写场景测试：
  - 「建 VM 的参数先校验」的三个场景：`manager/test/scenarios/vm-provisioning/params.test.ts`，用注入的假 runner 断言"没有启动任何 PowerShell 进程"；
  - 「按 VLAN 号分配地址」的"换算"和"越界"：`manager/test/scenarios/vm-network-isolation/vlan.test.ts`；
  - "VM 拿到的地址"放第 10 组端到端。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 2.3 实现 `validate.ts`、`vlan.ts`，以及 `vms.ts` 里调 runner 之前的校验。补单元测试：
  - 每条规则的边界值：名字 63 个字符、CPU 64、VLAN 2 和 4094；
  - token 含空白时，错误信息里没有 token；
  - 把规则导出成 JSON 文件（给 runner.ps1 用，决策 2），并测导出的 JSON 和 TS 常量一致。

  验证：`pnpm test:related manager/src/hyperv/ manager/test/scenarios/vm-provisioning/params.test.ts manager/test/scenarios/vm-network-isolation/vlan.test.ts` 通过。
- [x] 2.4 提交前自查（主代理）：
  - 对照这两条需求逐个场景看：都有测试，或者写明放在第 10 组；测试名按「能力 / 需求 / 场景名」写；
  - `git diff` 里测试文件没有删掉的断言；
  - 按安全审查必查项过一遍"拼 PowerShell 命令"那一项。

  验证：查出的问题已改，或者写明留到哪一组。

## 3. ISO9660 写入器（vm-provisioning「seed 的格式」）

- [x] 3.1 主代理写 `manager/src/hyperv/iso9660.ts` 的接口：`buildIso({ volumeId, files: [{ name, data }] }): Buffer`，或者流式写到文件，自己定。验证：`pnpm typecheck` 通过。
- [x] 3.2 派子代理写场景测试 `manager/test/scenarios/vm-provisioning/seed-format.test.ts`："读回文件名和内容"和"几 MB 的文件"。
  - 子代理先按 ECMA-119 和 Joliet 规范，在 `manager/test/scenarios/vm-provisioning/iso-reader.ts` 里独立写一个最小读取器：主卷描述符、Joliet 补充卷描述符、根目录记录、文件数据；
  - 它只看规范和接口，不看实现。
  - "cloud-init 认得它"放第 10 组端到端。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 3.3 实现写入器（决策 4），补单元测试：
  - 文件名超过 64 个字符、名字重复时报错；
  - 空文件；
  - 文件正好 2048 字节和 2049 字节；
  - 卷空间大小字段等于实际扇区数。

  验证：`pnpm test:related manager/src/hyperv/iso9660.ts manager/test/scenarios/vm-provisioning/seed-format.test.ts` 通过。
- [x] 3.4 提交前自查（主代理），同 2.4。验证：同 2.4。

## 4. 每台 VM 的 seed（vm-provisioning「seed 的内容」）

- [x] 4.1 主代理写 `manager/src/hyperv/seed.ts` 的接口：
  - 输入：名字、VLAN 号、中转端口、CA PEM、token；
  - 输出：三个 cloud-init 文件的内容，以及打好的 ISO。

  验证：`pnpm typecheck` 通过。
- [x] 4.2 派子代理写场景测试 `manager/test/scenarios/vm-provisioning/seed-content.test.ts`："生成的 seed"。
  - 用第 3 组的读取器取出文件。user-data 是 `#cloud-config` 开头的 YAML，测试可以按"生成器输出 JSON 形式的 YAML"来解析，由主代理在接口注释里写明。
  - "VM 里的文件"放第 10 组端到端。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 4.3 实现 `seed.ts`（决策 5），补单元测试：
  - instance-id 每次不同；
  - hosts 那条 bootcmd 能幂等执行：在 Git Bash 里对一个临时文件连跑两次，结果只有一行 moor-manager；
  - agent.json 能被 main 上的 `parseAgentConfig` 解析：把三个文件写到临时目录后调用它。

  验证：`pnpm test:related manager/src/hyperv/seed.ts manager/test/scenarios/vm-provisioning/` 通过。
- [x] 4.4 提交前自查（主代理），同 2.4；另按必查项的"凭据有没有落地"过一遍：token 只在 seed 的 token 文件里。验证：同 2.4。

## 5. PowerShell 调用层（vm-provisioning「参数经结构化数据传给 PowerShell」「凭据不进命令行和日志」）

- [x] 5.1 先读安全审查必查项（注入、凭据）。主代理写接口定义：
  - `manager/src/hyperv/powershell.ts`：`runOp(op, params, { runnerPath?, timeoutMs })`；
  - 错误类和错误码（决策 2）。

  验证：`pnpm typecheck` 通过。
- [x] 5.2 派子代理写场景测试 `manager/test/scenarios/vm-provisioning/powershell.int.test.ts`：
  - 「参数经结构化数据传给 PowerShell」的三个场景、「凭据不进命令行和日志」的两个场景；
  - 用一个只回显参数的测试脚本（子代理写在测试目录里）作为 `runnerPath`。回显的内容包括收到的参数、`[Environment]::CommandLine`、自己进程的环境变量；
  - "脚本侧再校验一次"用真的 `manager/hyperv/runner.ps1`，配一个只记录调用的测试模块，断言没调到；
  - "失败时的错误和日志"让 createVm 在写完 seed 后由测试脚本返回失败，捕获错误和日志。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 5.3 实现 `powershell.ts` 和 `manager/hyperv/runner.ps1`：
  - runner.ps1 能接受 `-ModulePath` 覆盖，测试用；
  - 校验规则从第 2 组导出的 JSON 读。

  补单元测试：
  - stdout 最后一行不是 JSON、有多行、空输出；
  - 超时后按 PID 结束进程树。

  验证：`pnpm test:related manager/src/hyperv/powershell.ts manager/test/scenarios/vm-provisioning/powershell.int.test.ts` 通过。
- [x] 5.4 提交前自查（主代理），同 2.4；另做变异检查（第二个变异按 review.md「实施中自定的事项」第 10 条改成"token 进 runner 参数"）：去掉 runner.ps1 里的二次校验，"脚本侧再校验一次"失败；把参数改成经命令行传，"建 VM 时的命令行"失败。验证：两次变异各自让对应测试失败，恢复后通过。

## 6. 路由 VM 的配置和网关跟踪（vm-network-isolation「VM 能连管理端的中转端口」"上行网关变化"）

- [x] 6.1 先读安全审查必查项。主代理写 `manager/src/hyperv/router-config.ts` 的接口：
  - 输入：中转端口、两张网卡的 MAC；
  - 输出：VLAN 批处理文本、nftables 规则集文本、dnsmasq 配置、netplan、网关跟踪脚本的配置。

  验证：`pnpm typecheck` 通过。
- [x] 6.2 派子代理写场景测试 `manager/test/scenarios/vm-network-isolation/gateway-track.linux.test.ts`："上行网关变化"。
  - 跑 `manager/hyperv/guest/router/moor-router-gateway`，PATH 里放假的 `ip`（按测试给的输出回答 `ip -4 route show default dev uplink0`）和假的 `nft`（记录调用，按测试给的内容回答 `list`）；
  - 断言网关变了时只发一条替换规则的 nft 命令，没变时不发；
  - 本能力其余场景放第 10 组端到端。

  验证：在开发 VM 上 `pnpm test:vm` 能运行，并且因为还没有实现而失败。
- [x] 6.3 实现 `router-config.ts` 和网关跟踪脚本（决策 8）。补单元测试，断言规则集文本：
  - 有防伪造源地址的集合，包含 VLAN 2 和 4094 的 VM 地址；
  - DNAT 只匹配网关地址集合加中转端口；
  - forward 的私有地址集合包含五个网段；
  - input 默认丢弃，只放行本 VLAN 网关地址的 53 端口；
  - 批处理文件正好 4093 个子接口。

  验证：`pnpm test:related manager/src/hyperv/router-config.ts` 通过；`pnpm test:vm` 里 `gateway-track.linux.test.ts` 通过。
- [x] 6.4 提交前自查（主代理），同 2.4；另做变异检查：去掉防伪造源地址的那条规则，对应单元测试失败。验证：同 2.4，变异让测试失败，恢复后通过。

## 7. 镜像构建（vm-image「下载的安装介质和运行时先校验哈希」「镜像按构建输入的内容哈希命名和缓存」）

- [x] 7.1 主代理写 `manager/src/hyperv/image/` 的接口：
  - 输入清单（`inputs.ts`）；
  - 下载和校验（可以注入下载函数）；
  - 输入哈希；
  - `buildImages({ cacheDir, ... })`：分阶段，每个阶段的 Hyper-V 操作经可注入的 `stageRunner`，测试时换成假的，假的只写出一个占位磁盘文件和串口行。

  验证：`pnpm typecheck` 通过。
- [x] 7.2 派子代理写场景测试 `manager/test/scenarios/vm-image/build.test.ts`：
  - 「下载的安装介质和运行时先校验哈希」的三个场景；
  - 「镜像按构建输入的内容哈希命名和缓存」的三个场景；
  - 都用假的下载函数和假的 `stageRunner`。断言"没有启动任何 Hyper-V VM"和"没有发起下载请求"，靠检查它们收到的调用；
  - 本能力其余的需求（镜像里的软件、moor 用户、中转端服务、claude 自动更新）放第 10 组端到端。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 7.3 实现下载、校验、输入哈希、缓存和编排（决策 7）。
  - 实施时取最新的 Ubuntu 24.04 点版本，文件名和 SHA-256 写死在 `inputs.ts`。注释写明来源 URL 和取值日期；Node 24.24.0 的也一样。
  - 补单元测试：
    - 中转端包的文件清单和排序（同样的内容得到同样的哈希，排除 `*.test.ts`）；
    - 产物先写临时文件再改名；
    - 构建失败时删掉构建 VM，错误里有串口日志的位置。

  验证：`pnpm test:related manager/src/hyperv/image/ manager/test/scenarios/vm-image/build.test.ts` 通过。
- [x] 7.4 写 `manager/hyperv/autoinstall/`、`manager/hyperv/provision/`（agent 和 router 两份）和 `manager/hyperv/guest/` 下的文件（决策 7、9）：systemd 单元、profile.d、sudoers、路由 VM 的脚本。
  - 补单元测试：生成的 autoinstall user-data 里没有 openssh-server，有 `shutdown: poweroff`，有 `datasource_list`；provisioning 脚本里没有 `DISABLE_AUTOUPDATER`。
  - 在 `docs/hyperv.md` 补"构建镜像"的用法。

  验证：`pnpm test:related manager/src/hyperv/image/` 通过；`docs/hyperv.md` 有构建镜像的命令。
- [x] 7.5 提交前自查（主代理），同 2.4。验证：同 2.4。

## 8. Hyper-V 薄层和对外 API（vm-network-isolation「网络安装」的"没有权限建交换机"；vm-provisioning、vm-network-isolation 的其余场景都要真实 Hyper-V，放第 10 组）

- [x] 8.1 先读安全审查必查项（拼 PowerShell 命令、删除目录）。实现 `manager/hyperv/MoorHyperV.psm1`：
  - 建 VM、开机、关机、重启、删除、弹出 seed、查状态；
  - 网络安装和网络删除；
  - 构建 VM 用到的虚拟键盘输入和 COM 口；
  - 权限错误映射成 `permission`。

  每个函数只用 runner 传进来的值调 Hyper-V cmdlet，不拼字符串。另写 `manager/hyperv/install-network-admin.ps1`，只建交换机。

  验证：
  - 用 PowerShell 的语法解析器（`[System.Management.Automation.Language.Parser]::ParseFile`）解析三个 .ps1/.psm1 文件，没有错误；
  - 单元测试断言模块里没有 `Invoke-Expression`，也没有对参数做字符串拼接后执行。
- [x] 8.2 派子代理写场景测试 `manager/test/scenarios/vm-network-isolation/install-permission.test.ts`：
  - 场景是"没有权限建交换机"；
  - 用注入的假 runner，让建交换机这一步返回 `permission`；
  - 断言三点：installNetwork 以错误失败；错误信息里有 `install-network-admin.ps1`；假 runner 没有收到任何建路由 VM 的调用。

  验证：测试能运行，并且因为还没有实现而失败。
- [x] 8.3 实现 `vms.ts` 的真实流程（决策 3、5、8）：
  - createVm：校验 → 生成 seed → 写到 VM 目录 → runner；
  - removeVm：带 realpath 检查；
  - 查状态的归类；
  - installNetwork：生成路由 VM 的 seed 和 MAC。

  补单元测试：
  - 状态归类表；
  - removeVm 的目录检查：经符号链接或 `..` 时拒绝，用临时目录构造；
  - 用假 runner 断言调用顺序：先写 seed 再建 VM；建 VM 失败时删掉刚写的 VM 目录。

  验证：`pnpm test:related manager/src/hyperv/ manager/test/scenarios/vm-provisioning/ manager/test/scenarios/vm-network-isolation/install-permission.test.ts` 通过。
- [x] 8.4 写一个给管理员和 P3b 用的命令行入口 `manager/src/hyperv/cli.ts`：`build-images`、`install-network`、`create-vm`、`remove-vm`、`state`。token 从 stdin 读，不接受命令行参数。在 `docs/hyperv.md` 补用法。验证：
  - 单元测试断言 token 不能从命令行参数给；
  - `docs/hyperv.md` 有这几个命令。
- [x] 8.5 需用户（已事先同意）：冒烟，只读。对一个不存在的名字 `moor-test-<运行编号>-none` 调 `state`。验证：输出 `missing`，退出码 0。
- [x] 8.6 提交前自查（主代理），同 2.4；另做变异检查：去掉 removeVm 的目录检查，"目录不在 VM 根目录下"的单元测试失败。验证：同 2.4，变异让测试失败，恢复后通过。

## 9. 端到端测试的辅助（不写场景测试：这一组是测试工具，供第 10 组用）

- [x] 9.1 实现 `manager/test/hyperv/vm-gateway.ts`（决策 10）：
  - 启动 main 上网关的配置文件模式，监听 `0.0.0.0:0`，证书 SAN 有 `moor-manager`；
  - 每台测试 VM 一个 `moor_at_` 格式的假 token；
  - 用 `@moor/client-core` 调 `exec`；
  - 读宿主机在 Default Switch 上的地址。

  补单元测试：
  - token 格式；
  - 证书的 SAN 里有 `moor-manager`；
  - 用 test-kit 的模拟中转端连这个网关，能上线、能回 exec。

  验证：`pnpm test:related manager/test/hyperv/` 通过。
- [x] 9.2 实现 `manager/test/hyperv/resources.ts`：命名、残留清理、收尾、锁。补单元测试，测"选出要删哪些资源"的纯函数：
  - 运行编号的进程还活着的跳过；
  - 不带 `moor-test-` 前缀的不选；
  - `moor-test-shared-sw` 不选（停下的分支用到它）。

  验证：`pnpm test:related manager/test/hyperv/resources.ts` 通过。
- [x] 9.3 实现 `manager/test/hyperv/preflight.ts`（只读的前提检查，决策 10）：
  - 补单元测试：把检查结果转成错误信息的部分；
  - 在 `docs/hyperv.md` 补"端到端测试怎么跑、怎么清残留"。

  验证：
  - `pnpm test:related manager/test/hyperv/preflight.ts` 通过；
  - 需用户（已事先同意）在本机跑一次 preflight，输出通过或缺什么。缺什么就按「怎么做」里停下的情况处理。

## 10. 收尾

- [x] 10.1 派子代理写端到端测试，按能力放 `manager/test/scenarios/vm-image/image.e2e.test.ts`、`vm-provisioning/provisioning.e2e.test.ts`、`vm-network-isolation/isolation.e2e.test.ts`。
  - 用第 9 组的辅助，每个文件开始时：
    - 跑 preflight；
    - 拿锁；
    - 构建镜像（命中缓存就跳过）；
    - 网络安装；
    - 建需要的 VM。
  - 结束时清理本次运行的资源。
  - 覆盖前面各组点名放到这里的全部场景：
    - **vm-image**："起机后自动连回管理端""以 moor 运行""中转端进程被杀后自动重启""停止服务时结束 exec 留下的进程""登录 shell 找得到运行时""Node 版本""没有对外监听的端口""没有 sshd""密码锁定、免密 sudo""timer 已启用""claude update 不用交互""没有关闭自动更新"。"镜像是只读的"在单元层已测，这里再看一次真实镜像的只读属性和清单。
    - **vm-provisioning**："VM 的设置""磁盘扩到要的大小""同名的 VM 已存在""cloud-init 认得它""VM 里的文件""弹出后文件没了""弹出后重启照常连回""重复弹出""关机再开机""查一台不存在的 VM""删除后什么都不剩""删除不存在的 VM"。
    - **vm-network-isolation**：
      - "安装后的设置""VM 拿到的地址""中转端连回""访问外网""查 DNS"；
      - "连宿主机上的其他端口""连私有地址段""连另一台 VM""连另一台 VM 的网关""冒用另一台 VM 的地址""连路由 VM 的其他端口"；
      - "没有权限建交换机"已在 8.2 的单元层测过，这里不写。
  - 每个"连不上"都有"能连上"的对照（决策 10）。
  - 另记两个耗时：路由 VM 从开机到中转端口可用，测试 VM 从开机到中转端上线。

  验证：在 `MOOR_E2E=1` 下能运行；不设时不收集。
- [x] 10.2 统一审查：按 `docs/review-and-testing.md`「审查循环」做功能审查和安全审查。
  - 送审前主代理先做场景对照：列出本变更三份规格的全部场景，逐个写上对应的测试文件和测试名，缺的先补上测试。对照表写进 `review.md` 开头，交给审查子代理。
  - 改动从提案提交算起（`git diff <提案提交>..HEAD`），按模块拆给多个审查子代理：
    - `manager/src/hyperv/`，不含 image；
    - `manager/src/hyperv/image/` 加 `manager/hyperv/`；
    - 测试和测试工具。
  - 安全审查还要查本变更特有的几项：
    - PowerShell 有没有任何拼接执行的地方；
    - token 有没有进命令行、环境变量、日志、错误信息和 seed 以外的文件；
    - 删除目录的检查能不能被绕过；
    - nftables 规则有没有漏掉的路径：IPv6、ICMP、到宿主机其他地址、VLAN 之间；
    - 镜像里有没有 sshd 或其他监听；
    - 下载的文件是不是都校验了哈希。

  验证：本轮没有采纳的意见；`review.md` 记了每一轮。
- [x] 10.3 用 merge 把最新的 main 合进分支（main 上可能已经有 P2：`docs/architecture.md` 有冲突时两边的修改都保留），跑 `pnpm scan:secrets`，推送分支，等 CI 通过。看一次最慢的 10 个用例，超预算又没有注释原因的记进 `review.md`。验证：这次推送的提交上 workflow 的所有 job 都成功。
- [x] 10.4 需用户（已事先同意）：跑本变更的端到端测试：`MOOR_E2E=1 pnpm test:e2e manager/test/scenarios/`。只跑本变更的文件，不跑 P0–P1 的，那些要耗订阅额度。
  - 跑之前：
    - 确认 P2 的端到端测试没在跑：`ssh moor-dev 'flock -n ~/moor-e2e/lock true'` 退出码为 0；
    - 确认宿主机没有别的 Hyper-V 端到端测试在跑：锁目录不存在，或者它的进程已经不在。
  - 首次构建镜像要记下各阶段的耗时，写进本任务的结果。
  - 碰到「怎么做」里写的停下的情况，按那里处理。
  - 发现问题要改代码的，按这个顺序：
    1. 改行为前先在 `review.md` 把各种情况列全；
    2. 改代码，单项测试按"改代码时"那一档跑；
    3. 派只读子代理审查这次的改动；
    4. 再推送等 CI 通过，并重跑端到端测试。

  验证：全部通过；跑完 `Get-VM`、`Get-VMSwitch` 里没有本次运行的 `moor-test-` 资源。

  结果（2026-12-24）：
  - 首次构建共 21.3 分钟：下载约 9.5 分钟，base 第一阶段约 10.2 分钟（含自动回答 autoinstall），agent 第二阶段 0.9 分钟，router 0.7 分钟（review.md 第 43 条）。测试 VM 从开机到中转端上线 10–23 秒，路由 VM 从开机到中转端口可用 18–31 秒。
  - 跑出并修掉的问题：弹出 seed 后重启连不回（第 44 条）、dnsmasq fd 上限、串口丢字节和 /run noexec（第 49 条）、两条写错的端到端断言（第 50 条）、VM 里 DNS 降级成 TCP（第 51 条）；第 3 轮审查改的交换机名大小写（第 52 条）由 psm1-hyperv 端到端确认。
  - 最后一次：vm-image、vm-network-isolation、vm-provisioning 加 psm1-hyperv 共 45 条全过，31 分钟（含重建 agent、router 镜像），代码在 b5f962d（之后只改了一处空格、文档、注释和合入 main 的开发脚本）。跑完没有 `moor-test-` 资源。
  - 第 48 条的防伪造变异检查见第 53 条。
- [ ] 10.5 收尾说明：向用户报告，内容包括：
  - 完成了哪些功能；
  - CI 和端到端测试的结果；
  - 首次构建和起机的耗时；
  - 审查记录的位置；
  - `review.md` 里写着"记入报告""待用户决定"的全部条目；
  - 实测中改动过的做法：差分盘扩容、串口、自动回答 autoinstall；
  - 范围外发现的问题；
  - 镜像缓存的位置和大小。

  验证：报告已发出，等用户确认。

## Workflow follow-up

- 用户确认后，在分支上归档变更（`/openspec-archive-change`）。
- 用 `git merge --no-ff` 合回 main，推送 main，等 main 的 CI 通过。合并提交写明这几样：变更名、包含的功能、CI 和端到端测试的结果、审查记录的位置。
- 合并后删除本地和远端的分支，以及 worktree。`.dev/vm-images/` 里的镜像要保留的话，先挪到主仓库的 `.dev/` 下再删 worktree。
