# p3b-vm-access 审查记录

## 场景对照

（第 23 组送审前填写。）

## 实施中自己定下的事项

1. 第 1 组的提交前检查：`pnpm check packages/test-kit` 带上的是 test-kit 的源码目录，`vitest related` 由它找出几乎全部测试（agent、manager、client），宿主机忙时到处 5 秒超时、每次不同。本组只加了新文件 `fake-hyperv.ts` 和两处类型、透传，改成跑 `pnpm typecheck` 加 test-kit 自己的测试目录（`pnpm test:related packages/test-kit/test`）。其中 `sandbox.int.test.ts` 的 3 个用例和 `temp.test.ts` 的 1 个用例单独跑也超时（每个用例要起几次 Git Bash，宿主机上另有十个 rustc 在编译），和本组的改动无关，留给 CI 判定。
2. 第 2 组：`powershell-files.int.test.ts` 的「交换机名不合格：退出码 2」单独跑也超时（7.9 秒）。宿主机上 `powershell.exe -Command "exit 0"` 冷启动要 6.2 秒，用例没有单独给期限，用的是集成层默认的期限；这个文件和 `install-network-admin.ps1` 本组都没改，留给 CI 判定，不放宽期限。
3. 第 2 组：「接交换机之前确认它是 Private」在单元层由假 runner（照 psm1 的规则）测，psm1 本身的检查只在真实 Hyper-V 的端到端里测（`provisioning.e2e.test.ts`）。没有在 TS 一侧再加一次 `getSwitch` 查类型：会改变 `createVm` 交给 runner 的调用序列，P3a 的测试按这个序列断言。
4. 第 2 组：端到端的「交换机不是 Private」由测试自己用 `New-VMSwitch -SwitchType Internal` 建交换机。宿主机上普通用户建不了交换机时这一步会失败（P3a 因此给 Private 交换机准备了共用的 `moor-test-shared-sw`），第 23 组跑时再看。
5. 第 3 组：宿主机的公网地址放进单独的 nft 集合 `host_public`（`type ipv4_addr`，不带 interval，空时不写 elements），forward 里在 `@host_target drop` 之后、放行规则之前加 `ip daddr @host_public drop`。不并进 `private`：`private` 是 interval 集合，地址落在已有网段里时 nft 报元素重叠。`dropAddresses` 去重后写入；`validate.ts` 加 `ipv4` 规则（每段 0–255、不带前导零），只在 TS 一侧用（psm1 不收这个参数）。
6. 第 3 组：`manager/test/hyperv-unit/router-config.test.ts` 原来断言 `PRIVATE_RANGES` 正好是 P3a 的 5 个网段，按 MODIFIED 的需求改成规格列出的 14 个（需求变了，不是迁就实现）。
7. 第 4 组：`resolvConfCommand` 把网关直接写进 `printf` 的参数（`printf '%s\n' 'nameserver <网关>' 'options edns0'`），不用决策 10 里 `printf 'nameserver %s\n...' <网关>` 的写法：网关已校验是 IPv4，两种写法结果一样，前一种命令文本里能直接看到地址。路径只接受 `/[A-Za-z0-9._/-]+`。
8. 第 5 组：Ubuntu 24.04 默认的 `50unattended-upgrades` 除了安全源还列了发行版本身的源（`${distro_id}:${distro_codename}`，不带后缀），和「只有安全源」对不上。`52moor-unattended-upgrades` 用 `#clear Unattended-Upgrade::Allowed-Origins;` 清空后只列 `-security` 和两个 ESM 安全源，符合决策 10「只有安全源」的本意，规格不改。已在开发 VM（24.04）上用 `APT_CONFIG` 指到临时目录核对：加这个文件前 `apt-config dump` 列出不带后缀的源，加之后只剩三个安全源，`Automatic-Reboot` 为 `"false"`。
9. 第 6 组：`manager/test/scenarios/vm-health/admin-only.int.test.ts` 在宿主机忙时（十来个 rustc）每次有不同的用例 5 秒超时，单独跑全部通过、每个 2–4 秒（每个用例都要建管理员会话和子账号，登录是刻意做慢的）。本组只给健康信息加了两个字段，和超时无关，留给 CI 判定，不放宽期限。
10. 第 6 组升级脚本的细节（规格没写的）：版本只认小写十六进制（版本来自 SHA-256 的十六进制输出）；版本文件允许一个结尾的 `\n`，`\r\n` 不认；要升到的版本就是当前版本时什么都不做，记成功、以 0 退出；装包失败时删掉装了一半的新目录；连不回退回之后新目录留着（下次升到同一版本时装包脚本先删再装）；换链接失败记原因 `switch_failed`。链接写相对路径 `agent-<版本>`。
11. 第 6 组：端到端「管理端看到的版本」要以 cid mgr 调 `agent.health`，子代理给 `manager/test/hyperv/vm-gateway.ts` 加了直通的 `requestAgent`（只加不改）。
12. 第 7 组收包的细节（规格没写的）：收包期间的文件固定叫 `incoming.part`；commit 成功（apply 返回）之后 idleMs（默认 10 分钟）内再 begin 回 busy，之后放开（脚本没把中转端重启的话，管理端可以再试）；commit 时暂存目录里别的 `.tar` 删掉，只留这一个包；apply 失败删掉这个包，可以重新 begin；base64 只认标准字母表、必须带填充。
13. 第 8 组：VLAN 没有空号时以 `HyperVOpError('createVm', 'hyperv')` 失败（新建标 `provider_error`）；providerData 形状不对时，弹出 seed、重启、查状态以 `not_found` 失败，销毁按 `<前缀><vmId>` 删。规格「之后的操作按保存的名字」里的"查状态"在管理端里还没有调用方（第 11 组的核对会用），测试直接调 provider。
14. 第 9 组启动准备的细节：构建锁在 buildImages 发出第一个进度事件（说明缓存没命中、要构建）时才拿，缓存命中时不碰锁；锁里的 PID 是自己时按留下的旧锁接管；`building` 的 `kind`、`phase` 跟着最后一个进度事件走，`startedAt` 是这次构建开始的时间；重新构建在检查缓存期间也回 busy；关闭管理端时不等正在跑的构建（真的构建停不下来），之后的结果不再写库；`infra.image`、`infra.imageSalt` 存在 settings 表里，但不是后台的设置项（resolveSettings 不认识它们）。
15. `hyperv.enabled` 提前到第 9 组：`serve` 在 Windows 上接上 Hyper-V 以后，起 `serve` 子进程的测试会在后台下载 Ubuntu ISO、建 `moor-build-` 开头的构建 VM（不是 `moor-test-` 前缀）。这两个测试在 init 之后把它设成假。测试脚手架 `startTestManager` 不走 serve，不受影响。
16. 第 10 组：审计里"操作者 system"记成 `actor: null`（和 P2 的 `vm.destroy_step` 一致）。两次因地址重建之间的 5 分钟只从上一次因地址的重建算起，启动时的安装不算；距上次满 5 分钟（含）的那次比对就重建。权限失败时的命令是 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File manager\hyperv\install-network-admin.ps1 -SwitchName <交换机>`（相对仓库根目录，在仓库里运行）。防火墙的真查询会启动 PowerShell，库里默认不查（状态 unknown），只在 `main.ts` 打开。`hypervAvailable` 还是默认能用：Hyper-V 不能用时第一次调用 runner 就失败，网络状态 failed、新建 VM 回 network_not_ready。GET infra 的"中转端包版本"在第 17 组加。
17. 第 11 组：离线时长按库里的 `lastSeenAt` 算（没有时按本进程启动的时间）；vm_missing、vm_orphan 的"只告警一次"按库里有没有同一台（同一个名字）的未处理告警判断，所以管理端重启后不会重复告警，管理员标为已处理之后如果还对不上会再告警一次；VM 在 Hyper-V 上又出现了，把它的 vm_missing 标为已处理。核对第一次在启动后 `RECONCILE_READY_POLL_MS` 看就绪，没就绪每 60 秒再看。
18. 第 12 组：`agentEntry.allowFrom` 的上行交换机名这一组先取 `hyperv.names.uplinkSwitch`（默认 `Default Switch`），第 21 组的设置项接上后用设置；网卡上有多个 IPv4 地址时落在任一网段里就接受；掩码不是连续的 1 的地址不算；IPv4 映射的 IPv6 来源（`::ffff:a.b.c.d`）取出 IPv4 再比，别的 IPv6 来源一律不在网段里；检查函数抛错按拒绝处理。
19. 第 13 组：「已经装好」要三个文件（frpc.exe、frps.exe、LICENSE）都在、哈希都对，缺一个就重新下载整个包；判"在"只认普通文件（lstat，不跟链接）。CI 上用不到 frp 的 ui job 也设了 `MOOR_SKIP_FRP=1`，host job 再跑一次不带 `--best-effort` 的下载，失败在那一步报出来。
20. 第 14 组：地址段长度比地址族要的短（IPv4 不到 12 字节、IPv6 不到 36）时按 `bad_family` 拒绝；签名不完整但已有的字节对不上立即拒绝，不等 3 秒；TLV 算进头里一起去掉；`clientAddress` 从服务器端 TLSSocket 找底下的 TCP 连接用的是 Node 内部字段 `_parent`（Node 26.14 实测有），场景测试「proxy 模式下登录审计用头里的地址」守着它，Node 升级后变了会失败；换模式时端口沿用当前实际端口（设置为 0 时），已经连着的使用端连接一起断开。网关里 `auth_failed` 日志的 remote 也改用 `clientAddress`，这一处没有单独的测试。
