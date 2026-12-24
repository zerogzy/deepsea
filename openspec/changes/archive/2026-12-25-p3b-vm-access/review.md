# p3b-vm-access 审查记录

## 场景对照

`pnpm spec:coverage p3b-vm-access --strict`（第 23 组，fca04fc 之后）：**合计 235 个场景，对上 232 个，没对上 3 个**。没对上的 3 个都是原定放端到端层的。

**端到端测试没有跑**：用户 2026-12-25 决定不做端到端测试（原话"端到端测试不做了"）。原定放端到端层的场景如下，"原定放端到端，用户决定不做端到端"：

- 没有测试（3 个）：
  - agent-upgrade / VM 里先装好再切换，连不回就退回 / 真实的 VM 上升级和退回——原定放端到端，用户决定不做端到端，没有测试（`full-chain.e2e.test.ts` 没写）；
  - client-package / 连接文件的格式 / 合规的连接文件——原定放端到端（真的打一次包），用户决定不做端到端，没有测试；
  - client-package / 连接文件的格式 / 不带连接文件——同上，没有测试。
- 写在 P3a 的端到端文件里、能收集到但**从没跑过**（14 个用例）：
  - `vm-image/image.e2e.test.ts`：claude 走 stable 通道（设置里是 stable 通道、更新时查的是 stable 通道）；自动装安全补丁，不自动重启（自动更新已打开、只有安全源、定时器已启用、装补丁后不重启中转端）；中转端按版本放目录（目录布局、管理端看到的版本、升级脚本和权限）；
  - `vm-network-isolation/isolation.e2e.test.ts`：连保留地址段；写进丢弃名单的公网地址连不通；
  - `vm-provisioning/provisioning.e2e.test.ts`：VM 里的 DNS 查询带 EDNS0（第一次开机之后、弹出 seed 并重启之后）；接交换机之前确认它是 Private / 交换机不是 Private。
  这些场景在单元层或集成层另有用例（假 runner、假 Hyper-V、生成的配置文本），对照表按那些算"对上"；真实环境里的行为没有验证。
- 还写明从没在真实环境里跑过的：经真实 Hyper-V 端到端建 VM（后台建 VM → 自动起机 → 待授权）；真实 VM 上的升级和退回；经公网入口（frps）的一轮对话；真的打一次使用端安装包并用它登录；新镜像（agent-20420acda01f1a9d，claude 2.1.352，stable 通道）里的改动——镜像构建成功了，但镜像里的这些行为没有测试跑过；hyperv-provider 的自动开机在真实 Hyper-V 上的一次；后台发起真实授权只有录制回放测过；镜像里的新版 claude 配 SDK 0.3.330 能不能对话没测过。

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
21. 第 15 组：公网入口的地址、两个端口和开关存在 settings 表的内部键 `publicEntry.config`（不是后台设置项，PUT settings 改不了它，免得绕过"启用要有 token"）；PUT 只给要改的键，不给的沿用；启用时缺地址、端口或 token 回 400，field 是缺的那一项；每次保存都记 `public_entry.update`（detail 只有改了的字段，token 只记 `tokenChanged: true`），每次保存都按新配置重启 frpc。状态在启动后、没有警告日志且不满一个读状态间隔时仍是 starting，之后才判 disconnected；frpc 打出登录成功、代理成功或 [W]/[E] 日志时 300 毫秒后多读一次状态。frpc 退出后到重启前状态是 disconnected，原因"frpc 已退出，正在重启"；重启前再校验一次 SHA-256，不对就 invalid_binary 加告警、不再重启。frpc 的输出行里出现 token、状态接口密码的原文就替换成 `***`。frpc 的环境变量是管理端的环境加两个变量。使用端入口证书里的 frps 地址只要保存过就一直带着（停用也不去掉）。`frpc_invalid` 每次启用遇到校验不过都告警一次。
22. 第 15 组「管理端退出」：写测试的子代理指出 Windows 上 `child.kill()` 直接结束 serve、它的退出处理来不及跑。主代理先做了一个看门进程，变异检查发现去掉看门进程的处理 frpc 照样跟着结束：libuv 在 Windows 上把子进程放进 kill-on-close 的作业对象，父进程没了整棵子进程树都结束。看门进程删掉，改回直接起 frpc；另加一个"frpc 已经连上 frps、不再写输出"时管理端退出的用例，排除"写不进输出才退出"这个解释。测试的改动：`caFile.checkIssued(leaf)` 方向反了（`x.checkIssued(y)` 判 x 是不是 y 签发的），改成 `leaf.checkIssued(caFile)`；宿主机忙时一次 PowerShell 进程查询要 6 到 7 秒，收尾的帮手改成一次取全部进程的快照、在 JS 里按父 PID 筛（结束进程仍要 PID、创建时间、映像名都对上），afterEach 不超 10 秒。
23. 第 20 组（备份，模块和测试由并行的子代理做，接线由主代理做）：备份名和到点用本地时间，判断审计文件"今天"用 UTC（和审计文件的命名一致）；UTC 的今天和昨天的审计文件复制、更早的硬链接（建不了就复制）；保留按本地日历日，早于"今天减 keepDays 天"的删掉，不是正式名字的不动，刚做好的那份不删；同一分钟已有同名备份时加 `-2`、`-3`；数据库副本改成 DELETE 日志模式，不留 -wal、-shm，先备份数据库再复制审计文件；清单不含 manifest.json 本身；`backup.dir` 默认是空字符串（表示 `<数据目录>\backups`），不用 null（设置页会把 null 渲染成字符串）；每次失败都告警 `backup_failed`、不合并，成功后不自动标为已处理；每次备份记审计 `backup.run`（到点的 actor 为 null），outcome 是 ok、busy 或错误类别（no_space、permission、acl、io）；POST run 回 202 在后台跑；到点时手动备份还在跑就跳过并记日志 `backup_skipped_busy`；"最近一次"在内存里，启动时从最新一份正式备份的清单读，重启前的失败重启后看不到；备份目录不在数据目录下时在 Windows 上每次跑 icacls（这条路径没有测试，测试都 skipAcl）。改钟点立即生效（app.ts 里 onChange 调 reschedule）原来没有测试，主代理补了一个用例并做了变异检查。后台的备份页面放第 21 组。
24. 第 18 组连接文件的细节（规格没写的）：`url` 两头不能有空白，必须能解析、没有用户名密码、路径正好是 `/client`（不像登录页那样把空路径补成 `/client`），校验通过后原样使用；`caPem` 的每个 `CERTIFICATE` 块还要能解析成 X.509 证书；多余的键只说"有多余的键"，不回显键名；文件超过 1 MiB、不是普通文件、读不了都按损坏处理，文件不存在按没有连接文件处理；没打包时 `MOOR_CONNECTION_FILE` 没设（或为空）就当作没有连接文件，不去读 Electron 自带的 `resources/`。
25. 第 18 组打包脚本：参数解析和 electron-builder 的参数挪到 `client/scripts/dist-args.mts`（`dist.mts` 一加载就开始打包，单元测试没法直接引用）；每个参数最多给一次；连接文件在打包之前校验，校验过的原文写进临时目录（`os.tmpdir()` 下 `moor-dist-` 开头），用 `-c.extraResources.from=<临时文件> -c.extraResources.to=moor-connection.json` 交给 electron-builder，打完删掉临时目录，打进包的就是校验过的那一份。
26. 第 18 组使用端：带连接文件时 `login` 的地址参数不用（界面传空串）；`setCa`、`setCaFile`、`clearCa` 不起作用，`auth:pickCa` 不开对话框，回"安装包自带 CA 证书，不能更换"；保存登录信息时存的是连接文件里的地址和 CA（auth.json 里旧的地址和 CA 自然被换掉）；地址和 CA 两项、损坏时的整个登录表单都从页面上去掉（不只是隐藏）；损坏的页面是新的 `bundle-broken-page`，提示文字由主进程给（`view.error`）。手选 CA 文件时只把取出的证书块按 `\n` 连起来交给 `setCa`。换票据的证书校验失败只认 `AccountApiError` 的 `kind` 为 `tls`；换票据拿到任何回应（包括 401、503）、连上、回登录页、退出登录都清掉说明。
27. 第 18 组：场景测试子代理一开始拿测试 CA 自己的私钥去查"私钥的每一行都不在取出的证书块里"，EC 私钥的 PEM 里带着公钥，末尾几行可能正好是证书某一行的子串，两次都误报。按实现者的意见，子代理改用和证书无关的私钥，并先断言这些行确实不在证书里。子代理还在集成层补了「必须用子账号登录」的「登录尝试太频繁」「管理端忙」，这两个场景和 `loginFailureText` 的 429、503 属于第 16 组（16.2、16.4），已经从第 18 组的测试里去掉，本组也不实现。另外"换票据先证书校验失败、再回 500"时说明要消失，这一分支四个场景都没覆盖到，在 `client/test/connection.int.test.ts` 补了一条单元测试，并做了变异检查。
28. 第 16 组：令牌桶按管理端的时钟连续补（每 60/次数 秒一个），`retryAfterSec` 是到下一个令牌的秒数向上取整、至少 1；被拒绝的请求不消耗令牌，但算一次"用过"（排到最近用过的一端）；改每分钟次数时已有的桶截到新容量；没有来源地址时按 `unknown` 一个桶；被限制的请求不看请求体（所以请求体不合格式的也回 429）。`rate_limited` 审计记在第一次被拒的那次请求上，之后满 60 秒再被拒才记下一条。审计的登录记录 `username` 允许为 null（只有 rate_limited）。最近登录的地址是 `clientAddress`（公网入口启用时是 PROXY 头里的），登录成功时和签发凭据在同一步写。设置 `login.ipAttemptsPerMinute` 只接受整数。几个新测试要算 11 到 25 次 scrypt，用例的期限写成 15 到 30 秒（文件里写了原因）。使用端对 429、503 的提示（`loginFailureText`、改密码对话框）等第 18 组提交 `client/src/main/connection.ts` 之后单独提交。
29. 第 17 组：判断要不要升级时以 mgr 调 `session.list`，调不通或有 running 的会话就等下一次健康检查（不重试）；只有 `running` 算"有对话在跑"。commit 之后中转端断开是升级脚本在重启服务，照常等；传包（begin、chunk、commit）时断开算失败 `agent_offline`，也计入连续失败；传包失败（非断开）时发一次 `agent.upgrade.abort`，不等结果。在等新版本期间报旧版本不算结果、也不重新排队。断开时撤掉这台排着的自动升级，手动的留着（到它时不在线就记 `agent_offline`）。立即升级把这台排着的自动升级换成手动的；409 的判断顺序：不在线、在升级、没报版本、已是最新。告警只在连续失败次数正好到 3 时记一次（手动再失败不重复告警）。`failures` 按 `vms.upgrade` 里记的目标版本算，目标版本变了从 0 起。升级功能关闭时（算不出包）VM 接口的 `upToDate` 为 null，立即升级回 503。`upgrade.auto` 每次判断时从数据库读当前值。chunk 的期限用协议表里的值（begin 10 秒、chunk 30 秒、commit 60 秒），`session.list` 用 agent.health 的期限。
30. 第 21 组页面（子代理定的显示细节）：基础设施页五块各自加载，一块的接口失败只在这一块显示"读不到…"；`GET infra` 404 时镜像和网络两块显示"没有启用 Hyper-V"，别的接口 404 显示"不可用"；构建、安装、生成、备份进行中时这一块每 3 秒重新读一次，离开页面停；镜像构建只显示阶段（接口没有百分比）；公网入口表单留空的字段不放进 PUT（接口不接受 null，地址和端口在页面上清不掉），token 框成功失败都清空；VM 行的版本、是否最新、最近一次升级首页也显示，"立即升级"只在 VM 页，已销毁、正在销毁、正在建的不显示按钮，确认文字"会打断这台 VM 上正在进行的对话"；新加的时间都用浏览器的本地时间（P2 的页面不变）；块里的操作失败优先显示接口的 message。设置 `hyperv.uplinkSwitch` 不接受空字符串；有 VM 时改 `hyperv.imageCache` 不受限制；`vms_exist` 只看未销毁的 VM（建失败的也算未销毁）。
31. 第 22 组核对文档时发现、留给用户定的：防火墙的只读检查（`manager/hyperv/preflight.ps1`）固定看 `vEthernet (Default Switch)`，不跟设置 `hyperv.uplinkSwitch`；中转端入口的来源检查跟设置走。管理员改了上行交换机，防火墙检查会看错网卡（只影响后台显示的检查结果，不影响隔离）。operations.md 写明了不建议改这个设置。同一次核对发现的另两处已修：设置里交换机名的规则比编排宽（efc4529）；安装包的地址要用运行中的设置（交给第 19 组）。design.md 和代码说法不一致的四处细节已按代码补（5efcaf1）。核对时跑过的只读命令：`node scripts/fetch-frp.ts`（已装好，退出 0）、`Get-FileHash` 查 frpc.exe、`Get-NetFirewallRule`（本机没有那条规则，无输出）、`preflight.ps1`、`Get-MpPreference`（Defender 没在运行，`0x800106ba`）、`frps.exe verify` 核对推荐配置（syntax is ok）、恢复命令在临时目录用假备份走了一遍。frps 的两句错误原文是凭记忆写的，没有实际复现。
32. 第 19 组安装包（子代理定的细节）：公网入口启用时地址用数据库里现在的公网入口配置（保存即生效），没启用时用这次启动生效的主机名和使用端入口实际监听的端口，IPv6 加方括号；拒绝的先后是 busy → client_build_unavailable → no_address；被拒也记审计（outcome 为错误代码），完成记 ok 或 failed，detail 只有 url、fileName、clientVersion、caFingerprint 或 exitCode，不记 CA 内容和打包输出；状态 idle/building/succeeded/failed，另加 `failure: {at, lines}`（最后 20 行非空输出，每行截到 1000 字符）；文件名 `Moor-<使用端版本>-<UTC 年月日>-<时分秒>.zip`，输出目录里正好一个 zip 才算成功；启动时删 `.tmp-*` 和 current.json 没指向的包；打包没有超时，卡住要重启管理端；下载整个读进内存；两个 409 的提示放在 api-client-package.ts。没测到的：exit 之后最多等 2 秒读完输出；ca.crt 只取 CERTIFICATE 块。"检查包的内容"用假打包，只查管理端交给打包的内容和包里的连接文件，真实 electron-builder 的产物没跑过（端到端不做）。

## 统一审查（第 23 组，只做一轮）

用户 2026-12-25 决定安全审查只跑一轮；功能、安全各一个只读审查子代理，范围 `git diff 773efac..HEAD`。采纳的只改确实是 bug 或安全漏洞的，每条单独提交；其余记下不改。

### 功能审查

- F1 升级等待：重连后 60 秒才取健康信息，成功的升级被记成 timeout、退回的原因到不了——采纳并已改（dde0568）。
- F2 旧数据目录升级后 `agentEntry.allowFrom` 变成 vm-network，和 Migration Plan 对不上——采纳并已改（ef3093c）。
- F3 装包失败后 begin 回 busy 被记成失败，几分钟内用完 3 次——采纳并已改（270db7e、2a0e8b9）（只改管理端，不改中转端、不重建镜像）。
- F4 自动升级开始时不再查空闲和开关，会打断对话——采纳并已改（ed6d6fd）。
- F5 改了上行交换机、VM 根目录后不重建路由 VM——采纳并已改（3fd2da5）。
- F6 因地址的重建失败后不受 5 分钟间隔限制——采纳并已改（f4f5599）。
- F7 两台 VM 同时新建可能拿到同一个 VLAN（隔离失效）——采纳并已改（4768665）。
- F8 前置层换模式 listen 失败后使用端入口停着、再保存救不回来——采纳并已改（fd3fc71）。
- F9 `hyperv.vmRoot` 指向不存在的盘时管理端起不来——采纳并已改（fc69e83）。
- F10 升级中途重启管理端后一直显示"升级中"——采纳并已改（0cfa830）。
- F11 核对用开始时的快照，期间新建、销毁的 VM 被误报——采纳并已改（46e4a0c）。
- F12 关闭时正在跑的自动开机、核对写已关的库——采纳并已改（753f099）。
- F13 升级失败原因直接用中转端回的字符串（同 S1）——采纳并已改（b9556a9）。
- F14 停止打包时孙进程成孤儿——采纳并已改（c896607）。
- F15 防火墙检查不防重叠、关闭时不结束——采纳并已改（6ddd8c9）；`preflight.ps1` 写死 Default Switch 记在第 31 条，不改。
- F16 镜像重建结束和地址触发的网络重建并发——记下不改：审查者自己标"怀疑"，要镜像重建恰好和宿主机地址变化同一刻发生；两边都走 `startNetwork`，后一次会把网络装成最新的配置，最坏是多一条告警。
- F17 保存公网入口时重签证书抛错跳过 apply——采纳并已改（d153923）。
- F18 frpc 状态接口端口先查后用——记下不改：怀疑，要别的进程恰好占用这个随机端口；管理员重新保存一次就换端口。
- F19 按地址限速可以靠挤掉 LRU 条目绕过——记下不改：要上万个 /64 轮换，scrypt 并发名额照样兜底，按用户名锁定照样有效；改淘汰规则要加分支。
- F20 升级成功后包留在暂存目录到下次 commit——记下不改：只占一个包的磁盘空间，下次升级时删；改要动中转端、重建镜像。
- F21 infra、autoStarter、reconciler 的 closer 排在审计之后——采纳并已改（c4e7613）。
- F22 管理端判超时后、脚本还在窗口里时点立即升级回 script_failed——记下不改：F1 修完后基本碰不到，再点一次即可。
- F23 备份和重签证书并发可能拷到不配对的证书和私钥——记下不改：窗口极窄（重签只在保存公网入口时），恢复时 TLS 报错会立刻看出来，再取前一天的备份。
- F24 生成新包时旧包被占用删不掉——记下不改：下次启动清理。

### 安全审查

- S1 升级失败原因用中转端回的任意字符串——采纳并已改（b9556a9）（同 F13）。
- S2 已存在、带显式 ACE 的备份目录，备份会被别的用户读到——采纳并已改（884f52d）。
- S3 恶意中转端可以让管理端反复升级它、占住升级名额——记下不改：只拖慢别的 VM 的自动升级（管理员可以手动立即升级），拿不到数据；要改要加"同一目标成功过就不再自动重试"的分支。
- S4 备份清理只凭目录名删，会删到别的程序的目录——采纳并已改（65f96cc）。
- S5 公网入口启用时本机进程能伪造 PROXY 头的来源地址——记下不改：设计边界，要求宿主机上没有不受信任的本机用户（已写进 operations.md 第 4.1 节的前提），按用户名锁定照样有效。
- S6 frpc 不校验 frps 证书、token 最短 1 个字符——记下不改：改 token 下限是管理员可见的行为变化、属于凭据设计，留给用户定；operations.md 已建议用 44 个字符的随机 token。

### 修复时另外记下的

- F1：判断"是这次的失败"拿中转端报的 `lastUpgrade` 和开始升级时记下的比（四个字段都相同算旧的），不比时间（VM 和宿主机的钟可能不同）。退回那条路还剩一个窄窗口：脚本先 `systemctl restart` 再写 `last.json`，旧中转端在写之前就连回来时，立即取的那次拿到旧结果，下一次在 60 秒后、已过 180 秒，记成 `timeout` 而不是 `no_connect`。堵上要改 VM 里的脚本、重建镜像，不改。为了 F1 的新时序，几个已有用例的"中转端什么时候连回来""finishedAt 是哪一刻"跟着改（假中转端改成按脚本的 120 秒窗口在 commit + 125 秒连回来），没有放宽期限、没有删用例，改动写在 dde0568 的提交说明里。
- F3：只有 `begin` 回的 `busy` 记为没开始；`chunk`、`commit` 回 `busy` 仍算失败，免得行为不对的中转端一直躲开告警。后台显示"没开始：中转端正忙，稍后再试"（2a0e8b9）。审计结果多一个值 `skipped`，F10 多一个 `interrupted`（操作者都记 system：记录里没存操作者）。
- F4：排队期间失败次数不会变（立即升级会替换排队的任务），没有重查；"重查期间不让队列再开一个任务"那一层没有单独的用例。
- F5：旧的 VM 根目录被管理员手工删掉、路由 VM 还在 Hyper-V 里时，按新目录删会以 `exists` 失败，网络一直 failed，要管理员手工删掉路由 VM；不另加处理。
- F12：关闭管理端要等正在跑的那次 Hyper-V 调用返回，最长到 runner 的期限（查状态 2 分钟）。
- F14：Windows 上普通子进程已经在 Node 的作业对象里，结束 `node dist.mts` 时一起结束（实测）；只有 detached 的进程会留下，修复主要覆盖这种和 Linux（进程组 SIGKILL，Linux 这条没在本机跑过）。`taskkill /T` 理论上会误杀"记录的父 PID 恰好等于树里某个 PID"的无关进程，注释里写明。
- F15："Program 为 Any 的端口规则被跳过、明明放行也报没有放行"是真的：跳过发生在 `manager/hyperv/preflight.ps1` 第 29 行。只影响后台显示的检查结果，不影响隔离，记下不改；另外检查不看 Block 规则（Windows 里 Block 优先），也可能反过来误报已放行。两点和第 31 条（写死 Default Switch）一起留给用户定要不要改 preflight。
- F8：切换失败后重试时，端口设置为 0 的会换一个随机端口；只在测试里出现（生产不用 0）。
- S2：规格要求"备份目录不在数据目录下时把它的访问权限收到运行管理端的用户"，对根目录的 icacls 保留；另对每份备份的临时目录在写文件之前单独收一次。要不要不再改管理员已有目录本身的 ACL，留给用户定（改要动规格）。
- S4：`scenarios/manager-backup/daily.int.test.ts` 里"残留临时目录"的造法用了不合新形状的后缀 `moortest`，改成 `runBackup` 实际建出的形状 `0123abcd`，断言没改。
- 修复后跑 `p3b-vm-subs.ui` 时三次在 afterEach 关闭 Playwright 起的 Edge 浏览器服务（`server.close()`）卡满 60 秒，打点确认卡的不是管理端；同一时间 `p3b-infra-page.ui` 通过，过一会儿整个文件重跑 3 个通过。宿主机上同时有 12 个 rustc、空闲内存 11.5 GB。没有放宽期限，留给 CI 判定。

## 全量测试（CI）

- 运行 51659659521（421832d，审查修复之前）：8 个 job 全部成功。
- 运行 51666557154（b9c0919，审查修复之后）：host (1) 分片 2 个用例失败，其余 job 成功。
  - `public-entry/switch.int` 第一个用例（经 frps 的对外端口连进来）：afterEach 超过 10 秒。用例本身 11531ms（上一次全过时 7948ms），其中钩子占满 10 秒；上一次全过时这个钩子也要 6 秒多。原因是收尾每次都起一次 PowerShell 取全部进程的快照，结构上就压在 10 秒期限上。按协调会话的决定改了收尾（e9b325c）：每个用例只用 `process.kill(pid, 0)` 看被测管理端日志里和记下的 frpc PID，都不在就不起 PowerShell，有一个还在才走快照核对；整个文件收尾时（afterAll，期限 60 秒单独给）做一次全量快照兜底。本机这个钩子改之前 2942–3436ms，改之后 43–76ms；管理端关闭时不结束 frpc 的变异让 4 个用例在 afterEach 失败。期限、断言都没改。
  - `audit-log/storage.int`「保留天数设为 30…」：用例超过 5 秒。同一用例 main（51588501629）405ms、上一次全过 462ms、这次 5561ms（约 12 倍）；同文件另两个用例只慢 1.6 倍和 2.5 倍。**没查明原因**（限时 30 分钟）：
    - 假设一（推 5 分钟假时间时 P3b 的周期任务跟着触发、做真实 I/O）：在用例里临时包住假时钟的 setTimeout 记录触发的定时器，这 5 分钟里只触发了 P2 的审计保留清理（`audit/retention.ts`），推时间本身 2–9ms。不成立。
    - 假设二（慢在 `adminSession()` 的 scrypt，被同时跑的 scrypt 重的文件拖慢）：本机空载时启动 827ms、推时间 2ms、登录 350ms；同时跑 ip-rate-limit、login、last-login、admin-login 四个文件（maxWorkers=4）时连跑三次，启动 507–1029ms、登录 217–382ms，没有复现。CI 上这个用例跑在 21:06:07–21:06:15，同一时段结束的 last-login（12139ms，比上一次慢 2.4 倍）、listen（1.8 倍）、accounts（1.6 倍）都慢，整个分片的耗时比是 1.18。CI 上到底是启动、推时间还是登录被拉长，没有数据。
    - 用例的断言和期限都没改。协调会话代用户决定：带着这一条没查明的偶发超时合回（msg_3d4ab9e58d71）。
- 运行 51670128641（d77ec8b，e9b325c 改了公网入口测试的收尾，源码自 b9c0919 没变）：上次那两条都通过（switch.int 第一个用例 1380ms，storage.int「保留天数设为 30…」542ms），host (1) 又挂了 2 个别的用例：
  - `gateway-routing/p3b-upgrade.int`「begin、chunk、commit、abort 四个方法……都回 UNKNOWN_METHOD，不转发」超过 5 秒（全程和 stream-channel/slow-manager.int 重叠）；
  - `session-idle-reclaim/push.int`「真实中转端：……后台设置 1 秒；连上后会话照 1 秒休眠」expected 968 >= 990（和 sub-accounts/ip-rate-limit.int 全程重叠，还有 claude-sign-in/start.int）。
- 协调会话按四次运行的日志时间戳查过：host (1) 这一片的文件耗时合计 main 约 300 秒（三片 252、317、297），分支上一次全过 412 秒（127 个文件），两次失败 487、491 秒（130 个文件），P3b 让这一片重了六成；第二次失败的 187 秒里有 149 秒是 3 个文件同时在跑（4 核 runner，maxWorkers 算出 3）。四个出问题的用例各自和不同的文件重叠，没有共同的肇事文件；同一片里只起很少东西的单元测试也慢了（store.test 8.8 秒、health-poller.test 7.4 秒）。
- 处理：CI 的 host job 同时只跑 2 个测试文件（184ab06，`MOOR_MAX_WORKERS=2`，分片数不变），不改任何测试。**根本原因没有查明**（为什么并发一高就出现 5 秒级的停顿），只是按 `vitest.config.ts` 里已有的做法压了并发。踩坑记录 03a56c7。压完要连续两次全过才算通过（结果写在下面）。

## 范围外的问题（留给用户）

- `manager/test/scenarios/session-idle-reclaim/push.int.test.ts` 第 143 行那条断言只容 10ms 误差（`IDLE - ARRIVAL_SLACK_MS`），起点是测试这一侧收到上一帧时盖的时间戳；机器忙时这一帧到得晚，量出来的间隔就短于实际，会误判。P2 的测试，这次不改。
- 第 31 条和统一审查 F15 里的 `preflight.ps1`：写死 Default Switch、跳过 Program 为 Any 的端口规则、不看 Block 规则，要不要改。
- 统一审查 S2：要不要不再改管理员已有备份目录本身的 ACL（改要动规格）；S6：frps token 要不要定最短长度。

## 合回前的 CI

- 压并发之后在同一个提交（230d528）上连续两次全过：运行 51671999353（push）host 三片 5m12s、4m30s、4m35s；运行 51672886821（workflow_dispatch）host 三片 4m34s、4m38s、4m23s；两次都是 8 个 job 全部成功。
- 之前失败过的两次：51666557154（storage.int、switch.int）、51670128641（p3b-upgrade.int、push.int），处理见上面「全量测试（CI）」。
- 端到端测试没有跑（用户 2026-12-25 决定不做），从没在真实环境里跑过的见开头「场景对照」。
