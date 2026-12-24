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
- 一组提交前：`pnpm test:related <改动的文件...> <本能力的场景测试目录...>`；
- 每个提交前都跑 `npx tsc --noEmit -p .`，只改测试也跑；
- 本机并发加 `--maxWorkers=4`。大范围的回归不在本机反复跑，留给 CI。

场景放在哪一层：管理端和中转端的行为写集成测试（`*.int.test.ts`）或单元测试；界面层每条需求只留一两个用例；依赖 Linux 的写成 `*.linux.test.ts`；要真实 Hyper-V、真实 frp 之外的整条链路的放端到端（第 23 组）。每个场景的去处在各组的场景测试任务里写明。

改代码、测试和文档一律用 Edit 或 Write，不写一次性脚本。

**审查**
- 全部完成后在第 23 组统一审查，审查记录写进本变更目录的 `review.md`。
- 统一审查只做一轮（用户 2026-12-24："为了速度"；协调会话据此定为一轮）：功能、安全各派一个审查子代理。采纳的意见里只改确实是 bug 或安全漏洞的，改完主代理自查，不再送审。其余意见记进 `review.md`，留给用户看。

**用户已同意的事**（2026-12-24，用户授权无人值守，原来要先问用户的由协调会话代为决定），做到时不用停：
- 操作 Hyper-V：只碰 `moor-test-` 前缀的 VM、交换机和目录；
- 构建镜像（agent 镜像的输入变了，要重建一次，约 10 到 20 分钟）；
- 下载 frp 的发布包（校验过哈希）；
- 第 23 组跑端到端测试；
- 全量测试和端到端通过、自查没问题后，直接归档、合回 main、推送、清理，再把结果发给协调会话。

**不做的事**
- 真实的 Claude 授权（用户 2026-12-24："真实的 Claude 授权，直接跳过，不做"）。端到端里"待授权 → 就绪"用测试专用的 `markReady`；对话部分用开发 VM 原有的登录。
- 录制真实 claude：本变更不需要新的录制。

**拿不准的时候**
- 不停下来等用户。用 `orca orchestration ask` 把问题发给协调会话（实施提示词里有它的会话 ID），写清选项和你的推荐；等回复的时候接着做不依赖答案的任务。
- 这些事发给协调会话，不自己定：要删除或放宽规格里的场景；要改 `docs/architecture.md` 第 1 节；要改鉴权、分配关系校验、审计、凭据、网络隔离的设计；`pnpm scan:secrets` 有发现又拿不准是不是假的；走进死胡同。
- 开发 VM 上的 claude 固定在 2.1.330，不要升级它，也不要动它的登录。
- 宿主机上有用户自己的 frpc 在跑（路径在实施提示词里），不是 Moor 的：不要结束它，不要读它的配置。测试只结束自己启动的进程（按 PID），不按进程名找 frpc。

## 1. 测试工具：假的 Hyper-V 和 test-kit 的新选项（design 决策 16；不写场景测试：没有规格场景，是后面各组的脚手架）

- [x] 1.1 `packages/test-kit/src/fake-hyperv.ts`：实现 P3a 的 `OpRunner`，在内存里记 VM（名字、状态、目录、网卡的交换机和 VLAN）、交换机（名字、类型）；每个操作的参数先过 `validateOpParams`；能按操作名注入失败（给定错误码）和 hold（由测试放行）；记录收到的每个操作名和参数（参数里的 token 不记）。验证：`packages/test-kit/test/fake-hyperv.test.ts` 通过，覆盖建、删、开关机、查状态、重名、不存在、注入失败、hold。
- [x] 1.2 `startTestManager` 加选项 `hyperv`（假的 runner、假的镜像构建 `stageRunner`、注入的网卡列表）、`upgradePackage`（假的中转端包和版本）。先只加类型和透传，功能在后面各组接上。验证：`npx tsc --noEmit -p .` 通过；已有的 test-kit 测试通过。
- [x] 1.3 自查并提交。验证：`pnpm check packages/test-kit` 通过。

## 2. token 的字符范围和按对象接交换机（vm-provisioning「建 VM 的参数先校验」MODIFIED、「接交换机之前确认它是 Private」；design 决策 14 的 A14、R4-S-1）

- [x] 2.1 先读安全审查必查项。本组涉及：凭据经 YAML 进 seed、拼 PowerShell 命令。把要测的项写在本任务下面。验证：清单至少包括"范围之外的 token 不写 seed""错误信息不回显 token""交换机不是 Private 不建 VM"。
  - 范围之外的 token（U+0085、`:`、`#`、中文）不写 seed：参数错误，runner 没被调用，vmRoot 下没有 VM 目录（`token-range.test.ts`）；
  - 错误信息不回显 token：message、stack、JSON、inspect 里没有 token 的任何一段（同上）；
  - 交换机不是 Private 不建 VM：Internal、External 都以 `exists` 失败，没有 VM、没有目录（`switch-private.test.ts`；真实 Hyper-V 在 `provisioning.e2e.test.ts`）；路由 VM 的 trunk 同样（`fake-hyperv.test.ts`）；
  - 拼 PowerShell 命令：psm1 只把参数值交给 cmdlet 的参数，交换机按对象接（`Connect-VMNetworkAdapter -VMSwitch`），没有拼字符串；`powershell-files.int.test.ts` 的静态检查照旧；
  - token 只进 seed ISO，不交给 runner：没改（P3a 的测试照旧）。
- [x] 2.2 派子代理写场景测试，放在 `manager/test/scenarios/vm-provisioning/`：
  - 单元层：「token 里有范围之外的字符」「管理端签发的接入凭据合规」；先 grep 出断言旧规则（含空白以外都放行）的测试一并改，包括 `rules.json` 的一致性测试；
  - 单元层（用 1.1 的假 runner 和 PowerShell 侧的规则测试）：「交换机不是 Private」「交换机是 Private」；
  - 端到端层（并进 `provisioning.e2e.test.ts`，第 23 组跑）：「交换机不是 Private」在真实 Hyper-V 上再测一次，用 `moor-test-` 的 Internal 交换机。
  验证：新测试能运行，因为还没有实现而失败。
- [x] 2.3 `validate.ts` 的 `TOKEN_PATTERN` 改成 `^[A-Za-z0-9_-]{1,512}$`，跑 `node manager/src/hyperv/write-rules.ts` 重新生成 `rules.json`。验证：2.2 的 token 测试和规则一致性测试通过。
- [x] 2.4 `MoorHyperV.psm1`：接网卡改成先取唯一的交换机对象、中转端 VM 和路由 trunk 网卡确认 `SwitchType` 是 Private、再按对象接；`createVm` 在建 VM 之前查。验证：2.2 的交换机测试通过；`manager/test/scenarios/vm-provisioning/` 的单元和集成测试全部通过。
- [x] 2.5 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/vm-provisioning` 通过。

## 3. 丢弃集合补全和宿主机公网地址（vm-network-isolation「VM 访问不到内网和宿主机的其他端口」MODIFIED；design 决策 5、14 的 B7）

- [x] 3.1 先读安全审查必查项。本组涉及：网络隔离、把地址拼进 nft 规则。验证：清单至少包括"丢弃地址只接受合法的 IPv4""VM 里实际去连必须连不通（端到端）"。
  - 丢弃地址只接受合法的 IPv4（每段 0–255、无前导零、无空白和换行、无 `/`、`,`、`}`），最多 64 个；不合规在调用 Hyper-V 之前以 `HyperVParamError(dropAddresses)` 失败，错误信息不带收到的值；
  - 拼进规则集的只有校验过的地址，`nftRuleset` 自己也校验一次（不依赖调用方）；
  - 丢弃规则排在 forward 的放行规则之前；补全的 14 个网段都在 `private` 里；
  - VM 里实际去连必须连不通（端到端：保留地址段、写进丢弃名单的公网地址），测完把网络恢复成不带名单的；
  - `hostPublicAddresses` 只取非内部的 IPv4，排除丢弃网段里的地址（它们已被 `private` 丢掉）。
- [x] 3.2 派子代理写场景测试，放在 `manager/test/scenarios/vm-network-isolation/`：
  - 单元层：「规则里有补全的网段」「丢弃地址的参数不合规」；另加"合法的丢弃地址出现在生成的规则里"；
  - 端到端层（并进 `isolation.e2e.test.ts`）：「连保留地址段」「写进丢弃名单的公网地址连不通」；已有的两个场景不动。
  验证：单元测试能运行并失败。
- [x] 3.3 `router-config.ts`：`PRIVATE_RANGES` 补全；`RouterConfigParams` 和 `InstallNetworkParams` 加 `dropAddresses`，校验（IPv4、最多 64 个），进 nft 的丢弃集合；`validate.ts` 的规则和 `rules.json` 同步；命令行 `install-network` 加 `--drop <地址>`（可重复）。验证：3.2 的单元测试通过；`router-config` 已有的单元测试通过。
- [x] 3.4 `infra/host-address.ts` 的 `hostPublicAddresses(interfaces)`：纯函数，输入网卡列表。验证：单元测试覆盖公网、私有、回环、链路本地、CGNAT、IPv6、重复地址。
- [x] 3.5 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/vm-network-isolation` 通过。
  - 实际跑的：`pnpm typecheck`；`vitest run`（unit、integration）带 `manager/test/scenarios/vm-network-isolation`、`manager/test/hyperv-unit`、`manager/test/infra-host-address.test.ts`。`pnpm check` 带源码文件时 `related` 会找出几乎全部测试，宿主机忙时到处超时（同 review.md 第 1 条），改成直接跑这几个目录。唯一的失败是 `powershell-files.int` 的冷启动超时（review.md 第 2 条）。

## 4. seed 写 resolv.conf（vm-provisioning「VM 里的 DNS 查询带 EDNS0」；design 决策 10）

- [x] 4.1 派子代理写场景测试：
  - 单元层（`manager/test/scenarios/vm-provisioning/`）：seed 的 user-data 里有把 `/etc/resolv.conf` 换成普通文件的命令，内容是本 VLAN 的网关和 `options edns0`（VLAN 5 时是 `10.64.0.21`）；
  - 端到端层（并进 `provisioning.e2e.test.ts`）：「第一次开机之后」「弹出 seed 并重启之后」。
  验证：单元测试能运行并失败。
- [x] 4.2 `seed.ts`：`runcmd` 加写 resolv.conf 的命令（先写临时文件再 `mv -T`）。验证：4.1 的单元测试通过；seed 已有的单元测试通过。
- [x] 4.3 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/vm-provisioning` 通过。
  - 实际跑的：`pnpm typecheck`；vitest（unit、integration）带 `manager/test/scenarios/vm-provisioning`、`manager/test/hyperv-unit` 全部通过（除 review.md 第 2 条）；`pnpm test:vm` 里 `resolv-conf.linux.test.ts` 通过。

## 5. 镜像：stable 通道、安全补丁、构建的进度和重建序号（vm-image「claude 走 stable 通道」「自动装安全补丁，不自动重启」；design 决策 3、10）

- [x] 5.1 派子代理写场景测试，放在 `manager/test/scenarios/vm-image/`：
  - 集成层（用可注入的 `stageRunner`）：「装完没有这一项」（替身的第二阶段报告没有 `autoUpdatesChannel`，构建失败、没有产物）；`salt` 不同产出不同文件名、`salt` 为 0 时哈希和现在一样；`onProgress` 按阶段依次被调用；
  - 端到端层（并进 `image.e2e.test.ts`）：「设置里是 stable 通道」「更新时查的是 stable 通道」「自动更新已打开」「只有安全源」「定时器已启用」「装补丁后不重启中转端」。
  验证：集成测试能运行并失败。
- [x] 5.2 `provision/agent/provision.sh`：claude 的安装命令加 `-s stable`，装完断言 settings.json 里 `autoUpdatesChannel` 是 `stable`，否则失败；装 unattended-upgrades，放 `20auto-upgrades`、`52moor-unattended-upgrades` 和 needrestart 的覆盖。验证：`bash -n` 通过；5.1 的集成测试里"装完没有这一项"通过。
- [x] 5.3 `buildImages` 加 `salt` 和 `onProgress`。验证：5.1 的集成测试全部通过；`manager/test/scenarios/vm-image/` 已有的单元和集成测试通过（`salt` 为 0 时已有镜像的文件名不变）。
- [x] 5.4 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/vm-image` 通过。
  - 实际跑的：`pnpm typecheck`；vitest（unit、integration）带 `manager/test/scenarios/vm-image`、`manager/test/hyperv-unit` 通过（除 review.md 第 2 条）。`hyperv-unit/image.test.ts`、`guest-files.test.ts` 里替身的清单行加 `autoUpdatesChannel`、安装命令改成 `bash -s stable`：需求变了（vm-image「claude 走 stable 通道」），不是迁就实现。`52moor-unattended-upgrades` 在开发 VM 上用 `APT_CONFIG` 核对过（review.md 第 8 条）。

## 6. 中转端的版本、目录布局和升级脚本（agent-upgrade「中转端报告自己的版本」「VM 里先装好再切换，连不回就退回」；vm-image「中转端按版本放目录」；design 决策 9）

- [x] 6.1 先读安全审查必查项。本组涉及：以 root 跑的脚本、路径由参数拼出。验证：清单至少包括"版本参数不合规时什么都不做""脚本里的路径只从版本和固定前缀拼出""安装目录 moor 不可写"。
  - 版本参数不合规（不是 16 个小写十六进制字符，含换行、斜杠、`..`、以 `-` 开头）或 tar 不是普通文件时，两个脚本都以 2 退出，不建目录、不改链接、不调 pnpm 和 systemctl；
  - 脚本里的路径只从固定前缀（测试时加 `MOOR_UPGRADE_ROOT`）和校验过的版本拼出；清理旧版本只删名字是 `agent-<16 位>`、不是符号链接的目录；
  - 安装目录、装包脚本、升级脚本属 root，去掉组和其他用户的写权限；只有暂存目录 `/var/lib/moor/upgrade` 属 moor；
  - 版本和 last.json 只用来显示和决定要不要升级，不参与安全判断（子账号在 VM 里有 root，见 design 的风险一节）；中转端读这两个文件先限大小、按格式校验；
  - last.json、连上标记都先写临时文件再改名。
- [x] 6.2 接口：`agent/src/version.ts` 的 `readAgentVersion(): string | null`；`agent.health` 结果的 schema 加 `agentVersion`、`lastUpgrade`（protocol）。先 grep 出对健康信息做 `toEqual` 的测试（含 `*.linux.test.ts`、`packages/protocol/test/` 和测试替身手写的回应），列在本任务下面。验证：`npx tsc --noEmit -p .` 通过。
  - 健康信息写成完整字面量、类型检查要求补字段的：`manager/test/health-poller.test.ts`、`packages/protocol/test/p2-methods.test.ts`、`packages/protocol/test/scenarios/wire-protocol/p2.test.ts`（两处）、`packages/test-kit/src/gateway.ts` 的 `EMPTY_HEALTH`，都补 `agentVersion: null`、`lastUpgrade: null`；其余（`vm-health` 的场景测试、`answer-health`、`*.linux.test.ts`）用 `healthWith`/`EMPTY_HEALTH` 派生或只比较部分字段，不受影响。
- [x] 6.3 派子代理写场景测试，放在 `agent/test/scenarios/agent-upgrade/`：
  - 集成层：「有版本文件」「没有版本文件」「版本文件内容不对」；
  - Linux 层（`upgrade-script.linux.test.ts`，用 `MOOR_UPGRADE_ROOT` 把路径换成临时目录，`systemctl`、`pnpm` 用 PATH 里的替身）：「升级成功」「装依赖失败」「新版本连不回」（等待时间用环境变量缩短，脚本里默认 120 秒）「版本参数不合规」；
  - 端到端层：「真实的 VM 上升级和退回」放第 23 组的全链路；vm-image 的「目录布局」「管理端看到的版本」「升级脚本和权限」并进 `image.e2e.test.ts`。
  验证：集成和 Linux 测试能运行并失败。
- [x] 6.4 `version.ts`、`health.ts`（读版本和 `last.json`）；改 6.2 列出的测试。验证：6.3 的集成测试通过；`pnpm test:vm` 里健康信息相关的通过。
- [x] 6.5 `guest/agent/install-agent.sh`、`moor-agent-upgrade`；`provision.sh` 改成调 `install-agent.sh` 并建符号链接；`moor-agent.service` 加 `RuntimeDirectory=moor-agent`；建 `/var/lib/moor/upgrade`。中转端握手成功时写 `/run/moor-agent/connected`（目录不存在时不写、不报错）。验证：6.3 的 Linux 测试通过（`pnpm test:vm`）；`bash -n` 两个脚本通过。
- [x] 6.6 自查并提交。验证：`pnpm check` 带上 `agent/test/scenarios/agent-upgrade` 通过。
  - 实际跑的：`pnpm typecheck`；vitest（unit、integration）带 `agent/test/scenarios/agent-upgrade`、`agent/test/scenarios/vm-health`、`manager/test/scenarios/vm-health`、`packages/protocol/test`、`manager/test/hyperv-unit` 等 31 个文件，1211 个通过；`admin-only.int` 在宿主机忙时 5 秒超时、每次不同的用例，单独跑全部通过（2–4 秒）；`pnpm test:vm` 170 个全部通过。另加 `agent/test/connected-marker.int.test.ts` 测握手后写连上标记，并对这条接线做了变异检查。`hyperv-unit/guest-files.test.ts` 对 `pnpm install` 的断言挪到 `install-agent.sh`（决策 9 把装中转端挪进这个脚本）。

## 7. 升级的协议和中转端收包（wire-protocol「管理端专用的方法和保留的 cid」MODIFIED、「P3b 新增的错误码」「升级方法的参数」；agent-upgrade「升级包分块传给中转端并校验」；design 决策 9）

- [x] 7.1 先读安全审查必查项。本组涉及：只有管理端能调、收到的包要校验、往磁盘写对端给的内容。验证：清单至少包括"cid 不是 `mgr` 不执行""校验不过不执行、不留文件""写入的路径不含对端给的任何字符串（版本先过格式校验）""大小有上限"。
  - cid 不是 `mgr` 的四个方法在解码时回 UNKNOWN_METHOD，不到收包；使用端发给管理端的 `agent.*` 按前缀回 UNKNOWN_METHOD，不转发；
  - commit 时核对大小和 SHA-256，对不上删掉 `.part`、不调 apply；apply 失败删掉 `<版本>.tar`；
  - 写入的路径只有 `<暂存目录>/incoming.part` 和 `<暂存目录>/<版本>.tar`，版本先过 16 位小写十六进制的格式校验；
  - 大小有上限：包 1 到 64 MiB，一块解出来 1 到 1 MiB；base64 先按长度挡掉超长的再跑（线性的）正则；
  - 错误的 message、data 里只有固定文字和原因码，不含包的内容；日志只记版本、大小和错误的类型名。
- [x] 7.2 接口：protocol 的四个方法的 schema、`UPGRADE_FAILED` 和原因；`AgentOptions.upgrade`。验证：`npx tsc --noEmit -p .` 通过。
- [x] 7.3 派子代理写场景测试：
  - 单元层（`packages/protocol/test/`）：wire-protocol「管理端认得 UPGRADE_FAILED」「原因不在列表里」「chunk 太大」「data 不是 base64」「合规的 chunk」；
  - 集成层（`agent/test/scenarios/agent-upgrade/`，`apply` 用假的）：agent-upgrade 这条需求的 9 个场景；wire-protocol「使用端调不到升级的方法」；
  - 集成层（`manager/test/scenarios/gateway-routing/`）：wire-protocol「管理端不转发使用端发来的升级方法」。
  验证：测试能运行并失败。
- [x] 7.4 protocol 的 schema 和错误码。验证：7.3 的单元测试通过；用"帧上限内塞满非法元素"测一次 `chunk` 的解码耗时（lessons），记在本任务下面。
  - `p3b-upgrade.test.ts` 的四种满帧（约 16 MiB 的 data：全是 `*`、末尾一个非法字符、合法但解出约 12 MiB、全是 `=`）各 0.2–0.35 秒回 BAD_REQUEST（含造字符串和 JSON 解析），期限 2 秒。
- [x] 7.5 `agent/src/upgrade.ts` 和 `mgr-methods.ts` 的分发；`main.ts` 在升级脚本存在时给出 `upgrade`。验证：7.3 的集成测试全部通过。
- [x] 7.6 自查并提交。验证：`pnpm check` 带上 `agent/test/scenarios/agent-upgrade`、`packages/protocol/test` 通过。
  - 实际跑的：`pnpm typecheck`；vitest 跑 `packages/protocol/test`（1188 个）、`agent/test/scenarios/agent-upgrade`、`manager/test/scenarios/gateway-routing/p3b-upgrade.int.test.ts` 全部通过；断开时丢包的接线做了变异检查。按 MODIFIED、ADDED 的需求更新了旧测试：方法列表（十一个）、等待时长的表、错误码列表（十五个）、`p2-methods.test.ts` 各方法的合格参数。

## 8. Hyper-V 适配层（hyperv-provider「Hyper-V 上的 VM 名和保存的数据」「VLAN 号的分配」「交给 Hyper-V 的建 VM 参数」「Hyper-V 建不出来的规格先拒绝」「销毁是幂等的」「Hyper-V 操作到期没有结果时按失败处理」；design 决策 2）

- [x] 8.1 先读安全审查必查项。本组涉及：接入凭据交给建 VM、日志。验证：清单至少包括"凭据不进日志和错误信息""VM 名只由 vmId 生成，管理员填的名字不到 Hyper-V"。
  - 凭据只进 seed（P3a 的 createVm 写进 seed.iso），适配层的日志 `hyperv_op_failed` 只有 vmId、操作名、P3a 的错误码（参数错误时加参数名），不记参数的值；测试按 12 字符片段查日志、VM 详情和列表；
  - VM 名只由 `<前缀><vmId>` 生成，管理员填的名字不到 Hyper-V（测试断言所有调用的参数里都没有它）；
  - 规格不合规、没就绪时不建记录、不调 Hyper-V；
  - B12：P3a 的 runner 自带期限，到期以 `timeout` 失败，和别的错误一样往上抛（新建标 `provider_error`，重启 `restart_failed`，销毁 `destroy_failed`，可以再试）。
- [x] 8.2 接口：`VmProvider` 加 `validateSpec`、`readiness`（`vm/provider.ts`）；`createHyperVProvider(options)` 的选项类型；runner 的新操作 `list-switch-vlans` 的参数规则。验证：`npx tsc --noEmit -p .` 通过。
- [x] 8.3 派子代理写场景测试，放在 `manager/test/scenarios/hyperv-provider/`，都是集成层（`startTestManager` 加假的 Hyper-V）：「Hyper-V 上的 VM 名和保存的数据」2 个、「VLAN 号的分配」6 个、「交给 Hyper-V 的建 VM 参数」2 个、「Hyper-V 建不出来的规格先拒绝」3 个、「销毁是幂等的」2 个、「Hyper-V 操作到期没有结果时按失败处理」3 个（假 runner 按操作名注入 `timeout`）。验证：测试能运行并失败。
- [x] 8.4 runner 的 `list-switch-vlans`（`MoorHyperV.psm1`、`validate.ts`、`rules.json`、假 runner）。验证：规则一致性测试通过；假 runner 的单元测试补上这个操作。
- [x] 8.5 `vm/hyperv-provider.ts`；`vm/lifecycle.ts` 在新建时调 `validateSpec` 和 `readiness`（`readiness` 的实现在第 9 组，这里先接上调用）。验证：8.3 的测试全部通过；`manager/test/scenarios/vm-lifecycle/` 已有的测试通过。
  - VM 根目录 `<数据目录>\vms` 由管理端启动时建好（P3a 的 createVm 要求它已经存在）；这一组只在给了 `hyperv.runner` 和 `hyperv.infra` 时装上 Hyper-V 的实现，`serve` 的接法在第 9 组；
  - 变异检查：去掉 lifecycle 里 `validateSpec` 的调用，规格拒绝的 3 个失败；去掉进程内正在建的 VLAN 登记，「同时建两台」失败。`readiness` 的调用这一组没有测试守着，第 9 组的「没准备好时不能新建 VM」测它，到时做变异检查。
- [x] 8.6 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/hyperv-provider` 通过。
  - 实际跑的：`pnpm typecheck`；vitest 跑 `manager/test/scenarios/hyperv-provider`（18 个）、`vm-lifecycle`、`vm-provisioning`、`manager/test/hyperv`、`packages/test-kit/test` 全部通过（976 个）。

## 9. 启动时准备镜像（host-infra「启动时准备镜像」「没准备好时不能新建 VM」「重新构建镜像」「同一个镜像缓存同一时间只构建一次」；design 决策 3）

- [x] 9.1 接口：`infra/prepare.ts` 的状态类型、`GET infra` 的响应类型、`POST infra/image/rebuild`。验证：`npx tsc --noEmit -p .` 通过。
- [x] 9.2 派子代理写场景测试，放在 `manager/test/scenarios/host-infra/`，都是集成层（假的 `stageRunner` 用 hold 控制，不用 delay）：这四条需求的场景，共 13 个（「没准备好时不能新建 VM」的「网络没装好」放第 10 组）。验证：测试能运行并失败。
- [x] 9.3 `infra/prepare.ts` 的镜像部分、锁文件、`readiness()`；`admin/api-infra.ts` 的 `GET infra`（镜像部分）和重新构建；`app.ts` 在 Windows 且 `hyperv.enabled` 时装上 Hyper-V 的实现。验证：9.2 的测试全部通过。
  - 设置 `hyperv.enabled`（布尔，默认真，改了要重启）在这一组加上：`serve` 在 Windows 上默认会下载并构建镜像，起 `serve` 子进程的两个已有测试（`admin-console/init.int`、`admin-logs.int`）在 init 之后把它设成假，只测后台；`admin-session-api.test.ts` 的非法值表按新键补一项。第 21 组的其他 `hyperv.*` 设置项照旧；
  - 网络部分（第 10 组）还没有：这一组 `readiness()` 只看镜像和 `hypervAvailable`（默认能用）；
  - 变异检查：去掉 lifecycle 里 `readiness` 的调用（第 8 组留下的），「镜像在构建」「镜像构建失败」失败；去掉拿锁，锁的 2 个失败；去掉重建序号加 1，「成功之后重新构建」失败。
- [x] 9.4 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/host-infra` 通过。
  - 实际跑的：`pnpm typecheck`；vitest 跑 host-infra（13 个）、hyperv-provider、admin-console、audit-log、vm-lifecycle、vm-health、test-kit 和设置相关的单元测试，共 880 个通过。

## 10. 启动时准备网络、宿主机公网地址、防火墙检查（host-infra「启动时准备网络」「宿主机的公网地址进丢弃名单」「防火墙只检查不修改」「基础设施的状态只给管理员看」；design 决策 3、5）

- [x] 10.1 先读安全审查必查项。本组涉及：网络隔离的安装和重建。验证：清单至少包括"管理端不执行任何修改防火墙的命令""重建路由 VM 记审计""`GET infra` 只在后台、要会话"。
  - 管理端不执行任何修改防火墙的命令：防火墙检查只跑只读的 `manager/hyperv/preflight.ps1`（从测试目录挪过来，内容不变），没有放行时只给出 `New-NetFirewallRule` 的文字；库里默认不查，只有 `main.ts` 给出真的查询；
  - 重建路由 VM 记审计：后台点的记 `infra.network_reinstall`（actor 是管理员），因地址变化的记 `infra.router_rebuilt`（actor 为 null 表示系统，detail 是 {from, to}）；
  - `GET infra` 只在后台、要会话（场景「没登录」「使用端入口上没有」）；
  - 丢弃地址经 P3a 的 `validateDropAddresses`（合法 IPv4、最多 64 个）。
- [x] 10.2 派子代理写场景测试，放在 `manager/test/scenarios/host-infra/`，都是集成层（假的 Hyper-V、注入的网卡列表和时钟、注入的防火墙查询）：「启动时准备网络」6 个、「没准备好时不能新建 VM」的「网络没装好」、「宿主机的公网地址进丢弃名单」5 个、「防火墙只检查不修改」2 个、「基础设施的状态只给管理员看」2 个。验证：测试能运行并失败。
- [x] 10.3 `infra/prepare.ts` 的网络部分、`infra.router` 的比较、重新安装；公网地址的定时比对和重建；`infra/firewall-check.ts`。验证：10.2 的测试全部通过。
  - 显示的公网地址（最近一次比对）和交给路由 VM 的丢弃地址分开记：第一次看到新地址时只更新显示，第二次相同才重建；
  - 第 9 组的「都就绪以后」按这一条需求改成镜像和网络都 ready 之后再新建（网络没 ready 时 readiness 回 network_not_ready）；
  - 变异检查：去掉"连续两次相同"、去掉 5 分钟间隔、去掉"配置一样就不重建"，对应的场景各自失败；
  - `manager/test/firewall-check.test.ts`：规则判断和输出解析的单元测试（7 个）；在本机跑真的只读查询，结果和 preflight 一致（allowed）。
- [x] 10.4 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/host-infra` 通过。
  - 实际跑的：`pnpm typecheck`；host-infra（29 个）、hyperv-provider、firewall-check 全部通过。manager/test 全部跑了一遍，sub-accounts、admin-console、audit-log、gateway-routing 里有十几个用例 5 秒超时，每次不同；同一时刻拿 main（c1eac19）的临时检出跑 sub-accounts 也是 4 个超时（分支上 2 个），宿主机 11 个 rustc、CPU 58%，判为宿主机忙，大范围回归交给 CI。

## 11. 自动开机和核对（hyperv-provider「已分配的 VM 被关机后自动开机」「和 Hyper-V 对不上时只告警」；design 决策 4）

- [x] 11.1 派子代理写场景测试，放在 `manager/test/scenarios/hyperv-provider/`，集成层（假的 Hyper-V、注入的时钟）：这两条需求的 7 个场景。验证：测试能运行并失败。
- [x] 11.2 `infra/auto-start.ts`、`infra/reconcile.ts`，新的告警种类。验证：11.1 的测试全部通过。
  - VmProvider 加 `start?`、`listVms?`（Hyper-V 的实现：startVm；listVms 按 `<前缀>vm-` 列，只认名字正好是 `<前缀>vm-<12 位十六进制>` 的）；新的告警种类 vm_stopped_repeatedly、vm_missing、vm_orphan，审计动作 vm.auto_start（actor null）；
  - 变异检查：去掉"只看已分配的"「没分配的 VM」失败；去掉"1 小时 3 次"「一小时内第 4 次」失败；去掉名字过滤「别的 VM 不管」失败。
- [x] 11.3 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/hyperv-provider` 通过。
  - 实际跑的：`pnpm typecheck`；hyperv-provider 25 个通过。

## 12. 中转端入口的来源限制（gateway-routing「中转端入口只接受 VM 网络来的连接」；admin-console「P3b 新增的设置项」里来源限制的两个场景；design 决策 6）

- [x] 12.1 先读安全审查必查项。本组涉及：鉴权之前的一层网络检查。验证：清单至少包括"不在网段里的连接在握手前断开""找不到网卡时全部拒绝""日志里没有凭据"。
  - 不在网段里的连接在握手前断开：网关在 https 服务器的 `connection` 上用 prependListener 排在 TLS 包装之前，返回 false 就 destroy；测试断言客户端没看到 secureConnect；
  - 找不到网卡时全部拒绝，告警 agent_entry_no_vm_network，网卡出现之前只一次；
  - 日志 agent_entry_rejected 只带来源地址和原因（这时还没握手，拿不到凭据）；测试按凭据片段查所有日志行；
  - IPv4 映射的 IPv6 取出 IPv4，别的 IPv6 和回环都不在网段里；掩码不是连续的 1 时这项网卡地址不算；检查函数抛错时按拒绝处理。
- [x] 12.2 派子代理写场景测试，放在 `manager/test/scenarios/gateway-routing/`，集成层（网卡列表和来源地址经注入的函数给出）：这条需求的 7 个场景；admin-console 的「来源限制的值不对」「来源限制立即生效」放 `manager/test/scenarios/admin-console/`。验证：测试能运行并失败。
- [x] 12.3 实现：中转端入口的 `connection` 监听里查来源；设置 `agentEntry.allowFrom`；`init` 写入 `vm-network`；`startTestManager` 默认 `any`。验证：12.2 的测试全部通过；已有的网关集成测试通过。
  - 设置 `agentEntry.allowFrom` 默认 `vm-network`（旧数据目录没有这一项时也是它），`init` 写入全部默认值；test-kit 默认 `any`；`admin-session-api.test.ts` 的非法值表补上新键；
  - 上行交换机名这一组取 `hyperv.names.uplinkSwitch`（默认 Default Switch），第 21 组的设置项 `hyperv.uplinkSwitch` 接上以后用设置；
  - 变异检查：去掉改设置时的 setAllowFrom「来源限制立即生效」失败；去掉"只告警一次"「找不到网卡」失败。
- [x] 12.4 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/gateway-routing` 通过。
  - 实际跑的：`pnpm typecheck`；本组 9 个、gateway-routing、admin-console、manager/test/gateway 共 231 个，`admin-login.int` 的锁定用例在忙时超时一次，单独重跑通过。

## 13. frp 的下载和校验脚本（public-entry「frpc 是固定版本并经过校验」的前三个场景；design 决策 7）

- [x] 13.1 先读安全审查必查项。本组涉及：下载并执行第三方的可执行文件。验证：清单至少包括"压缩包和解出的文件各校验一次""校验不过的文件不留在安装位置""解压用参数数组、不经 shell"。
  - 压缩包和解出的每个文件各校验一次（frpc.exe、frps.exe、LICENSE 都有写死的 SHA-256；LICENSE 的值实施时下载核对后补进 design.md，c0b3b50）；
  - 校验不过的文件不留在安装位置：都在临时目录里解压和校验，全部对上才复制到安装位置（临时名再改名），临时目录在 finally 里删；
  - 解压用 `%SystemRoot%\System32\tar.exe`、参数数组、不经 shell，只取三个成员；
  - 判"已经装好"用 lstat，只认普通文件，链接和目录都算不在。
- [x] 13.2 派子代理写场景测试，放在 `manager/test/scenarios/public-entry/`，集成层（下载函数注入，用测试自己做的小压缩包和它的哈希）：「下载的压缩包哈希不对」「已经装好」「装依赖时下载失败不挡住安装」；另加"解出的 frpc.exe 哈希不对时安装位置里没有它"。按 lessons 用几种错误输入实际跑一遍脚本，看退出码。验证：测试能运行并失败。
- [x] 13.3 `scripts/fetch-frp.ts`（写死版本、压缩包和两个可执行文件的 SHA-256，值见 design.md Context）、`manager/src/frp/binary.ts`（位置和校验）；`manager/vendor/` 进 `.gitignore`；根 `package.json` 加 `postinstall`；`THIRD_PARTY_NOTICES` 登记 frp。验证：13.2 的测试通过；在本机真跑一次 `node scripts/fetch-frp.ts`，退出码 0，`manager/vendor/frp/frpc.exe` 的 SHA-256 是 `2963409d1b4cdc60b00b36993fae695b2de2c5bebeafec6fdafc7b2c57094583`。
  - 实际跑的：本机 `node scripts/fetch-frp.ts` 退出 0，`manager/vendor/frp/frpc.exe` 的 SHA-256 是 2963409d…4583；再跑一次"已经装好"不下载；`--x` 退出 2；`--best-effort` 和 `MOOR_SKIP_FRP=1` 都退出 0；
  - 变异检查：去掉解出文件的校验、去掉"已经装好"的判断、去掉压缩包的校验，各自守着的用例失败；
  - THIRD_PARTY_NOTICES 登记 frp（Apache-2.0，许可证全文随可执行文件放在 manager/vendor/frp/LICENSE）。
- [x] 13.4 CI：要跑 frp 集成测试的 job（Windows 上的 host）照常下载；Linux 的 job 设 `MOOR_SKIP_FRP=1`。`docs/ci.md` 写明。验证：workflow 文件里两处都有；改 workflow 单独一个提交。
  - typecheck、linux 两个 Ubuntu job 和用不到 frp 的 ui job 设 `MOOR_SKIP_FRP=1`；host 在装依赖之后再跑一次不带 `--best-effort` 的 `node scripts/fetch-frp.ts`，下载失败在这一步报出来。
- [x] 13.5 自查并提交。验证：`pnpm check` 带上本组的测试通过；`pnpm scan:secrets` 没有发现。
  - `pnpm check` 带上本组 4 个 .ts（不带 package.json，免得 related 跑全部）通过，11 个用例；`pnpm scan:secrets` 没有发现。

## 14. PROXY v2 和使用端入口的前置层（public-entry「启用后使用端入口只接受经 frp 进来的连接」「来源地址取自 PROXY 头」；design 决策 7）

- [x] 14.1 先读安全审查必查项。本组涉及：解析不受信任的二进制头、来源地址的可信范围。验证：清单至少包括"头的长度有上限""读头有期限""`proxy` 模式只监听 127.0.0.1""`direct` 模式不解析头（不能靠伪造头改来源地址）"。
  - 头的长度有上限：地址段超过 536 字节只看到 16 字节固定部分就拒绝，缓冲最多一个上限加一块数据；
  - 读头有期限：3 秒，到期 destroy，日志 proxy_header_rejected 原因 timeout；
  - proxy 模式只监听 127.0.0.1，不管设置里是什么；
  - direct 模式不读任何字节，直接交给 HTTPS 服务器，伪造的头当成坏的 TLS 数据；
  - 拒绝的日志只带入口名和原因，不带头的内容。
- [x] 14.2 接口：`parseProxyV2(buf)` 的返回类型；`createFrontServer({mode, onConnection})`；`clientAddress(socket)`。验证：`npx tsc --noEmit -p .` 通过。
  - `parseProxyV2` 返回 need_more / ok{headerLength, source} / reject{reason}；`createFrontServer` 另有 `setMode`、`close`；网关加 `GatewayEntry.front`、`Gateway.setEntryMode`，`ManagerApp.setClientEntryMode`（第 15 组的公网入口和测试共用）。
- [x] 14.3 派子代理写场景测试，放在 `manager/test/scenarios/public-entry/`：
  - 子代理写：`proxy-protocol.test.ts` 41 个单元用例，`front-server.int.test.ts` 14 个集成用例（含三条来源地址接线检查和 direct 模式不认头），共用 `proxy-helpers.ts`；写完时 53 个因未实现失败。
  - 单元层：`parseProxyV2` 对 IPv4、IPv6、头不完整（要更多字节）、签名不对、v1、命令不是 PROXY、地址族不认识、长度超限；
  - 集成层（`net.connect` 手写头，不起 frp）：「不带头直连」「只监听本机」「头不合规」「头发了一半」「头和握手数据在同一个包里」；另加"`direct` 模式下连接先发来一个合规的 PROXY 头：握手失败，来源地址没有被改"；
  - 「经 frp 进来」和「登录审计里的地址」要真的 frp，放第 15 组。
  验证：测试能运行并失败。
- [x] 14.4 `frp/proxy-protocol.ts`；网关的使用端入口改成经前置层交给 HTTPS 服务器（`entries` 里使用端入口那一个）；`clientAddress` 接到子账号 API 的登录审计和 WSS 的连接日志。验证：14.3 的测试全部通过；已有的网关和子账号集成测试通过（`direct` 模式行为不变）。
  - 变异检查：proxy 模式照设置监听、不记来源地址、去掉读头期限、去掉长度上限、clientAddress 不看 `_parent`，各自守着的用例失败；
  - 回归：gateway-routing、sub-accounts、audit-log、manager/test/gateway 共 243 个，15 个在 5 秒处超时；单并发重跑剩 sub-accounts 的两个文件，和 HEAD 的临时检出同时跑这两个文件，两边都超时（HEAD 1 个、分支 2 个），整个文件耗时 25.7 秒对 24.3 秒，判断是宿主机负载（33 个 rustc）下 scrypt 慢，不是前置层；全面回归交给 CI。
- [x] 14.5 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/public-entry` 通过。
  - `pnpm check manager/test/scenarios/public-entry` 通过，66 个；spec:coverage 第 14 组对上 5/7（剩下 2 个要真 frp，第 15 组）。

## 15. 公网入口：配置、token、托管 frpc、状态、立即生效（public-entry「frpc 是固定版本并经过校验」第 13 组没做的场景、「在后台配置公网入口」「frp 的 token 不落到别处」「托管 frpc 进程」「公网入口的状态和原因」「启用、停用和改配置立即生效」；design 决策 7）

- [x] 15.1 先读安全审查必查项。本组涉及：frp 的 token、把管理员填的值写进配置文件、起子进程。验证：清单至少包括"token 不进数据库、配置文件、命令行、日志、审计、响应""地址和 token 的字符范围挡住引号、反斜杠、换行""只结束自己启动的 frpc（按 PID）""状态接口只听 127.0.0.1、密码每次现生成"。
  - token：只在 `<数据目录>\frp\token`（0600），配置文件里只有 `{{ .Envs.FRP_TOKEN }}`，命令行只有 `-c <配置文件>`，日志、审计、响应里都没有（输出行按原文替换），测试按字节搜数据库、配置文件、命令行、日志、审计文件；
  - 字符范围：地址 `^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$`、token `^[A-Za-z0-9_.~+/=-]{1,256}$`，写配置文件前 renderFrpcConfig 再查一遍地址和端口；错误响应只回 field；
  - 只结束自己起的 frpc：ChildProcess.kill 按自己的子进程，不按名字找；管理端被直接结束时由 libuv 的作业对象带走（见 review.md 第 22 条）；
  - 状态接口：webServer.addr 写死 127.0.0.1，端口向系统要，密码每次启动 `randomBytes(24)` 现生成、只经环境变量。
- [x] 15.2 接口：`GET/PUT public-entry` 的请求和响应类型；`frp/process.ts`、`frp/status.ts` 的函数签名。验证：`npx tsc --noEmit -p .` 通过。
- [x] 15.3 派子代理写场景测试，放在 `manager/test/scenarios/public-entry/`，文件名 `*.int.test.ts`，在 `vitest.config.ts` 里按平台排除（只在 Windows 上跑）。要真的 `frps.exe` 和 `frpc.exe`（第 13 组装好的），都在回环上，端口先向系统要：
  - 子代理写了 23 个场景（config、process、status、switch 四个文件和 frp-helpers.ts），写完时都因 404 失败；主代理之后另加「管理端退出」里 frpc 已连上的一个用例，改了测试的两处（见 review.md 第 22 条）。
  - 「启用时 frpc 不在或被换过」；
  - 「在后台配置公网入口」5 个；
  - 「frp 的 token 不落到别处」3 个；
  - 「托管 frpc 进程」4 个；
  - 「公网入口的状态和原因」3 个；
  - 「经 frp 进来」「登录审计里的地址」（出站连接绑在 `127.0.0.5` 上）；
  - 「启用、停用和改配置立即生效」3 个。
  测试结束时按 PID 结束自己起的 frps；不碰别的 frpc、frps 进程。验证：测试能运行并失败。
- [x] 15.4 `frp/config.ts`（生成配置，token 和状态密码只走环境变量）、`frp/process.ts`、`frp/status.ts`；`admin/api-public-entry.ts`；token 文件；审计 `public_entry.update`。验证：15.3 里配置、token、进程、状态的场景通过。
  - `frp/config.ts`、`frp/status.ts`、`frp/process.ts`、`frp/public-entry.ts`、`admin/api-public-entry.ts`；告警 `frpc_invalid`、审计 `public_entry.update`。
- [x] 15.5 立即生效：前置层换监听和模式；保存时重签使用端入口的证书并 `setSecureContext`。验证：15.3 的测试全部通过。
  - 网关加 `setEntryTls`（`setSecureContext`）；`ensureEntryCerts` 加使用端入口的额外主机名，启动时带上存着的 frps 地址；使用端入口在公网入口启用着时直接从 proxy 模式起。
- [x] 15.6 变异检查：去掉"token 走环境变量"（改成写进配置文件），确认「配置文件和命令行」失败；去掉地址的字符校验，确认「地址里有引号」失败。各自恢复。验证：两次变异各有测试失败，恢复后 `git diff` 干净。
  - token 写进配置文件：「配置文件和命令行」失败；地址不校验：「地址里有引号」失败；恢复后 `cmp` 一致。
- [x] 15.7 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/public-entry` 通过。
  - public-entry 全部 49 个通过（单并发；两个并发时 CPU 87%，收尾的 PowerShell 查询超时）；`pnpm check manager/test/scenarios/public-entry` 的类型检查只报第 20 组还没接线的文件（`backup.run`、`backup_failed`），本组的文件没有错误；spec:coverage 第 15 组 22/22。

## 16. 真实 IP、按地址限制登录、scrypt 并发分开（sub-accounts「最近登录的时间和来源地址」「按来源地址限制登录尝试」；admin-console「后台登录不被子账号登录挤占」；desktop-client「必须用子账号登录」MODIFIED 里新加的场景「登录尝试太频繁」「管理端忙」；design 决策 8）

- [x] 16.1 先读安全审查必查项。本组涉及：登录、限速、锁定。验证：清单至少包括"被限制的请求不校验密码、不计入锁定""被限制时密码对也不放行""最近登录的地址只在后台""限速表有上限"。
  - 被限制的请求在读请求体之后、校验密码和记用户名失败次数之前就回 429：「被限制的请求不计入锁定」、"被限制的请求不占 scrypt 的名额"守着；
  - 被限制时密码对也不放行、不签发凭据（`refresh_tokens` 行数不变）：「被限制时密码对也不放行」；
  - 最近登录的时间和地址只在后台的子账号接口：使用端入口 login、ticket、password 的成功和失败响应里都没有（last-login 的另加用例）；
  - 限速表最多 10000 个地址、满了淘汰最久没用的（`ip-throttle.test.ts`）；IPv6 按 /64 归并，IPv4 映射的 IPv6 按 IPv4；
  - `rate_limited` 审计不带用户名和密码，同一地址每分钟最多一条（「被限制的请求记审计」）；
  - 后台登录和子账号登录各用一个 scrypt 限流器（admin-console 的 2 个场景）。
- [x] 16.2 派子代理写场景测试：
  - 集成层（`manager/test/scenarios/sub-accounts/`，时钟注入，不同来源用 `127.0.0.x` 的本地地址）：「最近登录的时间和来源地址」3 个、「按来源地址限制登录尝试」8 个；
  - 集成层（`manager/test/scenarios/admin-console/`）：「后台登录不被子账号登录挤占」2 个（scrypt 用可注入的慢实现把名额占住，不靠真的并发压）；
  - 界面层（`client/test/scenarios/desktop-client/`）：「登录尝试太频繁」「管理端忙」，共 2 个。
  验证：测试能运行并失败。
  - 子代理写了 22 个场景（spec:coverage 22/22）加"被限制的请求不占 scrypt 的名额""改成 2 立即生效"和 `ip-throttle.test.ts` 的单元测试。测试要算 11 到 25 次 scrypt，子代理给这几个新文件的用例写了 15 到 30 秒的期限（新用例自己的期限，不是放宽已有测试），review.md 记了一条。
- [x] 16.3 数据库第 4 个迁移（`sub_accounts.last_login_at`、`last_login_ip`，`vms.agent_version`、`vms.upgrade`）；登录成功时更新；后台子账号接口带上两个字段。验证：「最近登录的时间和来源地址」通过；迁移的单元测试覆盖从版本 3 升上来。
  - 第 4 个迁移同时带上第 17 组要的 `vms.agent_version`、`vms.upgrade`；`store.test` 加了从版本 3 升上来的用例；P2 的「建子账号（列表的形状）」用 `toEqual` 比整个列表，按 ADDED 的需求补上两个新字段（不是放宽断言）。
- [x] 16.4 按地址的令牌桶（`accounts/ip-throttle.ts`）、设置 `login.ipAttemptsPerMinute`、审计 `rate_limited`；使用端对 429 的提示；使用端对登录 503 的提示（`loginFailureText` 返回 `BUSY_TEXT`）。验证：「按来源地址限制登录尝试」和界面层的「登录尝试太频繁」「管理端忙」通过。
  - 使用端：`loginFailureText` 对 429 回"尝试太频繁，请稍后再试"、对 503 回"管理端忙，请稍后再试"；改密码对话框对 429 同样提示。界面层「登录尝试太频繁」「管理端忙」通过（子代理自己起测试管理端，`scryptGates` 用 hold 占住名额）；`connection.int.test.ts` 补了 429、503 的两处断言和改密码 429 的一行。变异检查：去掉登录的 429、改密码的 429、登录的 503，各有用例失败。
- [x] 16.5 scrypt 的限流器拆成两个实例。验证：admin-console 的 2 个场景通过；P2 已有的"排队超过上限回 503"测试通过。
  - 子账号的限流器同时 4 个、排队 64 个，后台的同时 2 个、排队 16 个；`ScryptGate` 加了只给测试用的 `hold`（拿到名额后、算 scrypt 前等它）。P2 的"排队超过上限回 503"在 sub-accounts 和 admin-console 的回归里通过（210 个里 209 个通过，失败的是上面那条形状断言，改后通过）。
  - 变异检查：去掉按地址限制 9 个失败；后台用子账号的限流器 2 个失败；不记最近登录 4 个失败；改每分钟次数不立即生效 1 个失败；每次被限制都记审计 1 个失败。
- [x] 16.6 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/sub-accounts`、`manager/test/scenarios/admin-console` 通过。
  - 管理端部分 4d75dad，使用端部分本提交。

## 17. 管理端的升级调度（agent-upgrade「自动升级不打断对话」「升级的结果和失败后的处理」「立即升级」；design 决策 9）

- [x] 17.1 接口：`upgrade/package.ts` 的 `agentPackage(): Promise<{version, tar} | null>`；`upgrade/upgrader.ts` 的类型；`POST vms/:id/upgrade`。验证：`npx tsc --noEmit -p .` 通过。
  - 接口：`upgrade/package.ts`（`packageVersion`、`agentPackage(repoRoot?, lister?)`）、`upgrade/upgrader.ts`（`Upgrader`、`UpgradeRecord`、常量）；VmView 加 `agentVersion`、`upToDate`、`upgrade`；设置 `upgrade.auto`；告警 `upgrade_failed`；审计 `vm.upgrade`。`GET infra` 加 `agentPackage: {version, reason}`（算不出包时 reason 为 `no_package`）。
- [x] 17.2 派子代理写场景测试，放在 `manager/test/scenarios/agent-upgrade/`，集成层（`startTestManager` 的 `upgradePackage` 给假的包和版本；进程内中转端的 `upgrade.apply` 由测试控制：改它报告的版本后重连、或者不改；时钟注入）：这三条需求的 15 个场景。验证：测试能运行并失败。
  - 子代理用原始连接扮演中转端（不用进程内中转端：时机和回应更好控制），回 `agent.health`、`session.list` 和 `agent.upgrade.*`，按顺序记下收到的 mgr 请求；15 个场景加 chunk 的大小和顺序、`timeout` 原因、179 秒时还在等、前两次失败不告警、在等时点立即升级、没报版本时立即升级，共 28 个用例（含单元测试 6 个），spec:coverage 15/15。
- [x] 17.3 `upgrade/package.ts`（版本是 tar 的 SHA-256 前 16 位；算不出来返回 `null`）。验证：单元测试覆盖"同样的文件算出同样的版本""改一个字节版本就变""列不出文件时返回 `null`"。
  - `upgrade-package.test.ts`：同样的文件同样的版本、改一个字节版本就变、不进包的文件改了版本不变、lister 抛错和文件不在磁盘上时返回 null。
- [x] 17.4 `upgrade/upgrader.ts`、健康轮询后的判断、队列、结果写 `vms.upgrade`、审计、告警；`api-vms.ts` 的立即升级；VM 接口带上版本和升级结果。验证：17.2 的测试全部通过。
  - HealthPoller 存下健康信息时一并存 `vms.agent_version`，之后调 `onHealth`；失败在 commit 后 180 秒的计时器到期时判定，原因取 commit 之后报上来的、版本是目标版本、ok 为 false 的 `lastUpgrade.reason`，否则 `timeout`。test-kit 不给 `upgradePackage` 时升级功能关闭（不现算仓库的包，别的测试不变慢）。
- [x] 17.5 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/agent-upgrade` 通过。

  - 变异检查：不看有没有对话在跑 3 个失败；不看 upgrade.auto 1 个；三次失败后照样重试 1 个；失败原因不取 lastUpgrade 2 个；不限一次一台 1 个。"传包时断开立即记失败"那一处去掉后全部通过（路由对在途请求回 agent_offline，#run 已经据此记失败），删掉了这个多余的分支。
  - 回归（vm-health、host-infra、vm-lifecycle、admin-console、agent-upgrade、claude-sign-in、usage-report 等 45 个文件）：VmView 形状断言（`VM_VIEW_KEYS`、「新建成功（列表和详情的形状）」）按 ADDED 的需求补上三个字段；3 个 5 秒超时单独重跑通过（宿主机负载）；admin-console 的 `p3b-settings` 是第 21 组还没实现的新测试。

## 18. 使用端安装包：打包脚本和使用端（client-package「连接文件的格式」；desktop-client「必须用子账号登录」MODIFIED、「安装包自带连接信息」「手选的 CA 文件只保存证书」「重连时证书校验失败要说明原因」；design 决策 11）

- [x] 18.1 先读安全审查必查项。本组涉及：使用端信任哪个 CA、连哪个地址、CA 私钥不落盘。验证：清单至少包括"连接文件不合规时不连接、不退回手填""`caPem` 里有私钥时拒绝""带连接文件时没有改地址的入口""手选的 CA 文件里的私钥不进数据目录"。
  - 连接文件不合规时不连接、不退回手填：`ConnectionManager` 进 `broken`，`start`、`login` 都不调 account-api、不建客户端；登录页整个不显示，只有损坏的提示；
  - `caPem` 里有私钥时拒绝：块之外只能有空白，私钥块算"别的内容"；每个块要能解析成 X.509；打包脚本和使用端用同一个校验函数，打包脚本在打包之前就以非 0 退出；
  - 错误信息不回显字段内容：只写字段名（`url`、`caPem`），多余的键也不回显键名；
  - 带连接文件时没有改地址的入口：登录页不渲染地址和 CA 两项（连 testid 一起去掉）；`setCa`、`setCaFile`、`clearCa` 不起作用，`auth:pickCa` 不开对话框；`login` 的地址参数不用；`auth-store` 里保存的地址和 CA 不用；
  - 手选的 CA 文件里的私钥不进数据目录：`auth:pickCa` 读文件的逻辑挪进 `ConnectionManager.setCaFile`，只把 `CERTIFICATE` 块交给 `setCa`，原文不留在状态里、不进错误信息；
  - 打包进去的连接文件就是校验过的那份：打包脚本把读到的原文写进临时目录再交给 electron-builder，不在校验后再读一次用户给的路径；
  - TLS 校验不关：证书校验失败只加说明、照旧重试，不改 `ca`、不放宽校验；`MOOR_CONNECTION_FILE` 只在没打包时认，打包后只读 `resources/` 下的文件。
- [x] 18.2 派子代理写场景测试：
  - 先写接口：`client/src/main/bundled-connection.ts`（`parseConnectionFile`、`certificateBlocks`、`connectionFilePath`、`loadBundledConnection`）、`client/scripts/dist-args.mts`（`parseDistArgs`、`builderArgs`，`dist.mts` 一加载就打包，单元测试引用不了）、`ConnectionManager` 的 `bundled` 选项、`setCaFile`、`view().bundled`、phase `'broken'`、`connectionStateText`；`ids.bundleBroken`。
  - 子代理写：`client-package/connection-file.test.ts`（22 个）、`client-package/dist-args.test.ts`（11 个，含两次 `dist.mts --connection <不合规的文件>` 子进程）、`desktop-client/bundled-connection.int.test.ts`（6 个）、`pick-ca.int.test.ts`（2 个）、`ticket-tls.int.test.ts`（8 个，含 `connectionStateText` 本身 2 个）、`bundled-connection.ui.test.ts`（2 个），共用 `bundle-helpers.ts`；写完时单元、集成层 49 个因未实现失败，界面层两个当时因宿主机负载在 60 秒期限处超时（实现后重跑通过）。子代理补的 429、503 两条属于第 16 组，已去掉（review.md 27）。
  - 「合规的连接文件」「不带连接文件」：用户 2026-12-25 决定不做端到端，不写。实施时手动打过一次包（`dist.mts --connection <合规文件> --out <临时目录>`）：退出码 0，`win-unpacked/resources/moor-connection.json` 和给的文件逐字节相同，临时目录已删。
  - 单元层（`client/test/scenarios/client-package/`）：连接文件的校验函数对「地址不是 wss」「caPem 里混进了私钥」和缺字段、多余的键、不是 JSON；`dist.mts` 的参数解析；
  - 界面层（`client/test/scenarios/desktop-client/`，用 `MOOR_CONNECTION_FILE`）：「只填用户名和密码」「连接文件损坏」；
  - 集成层（主进程的登录状态机，不起 Electron）：「退出登录之后」「换了新的安装包」「没有连接文件」；「手选的 CA 文件只保存证书」的 2 个场景（选文件的对话框换成注入的文件路径，查数据目录里每个文件的内容）；「重连时证书校验失败要说明原因」的 4 个场景（`AccountApi` 的替身让 `ticket` 抛 `kind` 为 `tls` 的 `AccountApiError`，再换成成功或 `network`；断言 `ConnectionView` 和状态文字）。界面怎么拼这句话只在一处做，集成层断言到那一处的输出；
  - 端到端层（第 23 组，真的打一次包）：client-package「合规的连接文件」「不带连接文件」。
  desktop-client「必须用子账号登录」原有的 7 个场景的测试不动。
  验证：测试能运行并失败。
- [x] 18.3 连接文件的校验（`client/src/main/bundled-connection.ts`，`dist.mts` 也用它）；`dist.mts --connection`。验证：18.2 的单元测试通过；不带参数时 `node client/scripts/dist.mts` 的行为不变（已有的打包测试通过）。
  - client-package 下 33 个单元测试通过。不带 `--connection` 时交给 electron-builder 的参数和原来一样（`builderArgs` 的单元测试断言正好是 `--win zip --x64 --projectDir <dir>` 加可选的产物目录）；已有的打包测试 `package.ui.test.ts` 是界面层，按本组的约定交给 CI。
- [x] 18.4 使用端：启动时读连接文件；登录页按有没有连接文件显示；`auth-store` 的地址和 CA 被连接文件盖过；损坏时的页面；`auth:pickCa` 只把 `CERTIFICATE` 块交给 `setCa`（取块的逻辑挪进可以单独测的函数，和连接文件的校验共用）；换票据遇到证书校验失败时记下原因、交给界面的状态文字，成功或换成别的失败原因时清掉。验证：18.2 的界面和集成测试通过；`client/test/scenarios/desktop-client/` 里登录相关的已有测试通过。
  - 本组集成测试 16 个、界面层 2 个通过；已有的 `client/test/connection.int.test.ts`、`ticket-reconnect.int.test.ts`、`closed-by-manager.int.test.ts` 通过。登录相关的已有界面测试（`login.ui` 等）交给 CI。
  - 补了一条单元测试（`connection.int.test.ts`「换票据先证书校验失败、再回 500」）：四个场景都没覆盖"失败原因换成别的回应"时清掉说明。
  - 变异检查（每处用 Edit 改掉、`git diff` 确认、跑测试看失败、恢复）：换票据不记 `tls` → ticket-tls 5 个失败；换票据拿到回应时不清 → 新补的单元测试失败；带连接文件时 `start` 用保存的地址 →「换了新的安装包」失败；`login` 不用连接文件的地址 →「退出登录之后」等失败；`setCa`、`clearCa` 不拦 → 2 个失败；`setCaFile` 整个文件交给 `setCa` →「文件里同时有证书和私钥」失败；`broken` 时 `start` 照常读保存的凭据连接 →「连接文件损坏」失败；`main.js` 不传 `bundled` → 界面层 2 个都失败。`login` 里给 `broken` 单独加的判断去掉后测试全过（`phase !== 'login'` 已经拦下），按"不加没测到的分支"删掉了。
- [x] 18.5 自查并提交。验证：`pnpm check` 带上本组的测试文件通过（界面层的交给 CI，本机只跑本组的两个）。

## 19. 使用端安装包：管理端（client-package「在后台生成安装包」「安装包过期时提示」「下载安装包」「安装包里没有凭据」；design 决策 11）

- [x] 19.1 派子代理写场景测试，放在 `manager/test/scenarios/client-package/`，集成层（打包的子进程换成注入的假构建：读连接文件、写一个里面有 `resources/moor-connection.json` 的 zip）：「在后台生成安装包」7 个、「安装包过期时提示」2 个、「下载安装包」3 个；「安装包里没有凭据」的「检查包的内容」在集成层用假构建测一次（看交给构建的连接文件），端到端层用真的包再测一次。验证：测试能运行并失败。
  - 写测试的子代理只看规格和接口：client-package 的 build（8）、outdated-download（5）、no-credentials（1），用假的打包命令；spec:coverage 第 19 组 13/13。
- [x] 19.2 `client-package/`：地址的取法、生成任务、`current.json`、过期判断、下载；`admin/api-client-package.ts`；审计 `client_package.build`。验证：19.1 的测试全部通过。
  - 实现子代理：`client-package/connection.ts`、`address.ts`、`builder.ts`、`admin/api-client-package.ts`，另加 lifecycle（3：启动清理、CA 变了判过期、关闭时结束打包子进程）；共用文件（app.ts、http.ts、server.ts、audit/types.ts、test-kit）由主代理按它的脚本接上。没启用公网入口时地址用这次启动生效的主机名和使用端入口实际监听的端口（改了没重启不进证书），加了对应用例。
- [x] 19.3 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/client-package` 通过。
  - 子代理在副本里做了 15 项变异检查，各自有用例失败（见 review.md）；接上后主代理补一项：去掉 `clientPackage.start()`，启动清理的用例失败。client-package、admin-console、admin-session-api 107 个通过；界面层 p3b-infra-page、smoke 6 个通过；pnpm typecheck 通过。

## 20. 备份（manager-backup「每天备份一次管理端的数据」「备份的保留」「备份失败时告警」「在后台看备份和手动备份」「备份里的秘密不进日志」；design 决策 12）

- [x] 20.1 先读安全审查必查项。本组涉及：备份里有 CA 私钥和 frp 的 token。验证：清单至少包括"日志、审计、清单里没有秘密的内容""备份目录的权限""半份备份不留正式名字"。
  - 日志只记名字、大小、文件名列表、删了几份、错误类别和步骤，审计 detail 是 {name, sizeBytes, removed} 或 {step}，告警 detail 是 {error, step}，清单只有 name、size、sha256，都不带 err.message；「日志和审计」「清单里没有内容」两个用例守着；
  - 备份目录在数据目录外时 Windows 上跑 icacls（参数数组）收权限，私钥和 frp token 复制后 chmod 0600；
  - 先写 `.tmp-<名字>-<随机>`，清单写完才改名，失败删掉，启动时清残留。
- [x] 20.2 派子代理写场景测试，放在 `manager/test/scenarios/manager-backup/`，集成层（临时数据目录，时钟注入，`link` 函数可注入）：五条需求的 15 个场景。「用备份能恢复」起第二个测试管理端来验。验证：测试能运行并失败。
  - 按协调会话 2026-12-25 的提速安排，第 20 组由一个并行的子代理做模块，它再派一个只看规格和接口的子代理写了 15 个场景（另两条对照）；主代理接线后补了"改钟点立即生效"的用例。
- [x] 20.3 `backup/run.ts`（`node:sqlite` 的 `backup()`、复制、硬链接或复制、清单、改名）、`backup/schedule.ts`（到点、保留、启动时清临时目录）、设置的三个键、`admin/api-backup.ts`、告警和审计。验证：20.2 的测试全部通过。
  - 变异检查（子代理做）：不用 `.tmp-`、保留天数差一天、失败时也删旧备份、失败时不删临时目录、启动时不清 `.tmp-`、建不了硬链接时不复制、把 token 写进日志，各有用例失败；主代理接线后：去掉 `backup.start()`「立即备份」等两个失败，去掉 reschedule 新补的用例失败。
- [x] 20.4 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/manager-backup` 通过。
  - manager-backup 18 个、admin-session-api 通过；spec:coverage 第 20 组 15/15；`pnpm typecheck` 通过。

## 21. 后台页面和设置项（admin-console「后台的基础设施页」「P3b 新增的设置项」；design 决策 13）

- [x] 21.1 派子代理写场景测试：
  - 集成层（`manager/test/scenarios/admin-console/`）：「P3b 新增的设置项」剩下的 4 个场景（来源限制的 2 个已在第 12 组）；
  - 界面层（`manager/test/ui/`，照 P2 后台界面测试的做法）：「后台的基础设施页」7 个场景里留「在页面上配公网入口」「未连通的原因按原文显示」「重新安装网络要确认」3 个；其余 4 个在集成层断言接口返回的数据（页面只是照着显示）。
  验证：测试能运行并失败。
  - 子代理写：admin-console 的 p3b-settings（4 个场景加对照，12 个用例）、p3b-infra-page.int（4 个场景在集成层断言接口数据）、界面层 p3b-infra-page.ui（5 个）和 p3b-vm-subs.ui（2 个），`ids.ts` 追加 30 个 data-testid；spec:coverage 第 21 组 13/13。「未连通的原因按原文显示」用 `page.route` 拦下 `GET public-entry` 回指定的原因（假 frpc 过不了 SHA-256 校验，"日志行到原因"由 public-entry 的测试覆盖）。
- [x] 21.2 设置的新键和校验（`settings.ts`、`api-settings.ts`）。验证：设置项的场景通过。
  - 新键 `hyperv.vmRoot`、`hyperv.imageCache`（空字符串或绝对路径）、`hyperv.uplinkSwitch`（1 到 100 个字符，没有控制字符、首尾没有空白），三个都进 RESTART_KEYS；有未销毁的 VM 时改 `hyperv.vmRoot` 回 409 `vms_exist`，整个请求不写；serve 按设置取 VM 根目录、镜像缓存目录和上行交换机（测试的 names 优先）。`ERROR_MESSAGES` 补了 P3b 新的错误代码。设置页加七个标签。
- [x] 21.3 `admin/ui/`："基础设施"页五块；VM 页的版本、升级结果和"立即升级"；子账号页的最近登录；`data-testid` 进 `manager/test/ui/ids.ts`。数据一律用 `textContent`。验证：21.1 的测试全部通过。
  - 页面由子代理按测试和 data-testid 实现（app.js、index.html、dom.js、style.css）。测试的 `waitExactText` 用 `hasText` 正则，Playwright 把正则序列化进选择器，文字里有引号就解析出错；主代理改成等可见后轮询 textContent 逐字相等（期限不变）。变异检查：未连通原因改用 innerHTML 显示，「未连通的原因按原文显示」失败。
  - 界面层 p3b-infra-page 5 个、p3b-vm-subs 2 个、smoke 2 个、P2 的 web.ui 6 个通过；ids.test 通过。
- [x] 21.4 自查并提交。验证：`pnpm check` 带上 `manager/test/scenarios/admin-console` 通过。
  - p3b-settings、p3b-infra-page.int、admin-session-api、p3b-agent-source-setting 40 个通过；pnpm typecheck 通过。使用端安装包那一块等第 19 组的路由注册后才有真实数据（现在接口 404 时显示"不可用"）。

## 22. 文档（design 决策 15；不写场景测试：纯文档）

- [x] 22.1 `docs/architecture.md`：第 7 节 P3b、P4 两行，第 5 节"v1 先不做"那行，4.4 的 Hyper-V 编排和 frpc 两条。第 1 节不改。单独提交。验证：`git diff` 里没有第 1 节的改动。
  - 改了 4.4 的 Hyper-V 编排（加 P3b 的四条）和 frpc、第 5 节"不做"那行和"品牌"那行、第 7 节 P3b 和 P4 两行；`git diff` 的改动从第 218 行开始，第 1 节（第 5 到 29 行）没动。P3b 那行的验收写明端到端测试用户决定不做。
- [x] 22.2 `docs/operations.md`（新）：部署步骤、防火墙要放行的那一条、frps 的推荐配置、公网入口怎么填、安装包怎么发、备份和恢复、旧镜像怎么清理、升级失败怎么看、给 `manager\vendor\frp` 加杀毒排除。验证：文件里这九项都有；里面的命令在本机核对过能跑（只读的那些）。
  - 文档由子代理先按设计写，第 16–21 组实现后另一个子代理逐条按代码核对、改正（恢复步骤整个重写：VM 开着时数据目录改不了名，改成只挪开备份里有的那几样）。九项都在；只读命令在本机跑过（fetch-frp、Get-FileHash、Get-NetFirewallRule、preflight.ps1、Get-MpPreference、frps verify 等，结果见 review.md）。第 5 节安装包等第 19 组实现后再对一遍。
- [x] 22.3 `docs/hyperv.md`：`dropAddresses`、`list-switch-vlans`、`salt` 和进度、token 的新规则、seed 写 resolv.conf。验证：每一项在文档里搜得到。
  - `dropAddresses`、`list-switch-vlans`、`salt` 和进度、token 规则（base64url）、seed 写 resolv.conf 五项都在，和代码一致。
- [x] 22.4 踩坑记录：实施中记下的，核对 `docs/lessons.md` 和 `docs/lessons-summary.md` 各有对应的一条。验证：两个文件的条数对得上。
  - 本变更记了 4 条（f18bf67、77b5891、5f0b77f，以及更早的），`docs/lessons.md` 71 条、`docs/lessons-summary.md` 71 行，对得上。

## 23. 收尾

- [x] 23.1 派子代理写端到端测试（design 决策 17）：
  - 用户 2026-12-25 决定不做端到端测试（原话"端到端测试不做了"）：这一项不做。前几组已经加进 P3a 端到端文件里的用例留着，不删、不加 skip，只是不跑；原定放端到端层的场景在 review.md 的对照表里逐条列出。
  - `manager/test/scenarios/p3b/full-chain.e2e.test.ts`：全链路 8 步。里面覆盖 agent-upgrade「真实的 VM 上升级和退回」、hyperv-provider 的自动开机在真实 Hyper-V 上的一次、public-entry 在真实 VM 链路上的一次；
  - 并进 P3a 的三个端到端文件：第 2、3、4、5、6 组写明放端到端的场景；
  - 对话经公网入口：用开发 VM 原有登录的中转端，管理端开公网入口，经 frps 走一轮对话（haiku）；
  - 真的打一次安装包：后台生成、下载、解开、Playwright 启动、只填用户名和密码登录成功；包的内容里没有凭据。
  验证：`MOOR_E2E=1` 下这些文件能被收集到（不在这一步跑）。
- [x] 23.2 场景对照：`pnpm spec:coverage p3b-vm-access --strict`，把对照表写进 `review.md` 开头。验证：合计行里没有缺测试的场景。
  - 合计 235 个场景，对上 232 个；没对上的 3 个都是原定放端到端层的（用户决定不做端到端），按用户的要求在 review.md 的对照表里逐条写明没有测试，不加占位测试。合计行里因此有 3 个缺测试，这是用户的决定，不是漏写。
- [x] 23.3 统一审查，只做一轮（见开头「审查」）：`git diff <提案提交>..HEAD`，功能、安全各一个审查子代理，按模块给文件清单。采纳的只改确实是 bug 或安全漏洞的，每条单独提交、写明是哪条意见；其余记进 `review.md`。验证：`review.md` 里每条意见都有"采纳并已改 / 记下不改"和理由。
  - 功能审查 24 条、安全审查 6 条（S1 同 F13）。采纳并已改 20 条（F1–F15、F17、F21、S2、S4，外加 F3 的后台显示），三个修复子代理按互不重叠的文件并行改，每条单独提交、先写复现的测试、做变异检查；记下不改 10 条（F16、F18–F20、F22–F24、S3、S5、S6），理由在 review.md「统一审查」。S5、S6 的前提写进了 operations.md（530ef80），design.md 按修复补了细节（40e2fe2）。
- [x] 23.4 用 merge 把最新的 main 合进分支，`pnpm scan:secrets` 没有发现后推送，等 CI。验证：这次推送的提交上 workflow 的所有 job 都成功（`pnpm ci:wait`）。
  - main 自 c1eac19 没有新提交，不用 merge。运行 51659659521（421832d）全过；审查修复后 51666557154、51670128641 两次在 host (1) 挂了共 4 个计时敏感用例，按协调会话的决定改了公网入口测试的收尾（e9b325c）、把 CI 的 host job 并发压到 2（184ab06），之后在 230d528 上连续两次全过：51671999353、51672886821。详见 review.md。
- [x] 23.5 跑端到端（已同意）。先看宿主机负载：单独跑一次 `shared.ui`，明显比 40 秒慢就等一等再跑（P2 收尾时，别的工作区编译期间 Electron 慢到分钟级）。先 `node manager/test/hyperv/preflight.ts`，再 `MOOR_E2E=1 pnpm test:e2e`。同一时间只跑一个端到端。验证：全部通过。失败时先查原因：是本变更引入的就修（修完过单项测试、推送等 CI、重跑失败的那个文件）；查明是测试的前提写错或宿主机环境的，把数据发给协调会话定。
  - 用户 2026-12-25 决定不做端到端测试（原话"端到端测试不做了"）：这一项不做。前几组已经加进 P3a 端到端文件里的用例留着，不删、不加 skip，只是不跑；原定放端到端层的场景在 review.md 的对照表里逐条列出。
- [x] 23.6 收尾：
  - `review.md` 写清：CI 的运行号、端到端的结果、没处理的审查意见、没验证到的两件事（后台发起真实授权只有录制回放测过；镜像里的新版 claude 配 SDK 0.3.330 能不能对话没测过）；
  - 归档变更（`/openspec-archive-change`），`git merge --no-ff` 合回 main，合并提交写明变更名、包含的功能、CI 运行号、端到端结果、审查记录的位置；推 main，等 main 的 CI；删远端分支、worktree 和留下的 `node_modules`；
  - 把结果发给协调会话：合并提交号、main 的 CI 运行号、留给用户的事。
  验证：main 上的 CI 全部 job 成功；`git worktree list` 里没有本变更的 worktree。
  - review.md 写了 CI 运行号、端到端没跑、没处理的审查意见、没验证到的事和范围外的问题；归档 d77ec8b；合回 main 和收尾的结果在合并提交和发给协调会话的报告里。
