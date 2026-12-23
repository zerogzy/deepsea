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
