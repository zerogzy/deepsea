# p3a-vm-infra 审查记录

## 场景对照表

三份规格的全部场景（57 个：vm-image 18、vm-provisioning 24、vm-network-isolation 15），每个对应的测试文件和测试名。路径相对 `manager/test/`；`S/` 是 `scenarios/`，`U/` 是 `hyperv-unit/`。端到端（`*.e2e.test.ts`）的测试名就是场景名。

**vm-image**

| 需求 / 场景 | 测试 |
|---|---|
| 下载先校验哈希 / 下载的 ISO 哈希不对 | `S/vm-image/build.test.ts`「构建以 ImageInputError 失败，信息里有 ISO 文件名；缓存里没有这个文件；没有启动构建 VM」 |
| 下载先校验哈希 / 缓存里的文件被改过 | 同上文件「缓存里的 Node 包哈希不对：重新下载 Node（不下 ISO），之后构建继续」「重新下载后仍对不上：……」 |
| 下载先校验哈希 / 缓存里的文件正确 | 同上文件「缓存里已有哈希正确的 ISO 和 Node 包：一次下载也不发起」 |
| 按内容哈希命名和缓存 / 输入不变 | 同上文件「同样的输入再构建：返回同一个镜像路径，不启动构建 VM，也不下载」 |
| 按内容哈希命名和缓存 / 中转端代码变了 | 同上文件「只换中转端包的内容：agent 镜像文件名不同；旧的 agent 镜像还在……」 |
| 按内容哈希命名和缓存 / 镜像是只读的 | 同上文件「构建完成后镜像文件带只读属性；清单里有 claude 版本、Node 版本和 Ubuntu ISO 的……」；真实镜像：`S/vm-image/image.e2e.test.ts` |
| 镜像里的软件 / 登录 shell 找得到运行时 | `S/vm-image/image.e2e.test.ts` |
| 镜像里的软件 / Node 版本 | 同上 |
| moor 用户 / 没有对外监听的端口 | 同上 |
| moor 用户 / 没有 sshd | 同上；另 `U/guest-files.test.ts`「不装 openssh-server，……」 |
| moor 用户 / 密码锁定、免密 sudo | 同上；另 `U/guest-files.test.ts`「建 moor、锁密码、免密 sudo（0440），……」 |
| 系统服务 / 起机后自动连回管理端 | `S/vm-image/image.e2e.test.ts` |
| 系统服务 / 以 moor 运行 | 同上 |
| 系统服务 / 中转端进程被杀后自动重启 | 同上 |
| 系统服务 / 停止服务时结束 exec 留下的进程 | 同上 |
| claude 自动更新 / timer 已启用 | 同上 |
| claude 自动更新 / claude update 不用交互 | 同上 |
| claude 自动更新 / 没有关闭自动更新 | 同上；另 `U/guest-files.test.ts`「哪里都没有 DISABLE_AUTOUPDATER」 |

**vm-provisioning**

| 需求 / 场景 | 测试 |
|---|---|
| 参数先校验 / 名字里带 PowerShell 特殊字符 | `S/vm-provisioning/params.test.ts`「名字 x'; Remove-VM -Name * -Force; ' 以参数错误失败，……」 |
| 参数先校验 / VLAN 号越界 | 同上文件「VLAN 号 ${vlan} 以参数错误失败，指出是 VLAN 号」 |
| 参数先校验 / 错误信息不回显 token | 同上文件「含空白的 token 以参数错误失败，错误里没有 token 的任何部分」 |
| 结构化数据传给 PowerShell / 参数里的特殊字符原样到达 | `S/vm-provisioning/powershell.int.test.ts` 同名 describe |
| 结构化数据传给 PowerShell / 脚本侧再校验一次 | 同上文件同名 describe（两条） |
| 结构化数据传给 PowerShell / PowerShell 失败 | 同上文件同名 describe（两条） |
| 凭据不进命令行和日志 / 建 VM 时的命令行 | 同上文件同名 describe |
| 凭据不进命令行和日志 / 失败时的错误和日志 | 同上文件同名 describe |
| VM 的设置 / VM 的设置 | `S/vm-provisioning/provisioning.e2e.test.ts` |
| VM 的设置 / 磁盘扩到要的大小 | 同上 |
| VM 的设置 / 同名的 VM 已存在 | 同上；另 `U/vms.test.ts`「VM 目录已存在时以 exists 失败，……」「runner 回 exists……」 |
| seed 的格式 / 读回文件名和内容 | `S/vm-provisioning/seed-format.test.ts`「卷标是 CIDATA，三个文件名原样读出，内容逐字节相同」 |
| seed 的格式 / 几 MB 的文件 | 同上文件「30 MiB 的文件读出的内容逐字节相同」 |
| seed 的格式 / cloud-init 认得它 | `S/vm-provisioning/provisioning.e2e.test.ts` |
| seed 的内容 / 生成的 seed | `S/vm-provisioning/seed-content.test.ts` 同名 describe（9 条） |
| seed 的内容 / VM 里的文件 | `S/vm-provisioning/provisioning.e2e.test.ts` |
| 弹出 seed / 弹出后文件没了 | 同上；另 `U/vms.test.ts`「ejectSeed：先清空 DVD 再删 seed.iso，……」 |
| 弹出 seed / 弹出后重启照常连回 | 同上 |
| 弹出 seed / 重复弹出 | 同上 |
| 开关机和状态 / 关机再开机 | 同上 |
| 开关机和状态 / 查一台不存在的 VM | 同上；另 `U/vms.test.ts`「getVmState 按 runner 回的状态名归类；null 是 missing」 |
| 删除 VM / 删除后什么都不剩 | 同上；另 `U/vms.test.ts`「正常情况：先调 runner 删 VM，再删整个 VM 目录；黄金镜像不动」 |
| 删除 VM / 删除不存在的 VM | 同上；另 `U/vms.test.ts`「VM 和目录都不存在：照常调 runner，成功」 |
| 删除 VM / 目录不在 VM 根目录下 | `U/vms.test.ts`「目录不在 VM 根目录下：VM 目录是指向别处的目录联接时拒绝，……」「目录不在 VM 根目录下：VM 根目录经 .. 和目录联接解析后，……」 |

**vm-network-isolation**

| 需求 / 场景 | 测试 |
|---|---|
| 网络安装 / 安装后的设置 | `S/vm-network-isolation/isolation.e2e.test.ts`；另 `U/vms.test.ts`「交换机不存在：建交换机，再写 seed、建路由 VM；……」 |
| 网络安装 / 没有权限建交换机 | `S/vm-network-isolation/install-permission.test.ts`「以 permission 错误失败，信息写明 install-network-admin.ps1，……」 |
| 按 VLAN 号分配地址 / 换算 | `S/vm-network-isolation/vlan.test.ts`「VLAN 号 ${c.vlan} → 子网 ……」 |
| 按 VLAN 号分配地址 / 越界 | 同上文件「VLAN 号 ${v} 以错误失败」 |
| 按 VLAN 号分配地址 / VM 拿到的地址 | `S/vm-network-isolation/isolation.e2e.test.ts` |
| 中转端口 / 中转端连回 | 同上 |
| 中转端口 / 上行网关变化 | `S/vm-network-isolation/gateway-track.linux.test.ts` 同名 describe（12 条） |
| 外网和 DNS / 访问外网 | `S/vm-network-isolation/isolation.e2e.test.ts` |
| 外网和 DNS / 查 DNS | 同上 |
| 内网和宿主机 / 连宿主机上的其他端口 | 同上；规则另有 `U/router-config.test.ts`「forward 的私有地址集合包含五个网段，……」 |
| 内网和宿主机 / 连私有地址段 | 同上 |
| VM 之间不通 / 连另一台 VM | 同上 |
| VM 之间不通 / 连另一台 VM 的网关 | 同上；规则另有 `U/router-config.test.ts`「input 默认丢弃，只放行本 VLAN 网关地址的 53 端口」 |
| 不能伪造源地址 / 冒用另一台 VM 的地址 | 同上；规则另有 `U/router-config.test.ts`「防伪造源地址：……」 |
| 路由 VM 不开管理入口 / 连路由 VM 的其他端口 | 同上 |

没有缺测试的场景。端到端的场景在 10.4 实跑之前只验证到能收集。

## 实施中自定的事项

按 design 和规则自己定的，收尾报告里列出。

1. **token 不交给 PowerShell**（第 2 组）。design 决策 2 写"token 只经 stdin 进入 runner"，但同一条又写 runner 不写 seed、只负责挂载。runner 用不到 token，所以 `createVm` 交给 runner 的参数里根本没有 token、CA 和 managerUrl，只有 seed ISO 的路径。token 只出现在 TS 进程的内存和 seed ISO 文件里，比 design 写的范围更小，规格「凭据不进命令行和日志」照样满足。
2. **内存要是偶数 MiB**（第 2 组）。规格写"1024 以上的整数"。Hyper-V 要求内存是 2 MiB 的整数倍，奇数在 `Set-VMMemory` 时才报错，所以在校验里提前拒绝，错误指出 `memoryMiB`。记入报告。
3. **黄金镜像的虚拟大小在 TS 里读 VHDX 头**（第 2 组，`manager/src/hyperv/vhdx.ts`）。规格要求"在调用任何 Hyper-V 命令之前校验"，磁盘不小于镜像的虚拟大小要先知道镜像多大，不能调 `Get-VHD`。按 MS-VHDX 读区域表和元数据表里的 Virtual Disk Size；对开发 VM 的 40 GiB 盘手工核对过。
4. **路径规则**（第 2 组）。规格写"已存在的绝对路径"。另外拒绝 `[`、`]`、`*`、`?`、反引号（`New-VM -Path` 这类参数会当通配符解释）和 `.`、`..` 段；TS 先 `path.win32.resolve` 再校验，runner 侧要求已规范化。
5. **校验顺序**（第 2 组）。按 `CreateVmParams` 的字段顺序查，遇到第一个不合格的就报；`diskGiB` 先查是不是合法整数，等 `baseImage` 查过存在后再和镜像大小比较。
6. **整串匹配**（第 2 组）。.NET 正则的 `$` 在末尾换行前也算匹配，PowerShell 的 `-match` 不分大小写。TS 和 runner 都按"匹配从 0 开始、长度等于整个字符串"判定，runner 用 `[regex]::Match`（区分大小写），不用 `-match`。
7. **新增的操作和参数**（第 2 组，`validate.ts` 的 `OPS`）。design 决策 1 只列了对外 API；runner 的操作另外有 `inspectVm`（读回设置，端到端和 P3b 用）、`listVms`/`listSwitches`（残留清理用，按前缀）、`getSwitch`/`createSwitch`/`removeSwitch`（网络安装拆成先确认交换机再建路由 VM，交换机已存在且是 Private 时直接用，这样用户建的 `moor-test-shared-sw` 也能用）、`createRouterVm`、`createBuildVm`、`typeText`、`convertVhd`、`getVhd`（镜像构建用）。上行交换机名用单独的规则 `switchRef`（允许 `Default Switch` 里的空格和大写）。
8. **createVm 的流程提前到第 5 组实现**（第 5 组）。任务 5.2 的"失败时的错误和日志""建 VM 时的命令行"要跑真的 createVm，所以 createVm（校验 → 建目录 → 写 seed → runner → 失败时删目录）在第 5 组写完，并补了 `manager/test/hyperv-unit/vms.test.ts`；其余 API 仍在第 8 组。
9. **runOp 结束进程只结束 powershell.exe 本身**（第 5 组）。design 决策 2 写"到期按 PID 结束进程树"。runner.ps1 和模块里只调 cmdlet、不启动子进程，结束 powershell.exe 就是整棵树；不用 `taskkill /T`（test-kit 的注释写了它会按父 PID 误杀不相干的进程）。
10. **5.4 的第二个变异改成"token 进 runner 参数"**（第 5 组）。按第 1 条，token 根本不在交给 runner 的参数里，只把参数挪到命令行，token 也不会出现在命令行上，"建 VM 时的命令行"不会失败。所以做的变异是在 createVm 交给 runner 的参数里加上 token：测试因为 stdin 里出现 token 而失败（`expected '{"op":"createVm",…' not to contain 'TOKEN-MARKER'`），恢复后通过。"不用 -Command 拼接"另由同一个测试断言命令行里有 runner 路径、没有 `-Command`、`-EncodedCommand` 守着。第一个变异（runner.ps1 去掉二次校验）让"脚本侧再校验一次"失败，恢复后通过。
11. **DNAT 目标放在单独的链 relay_target 里**（第 6 组）。design 决策 8 写"DNAT 到 `@host_target`"，nft 不能把集合当 DNAT 目标。改成：relay_dnat 链匹配后 jump 到普通链 relay_target，那里只有一条 `meta l4proto tcp dnat ip to <宿主机>:<端口>`；host_target 集合仍只放一个元素，给 forward 的放行和丢弃用。网关跟踪脚本一个 `nft -f -` 事务里同时换这条规则和集合元素。`meta l4proto tcp` 是实测要的：nftables 1.0.9 拒绝没有传输层匹配的带端口 dnat。约定的第二行因此改过，已发回写测试的子代理由它改测试。
12. **路由镜像自带"全部丢弃"的初始规则集**（第 6、7 组）。Ubuntu 的 nftables.service 在网络起来之前就加载 /etc/nftables.conf，比 cloud-init 写 seed 的文件早。所以镜像里的 /etc/nftables.conf 是只放行回环的全部丢弃规则集，seed 里的规则集由 moor-router.service 在 cloud-init 之后加载；dnsmasq 的配置也烤进镜像，免得第一次开机时 dnsmasq 先按默认配置监听上行网卡。
13. **规则在网络命名空间里预先验证过**（第 6 组，不进测试套件）。2026-12-24 在开发 VM 上把 nftables 1.0.9 的 deb 解到 /tmp（不安装），用四个网络命名空间（VLAN 100、101 的两台 VM、路由、宿主机）加载生成的规则集和 4093 个子接口，跑网关跟踪脚本，从 VM 一侧探测 14 个目标：中转端口连得上、宿主机收到的源地址是路由 VM 的上行地址；宿主机其他端口和其他地址、169.254.169.254、路由 VM 的 22 和其他端口、另一 VLAN 的 VM 和网关、冒用另一台 VM 的地址都连不上。命名空间跑完删掉。真正的验收仍是第 10 组的端到端测试。
14. **网关跟踪脚本的边界情况**（第 6 组）。写测试的子代理问到的几种情况按这样定，并补进了 router-config.ts 头注释的约定：地址某段带前导零算不合法；多条默认路由只看第一行；`nft -f` 失败时非 0 退出；relay.env 缺失或 RELAY_PORT 不合法时不调用 ip 和 nft、非 0 退出。另对地址校验做了变异（`valid_ipv4` 恒为真），7 个不合法地址的用例全部失败，恢复后通过。
15. **镜像构建接口里几处没写死的约定**（第 7 组，写场景测试的子代理问到的）：`StageSpec.doneMarker` 是带 `MOOR-BUILD ` 前缀的完整串口行，`StageResult.markers` 是去掉前缀的行；清单文件名是 `<kind>-<哈希>.manifest.json`；base 产物也设只读；换了中转端包后 router 命中缓存（它的输入不含中转端包），场景测试没断言这一点。
16. **缓存目录的布局**（第 7 组）。design 只写了 `downloads/` 和产物。另加 `logs/<产物>.serial.log`（串口日志，失败时保留，路径写进错误信息）和 `work/<产物>/`（阶段的工作目录：seed、构建 VM 的配置和工作盘、导出的盘，阶段结束不论成败都删）。导出的盘先在 work 里，做完改名到缓存目录，再写清单（也先写 `.tmp` 再改名）；两个都在、清单里的哈希和文件名对得上才算命中。
17. **输入哈希的项**（第 7 组）。项名是 `iso:<名字>`、`node:<名字>`（取写死的 SHA-256，命中缓存时不用读文件）、`file:<子目录>/<相对路径>`、`agent-package`（中转端包 tar 的 SHA-256）、`generated:build.env`（Node 包名、Node 和 pnpm 的版本）、`generated:dnsmasq.conf`（router-config.ts 生成的 dnsmasq 配置，烤进路由镜像）。agent、router 的输入包含 base 的全部输入。guest 文件打进 `guest.tar` 时，以 `#!` 开头的给 0755，其余 0644。
18. **构建 VM 的细节**（第 7 组，`image/hyperv-stage.ts`）。2 个 CPU、4096 MiB、16 GiB 动态盘；回答 autoinstall 输入的是 `yes\r`；第一阶段 40 分钟内没看到 `stage1-late` 以 timeout 失败（tasks 里会停下来的情况），整个第一阶段期限 70 分钟，第二阶段 45 分钟。管道断开（VM 重启）时重连。`getVmState` 操作的结果约定为 `{ state: <Hyper-V 状态名> | null }`，第 8 组的模块按这个实现。删构建 VM 时 not_found 不算错，其他删除失败只记日志，docs/hyperv.md 写了手动清理。
19. **moor-agent.service 挂在 cloud-init.target 下**（第 7 组）。design 决策 9 写 `After=cloud-final.service`。开发 VM（Ubuntu 24.04.5）上 cloud-final.service 有 `After=multi-user.target`，服务若 `WantedBy=multi-user.target`，target 会自动排在它之后，形成环。改成 `WantedBy=cloud-init.target`，cloud-init.target 本身排在 multi-user.target 之后，不成环。端到端测试"起机后自动连回管理端"验证它确实会启动。
20. **sudoers 和 moor 用户在第一阶段做**（第 7 组）。tasks 7.4 把 sudoers 列在 guest 文件里。两个镜像都要 moor（路由镜像也不留可登录的用户），所以放在 autoinstall 的 late-commands 里，base 就有。
21. **autoinstall 的 YAML 写错过一次**（第 7 组）。late-commands 里写 99-moor.cfg 的那条含 `: `，被 YAML 当成映射，在开发 VM 上用 `cloud-init schema` 查出来；改成整行双引号，并加了 Linux 层测试：用 PyYAML 解析三份 cloud-config，把那条命令交给 bash 跑一遍核对写出的内容。
22. **路由镜像装 dnsmasq 时不让它启动**（第 7 组）。默认配置监听所有网卡的 53 端口，会和 systemd-resolved 冲突，装包时服务起不来，dpkg 可能报错。所以先放好只在 vl* 上服务的配置，装包期间放一个返回 101 的 policy-rc.d，装完删掉。
23. **待端到端确认：trunk0 没有地址，systemd-networkd-wait-online 可能等满超时**（第 7 组）。路由 VM 的 cloud-init.service 排在 wait-online 之后。如果 trunk0 让 wait-online 等满 2 分钟，开机会慢，按 design 风险一节"开机到可用超过 3 分钟就记进审查记录"处理，办法是在 router-config.ts 的 network-config 里给 trunk0 加 `optional: true`。
24. **docs/hyperv.md 写的是 `cli.ts build-images`**（第 7 组）。命令行入口是任务 8.4，文档先按那个形式写，第 8 组实现时核对并去掉"在第 8 组补齐"那句。
25. **第 7 组的变异检查**。去掉 hyperv-stage 收尾的 removeVm：5 个用例失败（"最后删 VM""开机失败：删掉构建 VM"等）；把导出盘直接写到缓存目录的最终文件名：9 个用例失败（包括"阶段跑的时候产物和清单都还不在缓存目录里"和场景测试里的缓存命中）。都已恢复，恢复后通过。
26. **网络安装的细节**（第 8 组）。`getSwitch` 的结果约定为 `null` 或 `{ name, switchType }`；同名交换机存在但不是 Private 时以 `exists` 失败，不去改它。建路由 VM 失败时删掉路由 VM 目录；如果交换机是这次新建的，也删掉（尽力而为），已有的交换机不动。权限错误换成新的 `HyperVOpError('createSwitch', 'permission', …)`，信息里写脚本路径和 `-SwitchName`。
27. **removeVm 的目录检查多一条**（第 8 组）。design 写的是 realpath 后比较父目录和最后一段。另外 `<vmRoot>\<name>` 本身是符号链接或目录联接时直接拒绝（`lstat`），比较时不分大小写（NTFS 不分）。VM 根目录本身经过联接、VM 目录确实在它下面的，照常删除。ejectSeed 删 seed.iso 前做同样的检查。
28. **PowerShell 模块的写法**（第 8 组）。按名字找 VM 和交换机一律 `Get-VM | Where-Object { $_.Name -ceq $Name }`，不把值交给 `-Name`（`-Name` 支持通配符）。cmdlet 都带模块限定（`Hyper-V\Get-VM`），避免和别的模块的同名命令冲突。路由 VM 删掉 New-VM 自带的网卡，加两张命名为 trunk、uplink 的网卡；构建 VM 的自动启动动作是 Nothing。关机用 `Stop-VM -AsJob` 再按 graceSec 轮询，到期 `-TurnOff`。虚拟键盘：回车（CR、LF）用 `TypeKey 13` 发，其余字符用 `TypeText`。
29. **PowerShell 文件的静态检查用语言解析器做**（第 8 组，`powershell-files.int.test.ts`）。除了 tasks 要的解析无错误、没有 `Invoke-Expression`，还查：没有 `[scriptblock]::Create` 一类方法、`&`/`.` 调用的只有 `Invoke-MoorBuild` 里的 `$Body`（三个调用方都传脚本块字面量）、文件只含 ASCII。用一个故意写坏的样本（fixtures/bad-eval.ps1）确认检查能查出来。
30. **命令行入口多一个 remove-network**（第 8 组）。tasks 列了五个命令，清理网络要用 removeNetwork，所以加上。写测试时发现 `node:util` parseArgs 的错误信息会原样带出多余的位置参数（可能就是 token），改成只按错误码给固定说明，测试"多余的位置参数被拒绝，不回显"守着。`--token`、`--token=…`、`-token`、大小写变体都在解析前拒绝。
31. **8.5 冒烟结果**。2026-12-24 在宿主机上跑 `node manager/src/hyperv/cli.ts state --name moor-test-1798045788-none`，输出 `missing`，退出码 0：真实的 powershell.exe、runner.ps1、rules.json、MoorHyperV.psm1 走通了一遍。另外只读地调了 `listSwitches`、`listVms`（前缀 moor-test-）和 `getSwitch`，返回空数组和 null，没有残留。
32. **第 8 组的变异检查**。把 removeVm 的 `resolveVmDir` 换成直接拼路径：三个用例失败（目录联接、经 `..` 和联接、根目录不存在），恢复后通过。
33. **测试网关读宿主机地址用固定字符串的 `-Command`**（第 9 组，`vm-gateway.ts` 的 `defaultSwitchHostAddress`）。design 决策 2 不让 TS 拼 `-Command`，那条针对的是带参数的 Hyper-V 操作。这里的命令是写死的常量，不带任何外部输入，只读，而且只在测试里用，所以没走 runner.ps1。输出只取合法的点分十进制行。
34. **测试网关的写法**（第 9 组）。用 `parseConfig` 走 main 上网关的配置文件模式，TLS 文件写在 `makeTempDir('vmgw')` 里；每台 VM 一个 `moor_at_` 加 `generateToken()` 的假 token 和一个绑定它的使用端 `client-<vm>`。上线、下线从网关的结构化日志里的 `agent_online`、`agent_offline`、`agent_replaced` 事件读；`waitOnline` 和 `waitOffline` 可以传 `since`，只认这个时间之后的事件，重启 VM 的用例要用到。单元测试用真的 startAgent 连它，断言日志里没有 token。
35. **残留清理的两处细节**（第 9 组，`resources.ts`）。`moor-test-shared-sw` 按运行编号的规则会解析出编号 `shared`，所以 selectStale 和 selectOwn 都按名字单独排除它，不靠"解析不出编号"。删除时 VM 排在交换机前面：交换机上还连着网卡时删不掉。
36. **防火墙检查按 node.exe 的真实路径匹配**（第 9 组，`preflight.ts`）。design 写"允许 `process.execPath` 入站"。第一次在本机跑 preflight 时判为不通过：`process.execPath` 是 nvm 的目录联接 `C:\nvm4w\nodejs\node.exe`，防火墙规则写的是联接指向的 `...\nvm\v26.14.0\node.exe`（只读核对过：启用、入站、允许、Public）。Windows 防火墙按进程映像的真实路径匹配，所以改成先 `realpathSync.native` 再交给 preflight.ps1，补了目录联接的单元测试，docs/hyperv.md 写明换 Node 版本要给新的 `node.exe` 加规则。Default Switch 网卡读不到网络类型时（本机 `Get-NetConnectionProfile` 不列它），只认覆盖 Public 的规则。
37. **9.3 的 preflight 结果**。2026-12-24 在本机跑 `node manager/test/hyperv/preflight.ts`：在 Hyper-V Administrators 组里（未提权），Default Switch 存在，宿主机地址 192.168.192.1，有两条启用的入站允许规则（Public），输出 `preflight ok`。
38. **三个端到端文件共用 `manager/test/scenarios/hyperv-e2e.ts`**（10.1，写测试的子代理加的）。准备（前提检查 → 锁 → 残留清理 → 构建镜像 → 网关 → 网络安装）和收尾（关网关 → teardownRun → removeNetwork → 释放锁，每步都尝试，错误最后一起抛）三个文件一样，放一处。还没拿到锁时收尾不碰 Hyper-V。beforeAll 的期限是等锁 30 分钟加首次构建 60 分钟加网络安装 8 分钟，再加每台 VM 15 分钟和 10 分钟余量。
39. **端到端测试里按 10.1 自定的几处**：
    - "连不上"除了断言退出码不为 0，还断言是 124（超时）：规格的要求写了路由 VM 不回应、连接以超时失败；
    - `moor-test-shared-sw` 存在且是 Private 时用它，收尾留下（tasks「会停下来找用户的情况」第 1 条用户建它之后测试改用它）；
    - 杀中转端进程、重启服务经 `setsid -f bash -c 'sleep 1; …'` 脱离 exec 执行：exec 本身在中转端的控制组里，会被一起结束；
    - "冒用另一台 VM 的地址"的判据：网关看不到原始源地址（路由 VM 做了地址转换），也不记 TLS 层的失败，所以用"`auth_failed` 的条数不增加"，以不冒用地址的同样请求（得到 401，`auth_failed` 加一）作对照；
    - 测试文件里另有两处固定字符串的 `powershell -Command`（`Get-NetIPAddress`、`Get-VMNetworkAdapter -ManagementOS`），只读、不带外部输入，和第 33 条一样。
40. **"路由 VM 从开机到中转端口可用"只记上限**（10.1）。路由 VM 没有 exec 入口，记的是 installNetwork 返回到第一台中转端上线的时间，含测试 VM 自己的开机时间。上限不超过 3 分钟就满足 design 风险一节的要求；超过时再单独量。**记入报告。**
41. **待端到端确认：宿主机有公网 IPv4 地址时的隔离**（10.1 写测试时发现）。路由 VM 的 forward 只丢弃私有地址段和 host_target。如果宿主机在某张网卡上有公网地址，VM 连这个地址会被放行出 Default Switch，可能到达宿主机的其他端口。"连宿主机上的其他端口"会探测宿主机的全部非回环 IPv4 地址，本机目前没有公网地址，测不出这种情况。**记入报告，待用户决定是否要补规则。**
42. **虚拟键盘改成逐键输入**（实测，2026-12-24 首次构建）。`Msvm_Keyboard.TypeText("yes")` 返回 0，但 Ubuntu 24.04.5 安装器的 tty1 上什么也没收到，只有 `TypeKey 13` 的回车到了，安装器每 15 秒重问一次 `Continue with autoinstall?`。用 WMI 取屏幕缩略图看到的；同一台构建 VM 上逐个 `TypeKey`（虚拟键码 Y、E、S）能回显 `yes`，下一次回车后安装继续。改法和各种情况：
    - 字符：rules.json 的 keyboardText 只允许 `a`–`z`、CR、LF（1–16 个），TS 和 runner 都先校验，其他字符到不了模块；
    - `a`–`z` 发 `TypeKey`，键码是对应大写字母的 ASCII（Windows 虚拟键码，不带 Shift 就是小写）；CR、LF 发 `TypeKey 13`；
    - 每次 `TypeKey` 的返回值不为 0 时以 `hyperv` 错误失败，不再静默丢掉（原来连 TypeText 的返回值都没看）；第一阶段的回答循环遇到这个错误整个阶段失败，删构建 VM，保留串口日志；
    - VM 不存在、找不到键盘：和原来一样以 `not_found` 失败。
    design 决策 7 写的"经虚拟键盘输入 yes"不变，只换调用的方法。**记入报告（实测中改动过的做法）。**
43. **首次构建的结果**（2026-12-24，本机）。总共 21.3 分钟：下载约 9.5 分钟（ISO 在 2.2 GB 处网络中断过一次，"terminated"，重跑成功；下载没有自动重试，只在 B5 加了空闲超时），base 第一阶段约 10.2 分钟（含自动回答 autoinstall），agent 第二阶段 0.9 分钟，router 0.7 分钟。claude 2.1.357，Node v24.24.0。产物 base 4.97 GB、agent 6.1 GB、router 5.0 GB（都是动态盘的文件大小），work 目录清空，构建 VM 已删。测试 VM 从开机到中转端上线 10–23 秒；路由 VM 从开机到中转端口可用的上限 18–31 秒（第 40 条的算法）。**记入报告。**
44. **弹出 seed 后重启连不回来**（2026-12-24 vm-provisioning 端到端，运行编号 my0flygr5bd36fff）。"弹出后重启照常连回""关机再开机"两条失败（10 过 2 败）：VM 到了登录提示，但中转端 10 分钟没上线。读开发 VM 上 cloud-init 26.2 的源码确认原因（design.md 决策 5「弹出 seed 之后的开机」）：`datasource_list: [ NoCloud, None ]` 让 ds-identify 不检查就启用；NoCloud 判断缓存实例是否有效只读 `/var/lib/cloud/seed/nocloud{,-net}/meta-data`，不读光驱；读不到就落到 None，当成新实例，按回退配置把 eth0 改成 DHCP。改法：seed 的 write_files 把同一份 meta-data（不含 token）写到 `/var/lib/cloud/seed/nocloud/meta-data`。修复后重跑 12 条全过（209 秒）。**记入报告（端到端发现的问题）。**
45. **A9 的实测**。vm-image 端到端用 `diskGiB` 16，正好等于镜像大小，`Resize-VHD` 没有报错，VM 正常建出、开机、上线。所以 A9 不改代码（审查表里改成"实测不需要改"）。
46. **Get-VM 读回的 VM 路径**（A6 要用）。vm-provisioning 端到端"VM 的设置"断言 inspectVm 的 `path` 和 `<vmRoot>\<name>` 不分大小写相等，通过：New-VM `-Path <vmRoot>` 建的 VM，Path 就是 `<vmRoot>\<name>`，和传入的 vmRoot 写法一致。A6 的核对按不分大小写、忽略结尾反斜杠比较，另外也认 realpath 后的写法。
47. **6.4 的变异检查**（补记，审查 C1-15）。第 6 组提交（0811226）时做过：去掉防伪造源地址的规则，router-config 的单元测试失败；把网关跟踪脚本的地址校验 `valid_ipv4` 改成恒为真，7 条 Linux 用例失败（第 14 条）；恢复后都通过。
48. **第 1 轮返工时写测试的子代理提出、按这样定的几处**：
    - "没有 sshd"里 `test ! -e /usr/sbin/sshd` 断言退出码 0（文件不在）；
    - 重启服务的用例仍用 `setsid -f` 脱离 exec 执行 `sudo systemctl restart`，端到端跑出问题再换 `--no-block`；
    - UDP 判据要求路由 VM 的 `rp_filter` 不是严格模式（1）：严格模式下内核在 nft 之前就丢掉伪造的包，去掉防伪造规则的变异检查就看不出差别。10.4 做变异检查时查一次；
    - 镜像构建和等锁中途打断不了：收尾开始后 5 分钟（`SETUP_DRAIN_MS`）准备还没停下，就照常删资源、放锁，记一条错误；之后准备才建出的资源留给下一次的残留清理；
    - `cloud-init status --long` 的退出码 2（只有可恢复的警告）算通过，只要 `errors` 为空。**记入报告。**
49. **串口丢字节**（2026-12-24 第 2 轮返工后重建镜像，vm-image 端到端）。agent 第二阶段两次失败：第一次 manifest 行中间丢了 `de)","no` 和行尾的 `\n`，`MOOR-BUILD done` 并进了 manifest 那一行，没认出来，VM 关机后按 R2-I-1 立即失败；第二次丢了 `,"no`，manifest 不是合法 JSON。前面约 30 字节的短行都完整，首次构建（第 43 条）同样的行也完整：丢不丢跟时机有关，一次写得越长越容易丢。原因判断是 Hyper-V 的串口转命名管道在客户机连续写时丢数据（宿主机这边一直在读，没有重连）。改法见 design 决策 7「串口」：客户机每次写 8 字节、`tcdrain` 后再写；宿主机把单独的 `\r` 也当行尾。第一版直接执行 `/run/moor-build-serial`，重建时 manifest 完整了，却没收到 done：/run 挂载带 noexec，小脚本根本没跑；provision.sh 里的行靠 echo 退路照样送到，掩盖了这一点，收尾单元没有退路，done 就没了。改成 `python3 /run/moor-build-serial`，收尾单元也加退路。改完重建两次确认。**记入报告（端到端发现的问题）。**
50. **vm-image 端到端里两条写错的断言**（2026-12-24，镜像重建成功后，13 条里 2 条失败；第 1 轮返工时 69d07c9 加的，第一次对真镜像跑）。镜像符合规格，断言改了（8be1fc2，子代理改）：
    - "没有 sshd"：`dpkg-query -W openssh-server` 对 dpkg 知道、但没装的包也退出 0（输出 `openssh-server\t`，版本为空），不能证明没装。改为看 `${db:Status-Status}`，只接受 `not-installed`、`config-files`，或包完全未知（退出 1、无输出）。
    - "没有关闭自动更新"（C2-T12 加的 `~/.claude.json` 检查）：开发 VM 上用临时 HOME 跑官方安装脚本（claude 2.1.357）实测，原生安装自己就写 `installMethod: native`、`autoUpdates: false`、`autoUpdatesProtectedForNative: true`；去掉 `DISABLE_AUTOUPDATER` 环境变量后 `claude doctor` 报 `Auto-updates: enabled`。所以这组值是原生安装开着自动更新的状态。断言改为：autoUpdates 不是 false，或者是原生安装且 autoUpdatesProtectedForNative 为 true。规格要求的 settings.json 检查不变。另外发现开发 VM 的环境里设了 `DISABLE_AUTOUPDATER`，在开发 VM 上看 claude 的更新行为时要先去掉它。
51. **VM 里的 DNS 时好时坏**（2026-12-24，第 2 轮返工后的三文件端到端）。隔离端到端 4 条失败（外网 curl 退出 6、getent 超时、连 api.anthropic.com、起 http.server），vm-image 的 claude update 报 `EAI_AGAIN`；前几次同样的镜像都通过。用临时诊断用例（两台 VM，VLAN 100 和 4094，不提交）查到：
    - 从 VM 直接向网关发 UDP 查询（含 EDNS0、DO 位）一直正常，0.05–0.3 秒回来；向本机 127.0.0.53 查询超时；
    - 失败那台的 resolved 日志：开机第 10 秒 `Using degraded feature set UDP instead of UDP+EDNS0`，5 秒后 `Using degraded feature set TCP instead of UDP`；`resolvectl show-server-state` 显示 feature level 为 TCP、TCP 失败 2 次。另一台只降到 UDP，正常；
    - VLAN 一侧 TCP 53 能连上，但发查询后 4 秒没有回答：dnsmasq 把 TCP 查询照样用 TCP 转给上游，宿主机 ICS（192.168.192.1）只听 UDP 53（`Get-NetTCPConnection` 查不到 53 的监听，`Resolve-DnsName -TcpOnly` 失败）；宿主机自己用 UDP 问 ICS 也有一次用了 8.8 秒；
    - 在卡住的那台上用 sudo 把 `/etc/resolv.conf` 指到 `/run/systemd/resolve/resolv.conf`（glibc 直接问网关），getent 和 curl 立即成功。
    所以原因是：开机时上游慢，几次 UDP 超时让 resolved 把网关降级成 TCP，而 TCP 查询不通，之后这台 VM 一直解析不了。生产环境的上行同样是 Default Switch，不只是测试的问题。改法见 design 决策 7「agent 镜像的 provisioning」：agent 镜像关掉 stub，`/etc/resolv.conf` 指向 resolved 写出的上游文件，由 glibc 直接问网关。路由一侧 TCP 查询拿不到回答的限制写进决策 8「DNS」，规格只要求 TCP 53 可达，不改。**记入报告（端到端发现的问题；路由一侧 TCP 查询的限制待用户知悉）。**修复后重建 agent 镜像，三个端到端文件 37 条全过（含重建 25 分钟）。
52. **Hyper-V 按名字解析交换机不分大小写**（2026-12-24 实测，R3-H-1、R3-S-1）。宿主机上建 Private 交换机 `MOOR-TEST-CASECHK-SW`，`New-VM -SwitchName 'moor-test-casechk-sw'` 成功，网卡接到了大写的那台；`Get-VMSwitch -Name` 用小写名也找到它。再建小写的同名交换机后，`New-VM -SwitchName`、`Add-VMNetworkAdapter -SwitchName` 都报 "Sequence contains more than one element"。所以第 2 轮的 `-ceq` 检查有洞：只有大小写不同的另一台（比如管理员建的 External 交换机）时，检查找不到、放行，New-VM 把中转端 VM 接到那台上，绕开路由 VM。改法见第 3 轮"交换机名的各种情况"。测试资源都是 `moor-test-` 前缀，测完已删。**记入报告（审查发现、实测确认的隔离漏洞）。**
53. **第 48 条要的防伪造变异检查**（2026-12-24，10.4）。去掉 router-config.ts 里 `iifname "vl*" iifname . ip saddr != @vm_addr drop` 这一行，只跑隔离端到端：11 条里只有"冒用另一台 VM 的地址"失败（`vm A should not get the answer to the spoofed query: expected 'received 422 from 10.64.63.249' to be 'nothing'`），其余 10 条通过。说明路由 VM 的 rp_filter 不是严格模式，挡住伪造源地址的是这条 nft 规则，UDP 判据有效。恢复后宿主机上没有残留。

## 审查记录

### 第 1 轮（2026-12-24，范围 0c56dc9..cd718d3，4 个审查子代理按模块分）

A：`manager/src/hyperv/`（不含 image）和 runner、模块、rules.json、install-network-admin.ps1。B：`image/`、autoinstall、provision、guest、router-config。C1：单元、集成、Linux 层测试。C2：端到端测试和 `manager/test/hyperv/`。

送审之后、处理意见之前另有三个实测修复：8254dd0（虚拟键盘逐键输入，第 42 条）、1bf0dd0（buildImages 的日志交给阶段执行器），以及首次构建的结果（第 43 条）。它们进第 2 轮的审查范围。

| 编号 | 意见 | 处理 |
|---|---|---|
| A1 | createVm、installNetwork 在 runner 超时等失败后只删目录，不删可能已建出的 VM；rmSync 抛错盖掉原错误 | 采纳。见下面"A1 的各种情况" |
| A2 | 模块里 `Set-VMNetworkAdapterVlan -VMName` 等按名字定位，可能匹配到只差大小写的别的 VM；Assert 区分大小写 | 采纳：建 VM 时一律用 New-VM 返回的对象（`-VM $vm`），同名检查不分大小写，静态检查加"模块里没有 `-VMName`" |
| A3 | `validateCaPem` 收下"证书 + 私钥 + 证书"，私钥会进 seed | 采纳：只收恰好一个 CERTIFICATE 块，前后只允许空白；补反例测试，错误不回显内容 |
| A4 | getVmState 把畸形结果当 missing | 采纳：结果必须是带 state 字段的对象、state 是字符串或 null，否则 `hyperv` 错误 |
| A5 | removeVm、ejectSeed 在 runner 之后用早先算好的路径删除 | 采纳：rmSync 前再 resolveVmDir 一次，两次一致才删 |
| A6 | 模块的 removeVm 按名字删第一台，不核对路径；Hyper-V 允许重名 | 采纳：TS 的 removeVm、ejectSeed 先 inspectVm，VM 的路径不在 `<vmRoot>\<name>` 下就以 `exists` 失败，什么都不删；模块按名字找到不止一台时以 `exists` 失败。路径的实际形式等端到端实测（第 43 条后补） |
| A7 | removeNetwork 用 `Remove-VMSwitch -Force`，会把还接着的中转端 VM 断网 | 采纳：模块的 removeSwitch 先查有没有网卡接在这个交换机上，有就以 `exists` 失败；docs/hyperv.md 写明先删 VM |
| A8 | createVm 时不检查 vmRoot 经不经过联接 | 不采纳：删除时 resolveVmDir 已拒绝越界；createVm 只在调用方给的、已校验存在的目录下新建子目录，不删别处的东西。subst 盘的情形记入报告给 P3b |
| A9 | diskGiB 等于镜像大小时 Resize-VHD 可能报错 | 原定采纳（先 Get-VHD，比要的小才 Resize）；实测不报错（第 45 条），不需要改 |
| A10 | Invoke-MoorBuild 失败后按名字重找再删 | 采纳：删 New-VM 返回的那个对象 |
| A11 | spawn('powershell.exe') 会先找当前目录 | 采纳：默认用 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` |
| A12 | New-VMSwitch 没权限时的异常类别没实测 | 不采纳：本机用户在组里，复现不了；tasks 已规定遇到就停下找用户。记入报告 |
| A13 | install-network-admin.ps1 的 `Write-Error` 在 Stop 下直接终止，退出码一律 1 | 采纳 |
| A14 | token 只禁空白，U+0085 等经 YAML 会变 | 不采纳：比规格"不含空白"更严，要用户定；P2 生成的 token 是 base64url，碰不到。**待用户决定** |
| A15 | runner 查 op 名和参数名不分大小写 | 不采纳：审查者也确认没有能绕过的地方，模块 `switch -CaseSensitive` 兜底 |
| B1 | provision.sh 在 cloud-init 的 runcmd 里跑 `cloud-init clean`，之后 cloud-final 还会写状态，可能把 `/var/lib/cloud/instance` 建成真目录，正式 VM 起不来 | 采纳：脚本写完 done 后用 `systemd-run --no-block` 起一个排在 cloud-final.service 之后的单元，在里面 clean 和关机；端到端里再查一次 `/var/lib/cloud/instance` 是链接 |
| B2 | 路由 VM 关机时 nftables.service 先清空规则集，转发还开着，VLAN 之间互通几秒 | 采纳：nftables.service 的 drop-in 清掉 ExecStop、ExecReload；sysctl.d 里转发默认关，moor-router-up 在 `nft -f` 成功后才开；moor-router.service 的 ExecStop 关转发 |
| B3 | dnsmasq 约 8000 个监听可能超过 fd 软上限 1024 | 采纳：drop-in 加 `LimitNOFILE=16384`；隔离测试的第二台 VM 改用 VLAN 4094，查 DNS 也在它上面查 |
| B4 | 构建 VM 关机了却没写标记时，要等满阶段期限 | 采纳：管道断开时查一次状态，已是 Off 且没有做完标记就立即失败 |
| B5 | 下载没有空闲超时 | 采纳：60 秒没收到数据就中止，按现有逻辑删 `.part` |
| B6 | 盘大小、打包规则不在输入哈希里 | 采纳：加 `generated:build-params`（盘大小和构建器版本号常量） |
| B7 | forward 只丢五个私有网段，198.18.0.0/15、0.0.0.0/8、组播等没丢 | 不采纳：改隔离规则要用户定。和第 41 条一起**待用户决定** |
| B8 | pnpm 只固定版本，没有完整性哈希 | 不采纳：符合 design（npm 依赖按 lockfile、claude 不固定哈希）；记入报告 |
| B9 | 弹出 seed 后 cloud-init 可能退到 DataSourceNone、改写网络配置 | 端到端确认有这个问题（第 44 条），已修。没用 `manual_cache_clean: true`，改为 seed 里把 meta-data 写到 `/var/lib/cloud/seed/nocloud/`：效果一样（之后开机沿用缓存的实例），但只改每台 VM 的 seed，镜像不用为它重建，构建 VM 的两个阶段也不受影响 |
| B10 | netplan 按 MAC 匹配 trunk0，vl* 子接口继承 MAC 可能被误匹配 | 待端到端确认（路由 VM 能转发就说明没被误管） |
| B11 | 自动升级 nftables 时 postinst 重启服务，会换回全部丢弃的规则集，中转断到下次重启 | 采纳：moor-router.service 加 `PartOf=nftables.service`，nftables 重启时跟着重新加载 |
| B12 | `ip -batch` 中途失败后重跑按 vl2 存在就跳过 | 采纳：改查 vl4094 |
| B13 | 同一缓存目录并发构建；非 git 检出时 `git ls-files` 失败 | 不采纳：P3b 的调用约束，记入报告 |
| B14 | `PRIVATE_RANGES` 的注释说也用于防伪造，实际没有 | 采纳：改注释 |
| C1-1 | "建 VM 时的命令行"只排除 `-Command`，抓不到 `-c`、`-enc` 缩写，也没断言其他参数不在命令行上 | 采纳：命令行逐项和固定列表全等，再断言 name、seedPath 不在上面 |
| C1-2 | 用真 runner 测脚本侧校验只测了 `a;b` | 采纳：补末尾换行、大写、缺参数、多参数、类型不对、奇数内存、未知 op、`..` 路径 |
| C1-3 | 静态检查漏了 powershell、pwsh、cmd、New-Module、ExpandString | 采纳：补进名单，bad-eval.ps1 各放一个反例 |
| C1-4 | gw_addr 只数了条数 | 采纳：逐个 VLAN 核对两个集合的内容 |
| C1-5 | 没有遍历全部 VLAN 验证子网在 /18 里且不重叠 | 采纳 |
| C1-6 | 只测了换中转端包会改名 | 采纳：改 autoinstall 的文件三个产物都改名，改 provision/router 的文件只有 router 改名 |
| C1-7 | cli 的 create-vm 没验证 seed 里的 token 内容 | 采纳 |
| C1-8 | cli 的 token 不合格只查完整串 | 采纳：按片段查 |
| C1-9 | "PowerShell 失败"没传 log，证明不了 stderr 不进日志 | 采纳 |
| C1-10 | powershell.int 超时用例期限 3 秒在 CI 上可能来不及写 pid；sleep-runner 直接写目标文件 | 采纳：期限 10 秒、sleep 60 秒，先写临时文件再改名。这是首次定值，不是为了让失败的测试通过 |
| C1-11 | answerWindowMs 150 毫秒对负载敏感 | 采纳：窗口 500 毫秒 |
| C1-12 | powershell-files.int 用了 `describe.runIf` | 采纳：删掉（集成层只在 Windows 上跑） |
| C1-13 | CI 的 Linux runner 上有没有 PyYAML | 10.3 推送后看 CI |
| C1-14 | 几条单元测试超过 0.1 秒 | 10.3 看最慢 10 个时一起处理 |
| C1-15 | 6.4 的变异检查没记进 review.md | 采纳 |
| C2-T1 | "没有 sshd"：exec 的 PATH 里没有 sbin，装了 sshd 也找不到 | 采纳：保留规格的 `command -v sshd`，加 sbin 进 PATH 的对照（找得到 useradd），再查 `/usr/sbin/sshd` 不存在、openssh-server 没装 |
| C2-T2 | "冒用另一台 VM 的地址"：没有防伪造规则时回包也会回到甲，乙照样超时，测不出 | 采纳：保留规格的步骤，另加有区分力的判据（见下面"C2-T2 的判据"），并在 10.4 做一次去掉防伪造规则的变异检查 |
| C2-T3 | beforeAll 超时后收尾和还在跑的准备并发 | 采纳：记下进行中的准备，收尾先设取消标志、等它结束再删资源放锁 |
| C2-T4 | 两个进程同时打破旧锁；建了锁目录还没写 pid 就崩溃会永远等 | 采纳：打破前先拿 `.break` 次级锁并重读 pid；没有 pid 文件且超过 60 秒的也打破 |
| C2-T5 | preflight 里 Get-VMSwitch 没权限时直接抛错，提示不出要加组 | 采纳 |
| C2-T6 | 防火墙检查不看 Block 规则、端口和远端地址限制 | 采纳 |
| C2-T7 | exec 的最坏耗时超过用例期限 | 采纳：exec 的等连接和调用共用一个截止时刻，总期限等于 timeoutMs |
| C2-T8 | removeAll 遇错即停；名字不合规则时卡住 | 采纳：逐个尝试、最后一起抛错，跳过不合名字规则的 |
| C2-T9 | 对照的证明力有限，没写明 | 采纳：文件头注释写明 |
| C2-T10 | 同一台 VM 上按顺序的用例，前一个失败后后面的结果误导 | 采纳：后面的用例先断言前提 |
| C2-T11 | defaultSwitchHostAddress 没有调用方 | 采纳：隔离测试用它取宿主机在 Default Switch 上的地址 |
| C2-T12 | autoUpdates 也可能在 `~/.claude.json` | 采纳：一起查 |

**A1 的各种情况**（createVm；installNetwork 对路由 VM 同样处理）
- runner 回 `exists`：同名 VM 本来就在，不是这次建的。只删这次建的目录，不调 removeVm。
- runner 回 `bad_param`：脚本侧校验没过，没调 Hyper-V。只删目录。
- runner 回 `timeout`、`hyperv`、`permission` 或进程异常退出：VM 可能已经建出来（超时时 PowerShell 被结束，vmms 可能已做完 New-VM 甚至 Start-VM）。先 inspectVm：
  - 读回 not_found（模块找不到 VM 时抛它，不回 null）：没有这台 VM，只删目录；读回的形状不对：不当成没有，也不当成是这次的，记日志；
  - 读回的 VM 路径就是这次的 `<vmRoot>\<name>`：调 removeVm（强制关机并删除），再删目录；
  - 路径对不上：不是这次建的，不动它，只删目录；
  - inspectVm 或 removeVm 自己失败：记一行日志，继续删目录。
- 删目录失败（文件还被运行中的 VM 锁着）：记一行日志，不抛这个错误。
- 不论哪种，最后抛出 runner 原来的错误。

**第 1 轮的返工提交**（每条采纳意见一个提交，改同一处代码的合在一起，提交说明里写了编号）：
- A：A3 3117f1f；A4 21e717e；A5 5d5e360；A11 e7f402a；A13 5ea5987；A2、A6（模块）、A7、A10 f5483b1（模块定位 VM 和交换机）；A1、A6（TS）57dc3c8（同一个"按名字找到的 VM 是不是这次的"判断）；C1-3 和 A2 的静态检查 1755e8c。A9 不改（第 45 条）。
- B：B2、B11、B12 28ceef7；B3 555308b；B14 b421311；B5 3ded4e8；B6 8d85fc4（design）、470d55f；B4 04fa6a7；B1 0ee4d8d（design）、17fe586。B9 见第 44 条；B10 待第 2 轮的隔离端到端再看。
- C1：C1-4 42b8d0e；C1-10 92fa730；C1-11 2448f24；C1-12 88e5977；C1-7、C1-8 f9043fb；C1-6 a6894bb；C1-5 4984ff5；C1-1、C1-2、C1-9 a810e80；C1-15 第 47 条。C1-13、C1-14 在 10.3。
- C2：C2-T4 2d9a949；C2-T5、T6 efc84e9；C2-T7 c4b29fe；C2-T8 7198b5b；C2-T1、T2、T3、T9、T10、T11、T12 和 B1、B3 的测试部分 69d07c9（同一组端到端用例和共用的准备）。
- 返工中端到端另外发现、修掉的：第 44 条（67923df design、f835a45）。

**C2-T2 的判据**：规格的步骤照做（乙加上甲的地址，以它为源连 moor-manager 的中转端口，连接失败、网关的 `auth_failed` 不增加）。另加 UDP 的判据：乙以甲的地址为源、源端口 P，向乙自己的网关 53 端口发一次 DNS 查询；甲在 UDP 端口 P 上等。没有防伪造规则时，路由 VM 的 dnsmasq 会把回应经 vl100 发给甲，甲收得到；有规则时查询在 prerouting 就被丢弃，甲收不到。对照：甲以自己的地址、源端口 P 向自己的网关查一次，收得到回应。

### 第 2 轮（2026-12-24，范围 cd718d3..3f3db02，3 个审查子代理：Hyper-V 层功能、镜像和路由功能、安全）

范围包括第 1 轮送审后的实测修复（8254dd0、1bf0dd0、3117f1f）和第 1 轮的全部返工。三个子代理都确认没有被削弱的测试，场景对照表里的测试都在，测的也是对应的场景。

| 编号 | 意见 | 处理 |
|---|---|---|
| R2-S-1 | cleanupFailedCreate 直接递归删拼出来的 `<vmRoot>\<name>`，没有像 removeVm 那样在 runner 跑完后再定位一次；runner 跑的几分钟里 vmRoot 的路径段被换成联接，会删到别处 | 采纳。见下面"建 VM 失败后收拾的各种情况（第 2 轮）" |
| R2-S-2、R2-F-1 | 删除、弹出 seed 前用完整的 inspectVm 核对归属，它对每块盘调 Get-VHD；盘文件不在时 inspectVm 失败，这台 VM 就再也删不掉 | 采纳：归属核对改用 listVms（只读 Get-VM 的 Name、State、Path，不碰盘），按名字精确匹配；找到 0 台算不存在，不止 1 台以 `exists` 失败，和模块的 Find-MoorVm 一致 |
| R2-F-2 | 收拾时确认 VM 就在这次的目录、removeVm 却失败了，照样递归删目录；关着的 VM 不锁盘，盘被删掉，留下一台登记着却没有盘的 VM | 采纳，并扩大到"VM 在不在说不清"的情况：都保留目录，只记日志。审查者建议 inspect 失败时照常删目录，没照做：inspect 失败时 VM 同样可能已经建出来、关着，删目录会造成同样的结果。目录留着的代价是同名再建时 mkdir 报 `exists`，调用方 removeVm 一次就能把 VM 和目录一起清掉（removeVm 对不存在的 VM 算成功）。改了第 1 轮"A1 的各种情况"最后两条，以下面的为准 |
| R2-F-3 | 第 1 轮 A7 让 removeSwitch 在还接着网卡时失败，但 removeNetwork 先删路由 VM 再删交换机：还有中转端 VM 时，路由先被删掉、再报错，只成功一半；design 写的"改中转端口就 removeNetwork 再 installNetwork"在这时必然这样 | 采纳：不带 keepSwitch 时，先用新操作 checkSwitchFree 查交换机上除了路由 VM 之外还有没有网卡，有就以 `exists` 失败，什么都不动。见下面"removeNetwork 的各种情况" |
| R2-F-4 | 第 1 轮的行为改动（A1、A2、A6、A7、C2-T4）没写进 design.md 决策 3 和锁那一段 | 采纳：补进 design |
| R2-I-1 | 串口断开后只查一次状态，不是 Off 就去重连，connectPipe 要一直重试到阶段期限；VM 断开时还是 Running、随后才变 Off 的，仍要等满期限 | 采纳：重连每次最多 30 秒，连不上就再查状态，Off（含 OffCritical）立即失败，还在运行就接着连，直到阶段期限 |
| R2-I-2 | `PartOf=nftables.service` 只传播停止和重启，nftables 被分成 stop、start 两步时，moor-router 停了不会再起 | 采纳：nftables.service 的 drop-in 加 `Wants=moor-router.service`（moor-router 已有 `After=nftables.service`，顺序不变） |
| R2-I-3 | B2、B3、B11 的配置（drop-in 清空 ExecStop/ExecReload、装到的路径、PartOf、moor-router 的 ExecStop、LimitNOFILE）没有测试守着 | 采纳：guest-files 测试逐项断言，挑两项做变异检查 |
| R2-S-3 | sysctl.d 里写了 `net.ipv4.ip_forward = 0`，运行中任何一次重新应用 sysctl（`sysctl --system`、升级时重启 systemd-sysctl）都会把转发关掉，所有中转端掉线 | 采纳：删掉这一行，内核默认就是 0，开机早期照样不转发；测试断言 sysctl.d 里不设 ip_forward。R2-I-3 要的"断言有 ip_forward = 0"按这条改成断言没有 |
| R2-S-4 | 模块的 Find-MoorSwitch 按名字取第一台；Hyper-V 允许交换机重名 | 采纳：找到不止一台时以 `exists` 失败；建 VM 的几个操作先按名字查一次交换机，重名时同样失败（New-VM 只收 `-SwitchName`）。psm1-hyperv 端到端补重名交换机的用例 |
| R2-S-5 | 两个测试文件还按名字启动 `powershell.exe` | 采纳：换成 `defaultPowerShellPath()`；isolation.e2e 是场景测试，交给子代理改 |
| R2-I-4 | design 决策 7、8 没写进第 1 轮的修法（B2、B3、B4、B5、B11、B12、clean 失败时写 failed），两份 user-data 的注释还写 provision.sh 自己写 done；决策 7 还写着用 TypeText（第 42 条已改成逐键 TypeKey） | 采纳：补进 design，改注释 |

**建 VM 失败后收拾的各种情况（第 2 轮）**（createVm；installNetwork 对路由 VM 同样处理。手里的数据：本次 mkdir 建出的目录 `vmDir`，建出后马上 resolveVmDir 得到的 realpath `first`，runner 的错误）
- mkdir 失败：什么都没建，不收拾（不变）。
- mkdir 成功后 resolveVmDir 抛错（目录刚建出就不在 vmRoot 下）：`first` 记为没有；收拾时不删任何东西，只记日志。
- runner 回 `exists` 或 `bad_param`：VM 不是这次建的。删目录（见最后一条的核对）。
- runner 回其他错误（timeout、hyperv、permission、进程异常退出）或还没调 runner 就失败：用 listVms 查这个名字：
  - 0 台：没有建出 VM，删目录；
  - 1 台，路径是 `vmDir` 或 `first`：removeVm；成功就删目录，失败就**保留目录**、记日志（调用方之后 removeVm 一次就能把 VM 和目录一起清掉）；
  - 1 台，路径在别处：不是这次建的，不动它，删目录；
  - 不止 1 台、listVms 失败或超时、结果形状不对：说不清这次的 VM 在不在，**保留目录**，记日志。
- 删目录之前再 resolveVmDir 一次：和 `first` 一致才递归删；不一致、已经不在或抛错，都不删，记日志。删目录本身失败只记日志。
- 不论哪种，最后抛出 runner 原来的错误。

**removeNetwork 的各种情况**（手里的数据：交换机名、路由 VM 名、vmRoot、keepSwitch）
- keepSwitch：只删路由 VM（同 removeVm），不查交换机（不变）。
- 否则先 checkSwitchFree { switchName, exceptVm: 路由 VM 名 }，模块里：
  - 交换机不存在：通过（后面的 removeSwitch 回 removed false）；
  - 交换机重名：`exists`；
  - 路由 VM 不存在：不排除任何 VM，交换机上有网卡就 `exists`；路由 VM 重名：`exists`；
  - 交换机上有不属于路由 VM（按 VM 的 Id 比较）的网卡：`exists`；
  - 都没有：通过。
- checkSwitchFree 失败（上面的 `exists`，或超时、hyperv）：什么都没动，抛出这个错误。
- 通过后 removeVm 删路由 VM（失败照常抛出，交换机没动）；再 removeSwitch。两次调用之间又有 VM 接上了交换机时，removeSwitch 以 `exists` 失败：这时路由 VM 已经删了，抛出的错误信息写明这一点。调用方不应该在删网络时同时建 VM，这只是兜底。

**第 2 轮的返工提交**：design 3800742（R2-F-4、R2-I-4 和本轮要改的行为一起先写进设计）；R2-S-1、R2-S-2、R2-F-1、R2-F-2 a8dd814（同一个收拾和归属核对的函数）；R2-S-4 8ae74b2；docs/hyperv.md 5af30cb；R2-F-3 121abed；R2-I-1 817bf75；R2-I-3 b4a1bf7；R2-S-3 84c1b6b；R2-I-2 619b297；R2-I-4 的注释 6a81a3a；R2-S-5 e238de6、83301e1（场景测试由子代理改）。实测：psm1-hyperv 端到端确认 Hyper-V 允许交换机重名；变异检查都写在各提交说明里。R2-I-2 在开发 VM 上没法核对（没装 nftables），由重建镜像后的隔离端到端确认。

### 第 3 轮（2026-12-24，范围 3f3db02..67291ad，3 个审查子代理：Hyper-V 层功能、镜像和路由功能、安全）

范围包括第 2 轮的返工、重建镜像时的串口修复（第 49、50 条）和 DNS 修复（第 51 条）。三个子代理都确认没有被削弱的测试；本轮没有改规格场景。

| 编号 | 意见 | 处理 |
|---|---|---|
| R3-H-1、R3-S-1 | 交换机的唯一性检查用 `-ceq`，`New-VM`、`Add-VMNetworkAdapter` 的 `-SwitchName` 由 Hyper-V 自己按名字解析，可能不分大小写；宿主机上有只差大小写的另一台交换机（比如 External 的 `MOOR-SW`）时，检查通过，网卡却可能接到那台，绕开路由 VM；`New-MoorSwitch` 也能在已有 `MOOR-SW` 时建出 `moor-sw` | 采纳。见下面"交换机名的各种情况（第 3 轮）" |
| R3-H-2 | 重名交换机的端到端用例只覆盖 getSwitch、removeSwitch、createBuildVm；createVm、createRouterVm（trunk 和上行）、createSwitch、checkSwitchFree 的重名检查删掉也没有测试失败 | 采纳：同一条用例补上这几个操作，对 createVm、createRouterVm 的检查做变异检查 |
| R3-H-3 | 第 2 轮定的"mkdir 后 resolveVmDir 抛错：不删任何东西，只记日志"，代码里却照样去 listVms，找到路径是 `<vmRoot>\<name>` 的 VM 会 removeVm；createVm 的注释还写 HyperVParamError 时"不写任何文件" | 采纳：代码按第 2 轮写的改（这时还没调 runner，VM 不可能是这次建的），补测试和变异检查；注释改正 |
| R3-H-4 | 构建阶段重连和等关机的循环把 getVmState 的 null（VM 不在了）当成还在运行；done 之后变 OffCritical 也要等满期限 | 不采纳：阶段期限兜底，只影响报错的措辞和等待时间；第 3 轮起"可不改"的只采纳不加分支的，这条要加两个分支。记入报告 |
| R3-H-5 | removeNetwork 重新包装 removeSwitch 的错误时丢了 exitCode | 采纳：照 installNetwork 的写法带上 |
| R3-S-2 | 删掉 `ip_forward = 0` 后，开机时转发关着只靠内核默认；以后有包在 sysctl.d 里打开转发，nftables 加载规则集前会转发 | 不采纳：nftables.service 在 network-pre 之前加载"全部丢弃"的规则集，VLAN 子接口由 moor-router-up 之后才建，不构成绕过；要加构建期检查属于新增逻辑。记入报告 |
| R3-I-1 | 宿主机看到的 `\r` 是 ttyS0 的 ONLCR 把 `\n` 转出来的；一行的 `\r\n` 都丢了，或 python 写到一半失败、echo 退路重写一整行时，下一条标记接在上一行后面，认不出来 | 采纳不加分支的那一半：小脚本每条标记前先写一个 `\n`，不再依赖上一行的结尾；design 写明 `\r` 的来源。宿主机按前缀的每个位置切分要加逻辑，不做 |
| R3-I-2 | 小脚本的 `tcdrain` 没有期限，虚拟串口发不出去时 provision.sh 或收尾单元会一直挂着，不关机 | 采纳：`timeout 20 python3 …`，超时照样走 echo 退路（不加分支） |
| R3-I-3 | guest-files 只拦 `ip_forward`，等价的 `net.ipv4.conf.*.forwarding` 拦不住 | 采纳：只改测试 |
| R3-I-4 | glibc 不带 EDNS0，回答超过 512 字节时改走 TCP，而路由 VM 的 TCP 查询拿不到回答 | 不采纳：设 `RES_OPTIONS=edns0` 会改 VM 里的行为，第 51 条已写明这个限制，和第 51 条一起记入报告，待用户决定 |

**交换机名的各种情况（第 3 轮）**（模块里，手里的数据：要用的交换机名。switchName 的名字规则只允许小写；路由 VM 的 uplinkSwitch 和构建 VM 的 switchName 走 switchRef 规则，可以带大写和空格，比如 `Default Switch`，同样要求写法和交换机名完全一致，`default switch` 以 `exists` 失败，第 4 轮 R4-F-2 补）
- 按名字找交换机（Find-MoorSwitch，getSwitch、removeSwitch、checkSwitchFree 和建 VM 的几个操作都经它）：按不分大小写比较。
  - 0 台：不存在（和原来一样）；
  - 1 台，名字只差大小写（比如要 `moor-sw`、找到 `MOOR-SW`）：按重名处理，以 `exists` 失败，不当成"就是它"，也不当成"不存在"；
  - 不止 1 台：`exists`（和原来一样）。
- 建交换机（New-MoorSwitch）：已有只差大小写的交换机时以 `exists` 失败，不建。
- 建 VM（New-MoorVm、New-MoorRouterVm、New-MoorBuildVm，路由 VM 的 trunk 和上行两台都查）：先经上面的查找确认只有一台、名字完全相同，再用 `-SwitchName` 接上；Hyper-V 按名字解析不分大小写（第 52 条），这样它只可能解析到这一台。
  - 找不到（不分大小写也没有）：以 `not_found` 失败，不调 New-VM。原来交给 New-VM 自己报错，而只有大小写不同的那台在时 New-VM 会接到它上面（第 52 条），这正是要堵的情况。
  - 失败时什么都没建（检查在 New-VHD 之前），TS 层照"建 VM 失败后收拾的各种情况（第 2 轮）"里"runner 回其他错误"处理：listVms 查不到这台，删目录。
- checkSwitchFree：交换机只差大小写时同样 `exists`，removeNetwork 什么都不动。

**第 3 轮的返工提交**：意见表和设计 15b2b35、919f8cd；R3-H-3 cd6e91e；R3-H-5 90816ea；R3-I-1、R3-I-2 26868dd；R3-I-3 c129a9e；R3-H-1、R3-S-1、R3-H-2 a79d0e5（docs/hyperv.md d06446d）；踩坑记录 4be13cb。变异检查都写在各提交说明里。26868dd 改了两份 provision.sh，agent、router 镜像要重建，由下一次三文件端到端确认。

### 第 4 轮（2026-12-24，范围 67291ad..b5f962d，2 个审查子代理：功能、安全）

两个子代理都确认没有被削弱的测试、没有必须改的意见、没有要改行为的意见。按 `docs/review-and-testing.md`，第 4 次审查采纳的都不改行为，做完即可往下走。

| 编号 | 意见 | 处理 |
|---|---|---|
| R4-F-1 | cd6e91e 把 `vmMayExist = !(` 改成了 `=!(`（Edit 原文以空格结尾被吞掉） | 采纳：9886e4a，只改格式 |
| R4-F-2 | uplinkSwitch、构建 VM 的 switchName 走 switchRef 规则、可以带大写；`--uplink "default switch"` 原来能装上，现在以 `exists` 失败，文档没写 | 采纳：docs/hyperv.md 和上面"交换机名的各种情况"补上，25818c3；行为符合设计，不改代码 |
| R4-F-3、R4-S-2 | 大写名字的测试交换机（和原有的大写 VM 一样）列不进残留清理，进程中途被杀会残留 | 采纳只加注释的做法：b1730a3。改残留清理要加逻辑，不做 |
| R4-S-1 | 检查交换机和 New-VM 按名字接上之间有竞态：其间有人把交换机改名成正好一台同名的 External 交换机，VM 会接上去；另外 createVm 从第一版起就不查交换机是不是 Private（只有 installNetwork 查） | 不采纳：要在宿主机上有 Hyper-V 管理员权限才做得到，超出威胁模型；改成按对象接（New-VM 不带交换机，再 Connect-VMNetworkAdapter -VMSwitch）要改建 VM 的流程。**记入报告，待用户决定是否改成按对象接、createVm 是否也查 Private** |

### 10.3 推送后的检查（2026-12-24，b21200e，CI 运行 51457497251，8 个 job 全部成功）

- **C1-13**：linux job 里 guest-scripts.linux.test 14 条通过，其中用 PyYAML 解析 user-data 的那条也过了，runner 上有 PyYAML。
- **B10**：隔离端到端（三次，最后一次 45 条全过）里路由 VM 正常转发，netplan 没有误管 vl* 子接口，不用改。
- **C1-14 / 最慢的用例**：全量最慢的 10 个都是别的变更的用例（agent、gateway-routing、cli 等，6–10.5 秒），不在本次范围。本变更超出预算的：
  | 用例 | CI 耗时 | 预算 | 原因 |
  |---|---|---|---|
  | hyperv-unit/powershell.int「超时后结束 PowerShell 进程，以 timeout 失败」 | 10.0 秒 | 集成 2 秒 | 有注释：要等满 runOp 的 10 秒期限 |
  | hyperv-unit/vms.test「删目录失败（目录被别的进程占着）」 | 4.3 秒 | 单元 0.1 秒 | 没注释。起一个子进程占住目录，rmSync 的 maxRetries 5、retryDelay 200 按次数递增退避约 3 秒。应下沉到集成层或注释，记入 |
  | hyperv/vm-gateway.test「上线、exec、下线」 | 3.3 秒 | 单元 0.1 秒 | 没注释。测试工具自己的测试，起真的中转端和 WSS，实际是集成测试，记入 |
  | scenarios/vm-provisioning/powershell.int「…逐字节回显，嵌入的命令一条也没执行」 | 3.1 秒 | 集成 2 秒 | 没注释。冷启动 powershell.exe 跑整套 runner 校验，场景测试，记入 |
  | hyperv-unit/image.test「数据一直在来、总时长超过空闲期限」 | 0.8 秒 | 单元 0.1 秒 | 没注释。用真实的本地 HTTP 服务按时间慢慢发数据，测的就是时长，记入 |
  - 另外，本地默认并发下 seed.test 的 hostsCommand（起两次 bash）和 powershell-files.int 的 install-network-admin 两条会 5 秒超时（宿主机 CPU 被别的程序占着 60–87%），`--maxWorkers=2` 全过，CI 上也过了。hostsCommand 单独跑约 2.5 秒，也超单元预算，记入。

### 收尾报告里"待用户决定"的处理（2026-12-24）

思考决策会话按用户 2026-12-24 睡前的授权（"做到完全不需要我人工干预"）代为确认：四项本变更都不改代码，挪到 P3b。理由：都不违反现在的规格；正式的 VM 要到 P3b 接进管理端后才会建，在那之前没有暴露面；P3b 本来就要改这几份规格和镜像。
- A14：挪到 P3b，收紧 token 的字符范围。
- B7 和第 41 条：挪到 P3b，用户已定在 P3b 补规则（宿主机的公网地址进丢弃名单），B7 的其他非公网网段一并补。
- R3-I-4 和第 51 条：挪到 P3b，改镜像时一并加 edns0。
- R4-S-1：挪到 P3b，写适配层时改成按对象接交换机，createVm 也查 Private。
