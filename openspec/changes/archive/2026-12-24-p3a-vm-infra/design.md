# Design

## Context

动机见 proposal.md。现状和约束：

- **开发 VM**（`docs/dev-vm.md`）：
  - 2026-12-20 用 Ubuntu 24.04.5 服务器版 ISO 加 autoinstall 装出来，autoinstall 配置放在卷标 `cidata` 的小 ISO 里（当时用 IMAPI2 生成）；
  - 安装器问 `Continue with autoinstall?` 时，经 Hyper-V 的虚拟键盘输入 `yes`；
  - 它开着 sshd、接 Default Switch，和正式 VM 的要求不同。
- **中转端**：
  - 启动方式是 `node agent/src/main.ts --config <agent.json>`；
  - 配置格式见 `agent/src/config.ts`：managerUrl 只接受 `wss://…/agent`，ca 和 tokenFile 是相对配置文件目录的路径，claudePath 可选；
  - 依赖 `@anthropic-ai/claude-agent-sdk`、`@moor/protocol`、`ws`、`zod`。
- **网关的配置文件模式**（`manager/src/config.ts`、`gateway.ts`）：中转端 token 按 SHA-256 比对；证书由 `manager/src/tls.ts` 的 `generateCa`、`issueServerCert` 签，SAN 可以写任意主机名。
- **宿主机**（2026-12-24 查过）：
  - 用户属于 Hyper-V Administrators，没有提权也能用 Get-VM 等命令；
  - `Set-VMNetworkAdapterVlan` 可用；
  - Default Switch 的宿主机地址是 `192.168.192.1/20`。Default Switch 的网段在宿主机重启后会变，以前见过 172.20.x。
- **宿主机防火墙**（2026-12-24 查过）：当前的 `node.exe`（nvm v26.14.0）有入站允许规则。另有一条只放行 Default Switch 上 TCP 8443 的规则，开发 VM 用的。
- **共用约定**：和 P2 的共用约定（中转端配置的位置、`moor-manager`、token 格式、`VmProvider` 由 P3b 接到本变更）见思考会话交给两个变更的设计要点。本文把它落到 P3a 这一侧。

## Goals / Non-Goals

**Goals:**
- 一条命令（TS 脚本）就能建出黄金镜像和路由镜像。
- 一次调用就能建 VM，建完自动起机，中转端连回。
- 隔离要在真实 VM 上测过：从 VM 里实际去连，必须连不通。
- PowerShell 只是薄层：参数的计算、校验，seed、规则的生成都在 TS 里，用单元测试覆盖。

**Non-Goals:**
- VLAN 号的分配和持久化：P3b 的适配层做，存在 P2 的 providerData 里。
- 把 P2 的 `VmProvider` 接到本模块，以及托管 frpc、中转端入口和使用端入口分开监听：都是 P3b 的事。
- 已建 VM 上中转端（连同 SDK）的升级：P3b 做。本变更只保证 claude 自己会更新。
- 正式环境的宿主机防火墙设置：由管理员配。
- 端口 ACL 方案：不做（理由见决策 8）。

## Decisions

### 1. 目录和模块

```
manager/src/hyperv/
  validate.ts        参数规则（名字、CPU、内存、磁盘、VLAN、managerUrl、token、路径），TS 和 PowerShell 共用一份常量
  vlan.ts            VLAN 号 → 子网、网关、VM 地址
  iso9660.ts         ISO9660 加 Joliet 写入器
  seed.ts            每台 VM 的 seed（user-data、meta-data、network-config）
  router-config.ts   路由 VM 的 seed：VLAN 批处理、nftables 规则集、dnsmasq 配置
  powershell.ts      启动 PowerShell、经 stdin 传 JSON、解析一行 JSON 结果
  vms.ts             对外的 API：createVm、startVm、stopVm、restartVm、removeVm、ejectSeed、getVmState、installNetwork、removeNetwork
  image/             镜像构建：下载和校验、输入哈希和缓存、两阶段构建的编排、串口读取
manager/hyperv/
  MoorHyperV.psm1    Hyper-V 薄层，每个操作一个函数
  runner.ps1         固定入口：读 stdin 的 JSON，校验，调模块，写一行 JSON
  autoinstall/       第一阶段 autoinstall 的模板
  provision/         第二阶段的 provisioning 脚本，分 agent 镜像和路由镜像两份
  guest/             进镜像的文件：systemd 单元、profile.d、sudoers、路由 VM 的脚本
manager/test/scenarios/vm-image/、vm-provisioning/、vm-network-isolation/   场景测试
manager/test/hyperv/   端到端辅助：测试网关、资源命名和清理、宿主机前提检查、锁
docs/hyperv.md         用法
```

不改的地方：
- `packages/test-kit` 的文件：P2 会改它，端到端辅助放在 `manager/test/hyperv/`，只 import test-kit 已有的导出，比如 `makeTempDir`、`isProcessAlive`、`spawnTracked`、`getRunId`；
- 中转端代码；
- 网关代码。

### 2. TS 和 PowerShell 怎么分工、怎么调用

**启动方式**
- 用 `powershell.exe`（Windows PowerShell 5.1，系统自带，带 Hyper-V 模块），参数是 `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File <runner.ps1>`。
- 不用 `-Command` 和 `-EncodedCommand`。
- 用 `spawnTracked` 一类按 PID 管理的方式起进程。每个操作都有期限，到期按 PID 结束进程树。

**输入和输出**
- stdin 是一个 UTF-8 JSON：`{"op":"createVm","params":{...}}`。
- runner.ps1 先设 `[Console]::InputEncoding` 和 `OutputEncoding` 为 UTF-8，读完 stdin 后用 `ConvertFrom-Json` 解析。
- 它按 `validate.ts` 导出的同一套规则再校验一次。规则以 JSON 文件的形式随脚本放在一起，由 TS 生成，有单元测试保证和 TS 一致。
- 校验过了，按 op 调 `MoorHyperV.psm1` 的对应函数。
- 最后一行 stdout 是 `{"ok":true,"result":...}` 或 `{"ok":false,"error":{"code":"…","message":"…","param":"…"}}`。
- stderr 只给人看，TS 不解析它，也不原样带进错误信息：stderr 里可能有 Hyper-V 的长报错，但不会有 token，因为 token 只在 stdin。

**错误码**：`bad_param`、`exists`、`not_found`、`permission`、`hyperv`、`timeout`。TS 封装把它们映射成带操作名的错误类。

**测试**：TS 封装接受 `runnerPath` 覆盖，集成测试换成只回显参数的测试脚本。这类测试不需要 Hyper-V，在 CI 的 Windows job 上也能跑。

**token 的传递**：token 只经 stdin 进入 runner。runner 不写 seed：seed ISO 由 TS 生成、写到 VM 目录，runner 只负责挂载。所以 token 只出现在 TS 进程的内存、stdin 管道和 seed ISO 文件里。

**备选方案（不用）**：
- 在 TS 里拼 `-Command` 字符串：要做转义，出错就是注入。
- 用 node 的 WMI 绑定：没有现成的维护良好的库。

### 3. 参数规则和状态归类

**参数规则**：照 vm-provisioning「建 VM 的参数先校验」。名字规则同时保证了它能做 Hyper-V 的 VM 名、目录名和主机名。

**目录**
- VM 目录是 `<VM 根目录>/<名字>/`，里面放 `disk.vhdx`（差分盘）、`seed.iso`，以及 Hyper-V 的配置文件（`New-VM -Path`）。
- 删除之前对 VM 根目录和 VM 目录都做 `realpath`，确认 VM 目录的父目录等于 VM 根目录，并且最后一段等于 VM 名，否则拒绝。runner 跑完之后、删目录之前再定位一次，两次结果一致才删（runner 可能跑几分钟，这期间路径段可能被换成联接）。

**同名和归属**（审查 A2、A6、A7、R2-S-2、R2-S-4、R3-H-1）：Hyper-V 不保证 VM 名、交换机名唯一。
- 模块按名字找 VM 或交换机，找到不止一个就以 `exists` 失败，什么都不动；建 VM 时只差大小写的已有 VM 也算已存在。
- 交换机按名字找时不分大小写：Hyper-V 的 `-SwitchName` 按名字解析不分大小写（review.md 第 52 条）。找到的那台名字只差大小写也以 `exists` 失败；建交换机时已有只差大小写的也算已存在。建 VM 前确认要接的交换机正好一台、名字完全相同，找不到以 `not_found` 失败，不交给 New-VM：否则 New-VM 会接到只差大小写的另一台（可能是 External 交换机），绕开路由 VM。
- 建出 VM 之后一律对 New-VM 返回的对象操作，不再按名字找。
- removeVm、ejectSeed 先用 listVms 核对：同名的 VM 不在 `<VM 根目录>\<名字>` 就以 `exists` 失败。只读 Get-VM 的路径，不碰盘：盘文件不在的 VM 也要删得掉。
- removeSwitch 时交换机上还接着网卡，就以 `exists` 失败，不用 `-Force` 断开别人的 VM。

**建 VM 失败后的收拾**（审查 A1、R2-S-1、R2-F-2、R3-H-3）：mkdir 之后马上定位目录就失败时，还没调 runner，不删任何东西、只记日志。runner 超时等失败时 VM 可能已经建出来。用 listVms 查：没有就删目录；有且路径就是这次的目录就 removeVm，成功才删目录；在别处就不动它、删目录；查不清或 removeVm 失败就保留目录、记日志，调用方之后 removeVm 一次清掉。删目录前同样再定位一次。最后抛出原来的错误。各种情况的完整列表在 review.md 第 2 轮。

**状态归类**：
- Running、Starting、Saving、Pausing、Resuming 归 `running`；
- Off、Stopping、Saved、Paused 归 `stopped`；
- 找不到归 `missing`；
- 其他状态归 `stopped`，并记一行日志。

**关机**：先 `Stop-VM`（正常关机），60 秒内没到 Off 就 `Stop-VM -TurnOff`。

**重启**：关机，再 `Start-VM`。不用 `Restart-VM`，它的强制方式不能先等正常关机。

### 4. ISO9660 写入器

- **结构**：
  - 自己写，只支持本项目要的：一层目录、普通文件、2048 字节扇区；
  - 主卷描述符（卷标 `CIDATA`，ISO9660 第 1 级的 8.3 名字，大写）；
  - Joliet 补充卷描述符（UCS-2 大端，原名，最长 64 个字符）；
  - 卷描述符结束符；
  - 两套路径表和根目录；
  - 文件数据，每个文件连续存放。
- **为什么选 Joliet 不选 Rock Ridge**：Joliet 只是第二棵目录树，比 Rock Ridge 的系统使用区条目简单。Linux 的 iso9660 驱动没有 Rock Ridge 时会用 Joliet 的名字，cloud-init 只要能读出原名。
- **不做的**：El Torito（不需要能启动）、子目录、大于 4 GiB 的文件、多区段文件。
- **测试**：
  - 由测试子代理在测试目录里独立写一个最小读取器，只看规范不看实现，解析卷描述符、路径表和目录记录，读出名字和内容；
  - 另外用端到端测试证明 cloud-init 真的读得出（主机名生效）。
- **备选方案（不用）**：IMAPI2（开发 VM 用过，但它是 COM 接口，只能经 PowerShell 调，没法在 CI 的 Linux job 和单元测试里用）、oscdimg（要装 ADK）。

### 5. 每台 VM 的 seed

**meta-data**：`instance-id: <名字>-<16 位随机十六进制>`，加上 `local-hostname: <名字>`。

**network-config**（v2）：
- 匹配唯一的那张网卡（`match: {driver: hv_netvsc}`，`set-name: eth0`）；
- 静态地址是 VLAN 换算出的 VM 地址 /30；
- 默认路由经网关；
- DNS 是网关。

**user-data**（`#cloud-config`）：
- `write_files`：
  - `/etc/moor/agent.json`（root，0644）；
  - `/etc/moor/ca.crt`（root，0644）；
  - `/etc/moor/agent.token`（`owner: moor:moor`，0600，`defer: true`，等用户和权限都就绪之后再写）；
  - `/var/lib/cloud/seed/nocloud/meta-data`（root，0644）：和 seed 里的 meta-data 一字不差，只有 instance-id 和主机名，没有 token。见下面"弹出 seed 之后的开机"。
- `manage_etc_hosts: false`。
- `bootcmd` 里幂等地在 `/etc/hosts` 写一行 `<网关地址> moor-manager`：先删旧的 moor-manager 行再追加，每次开机都执行，免得被别的工具改掉。

**agent.json 的内容**：
```json
{"managerUrl":"wss://moor-manager:<端口>/agent","ca":"ca.crt","tokenFile":"agent.token","claudePath":"/home/moor/.local/bin/claude"}
```
路径相对 `/etc/moor`。

**中转端的启动**：镜像里的 `moor-agent.service` 有 `After=cloud-final.service network-online.target` 和 `ConditionPathExists=/etc/moor/agent.json`，所以 cloud-init 写完文件才会启动。

**token 的落地**：
- seed ISO 里有 token，只写在 VM 目录；
- `ejectSeed` 先 `Set-VMDvdDrive -Path $null`，再删文件；
- VM 里 `/var/lib/cloud/instance/user-data.txt` 也有 token。按 architecture.md 8.4，VM 里的一切都按"子账号读得到"对待，不额外处理。

**弹出 seed 之后的开机**（2026-12-24 端到端测试"弹出后重启照常连回"发现，读 cloud-init 26.2 源码核实）：
- 镜像的 `datasource_list: [ NoCloud, None ]` 正好是"一项加 None"，ds-identify 遇到这种列表不检查就启用 cloud-init；
- cloud-init 每次开机先看缓存的实例还能不能用：NoCloud 的 `check_instance_id` 只读内核命令行和 `/var/lib/cloud/seed/nocloud{,-net}/meta-data`，不读光驱；
- 读不到 instance-id 就重新找数据源，光驱已经空了，落到 None：当成新实例，按回退配置把 eth0 改成 DHCP，VM 就连不回来了；
- 所以第一次开机时把同一份 meta-data 写到 `/var/lib/cloud/seed/nocloud/`。之后开机 instance-id 对得上，沿用缓存的实例，网络配置、主机名和写好的文件都不变；
- 不选的做法：
  - 写 `/etc/cloud/cloud-init.disabled` 关掉 cloud-init：`cloud-init status` 会报 disabled，看不出第一次开机有没有做完；
  - 系统配置里写 `network: {config: disabled}`：它的优先级高于数据源，seed 的网络配置也会被忽略。

### 6. VLAN 和地址

- VLAN 号 v 换算到地址：子网是 `10.64.0.0` 加 4v 起的 /30，网关是网络地址加 1，VM 是网络地址加 2（vm-network-isolation「按 VLAN 号分配地址」）。
- 4 × 4094 + 3 小于 16384，所以全部 VM 子网都在 `10.64.0.0/18` 里。
- 选 10.64/18，避开 Default Switch 常见的 172.x、192.168.x，也避开常见的家用网段。VM 的流量本来就被禁止去任何 10/8 地址，这个网段只在路由 VM 内部有意义，和宿主机所在的局域网撞了也不影响。
- 每个 VLAN 只放一台 VM：二层上 VM 之间本来就碰不到，三层规则只用管跨 VLAN 的。

### 7. 黄金镜像的两阶段构建

**输入和缓存**

镜像构建的输入：
- Ubuntu ISO：实施时取最新的 24.04 点版本，文件名和 SHA-256 写死在 `image/inputs.ts`，SHA-256 来自 releases.ubuntu.com 的 SHA256SUMS；
- Node 24.24.0 的 `node-v24.24.0-linux-x64.tar.xz`：SHA-256 来自 nodejs.org 的 SHASUMS256.txt，写死；
- `manager/hyperv/autoinstall`、`provision`、`guest` 下的全部文件；
- 中转端包。中转端包的内容是 `git ls-files` 列出的这些文件：`agent/`、`packages/protocol/`、根目录的 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`，并且只取 `src` 和 `package.json`，不带测试，排除 `*.test.ts`。打成 tar，文件按名字排序、时间戳固定，同样的内容得到同样的哈希。
- 构建参数 `generated:build-params`：构建盘大小（`BUILD_DISK_GIB`）和构建器版本号（`IMAGE_BUILDER_VERSION`）。构建步骤里不在上面这些文件中的部分（阶段执行器、导出参数、打包规则）改了，就把版本号加一，三个产物都换文件名。

输入哈希的算法：对每项输入的（名字、SHA-256）按名字排序后再做一次 SHA-256，取前 16 位。

缓存目录：
- 测试用 `.dev/vm-images/`，正式由调用方给；
- 下载的文件放 `downloads/`；
- 产物：
  - `base-<哈希>.vhdx`：第一阶段的产物；
  - `agent-<哈希>.vhdx`：中转端用的黄金镜像；
  - `router-<哈希>.vhdx`：路由镜像；
  - 每个产物旁边有一份 `*.manifest.json`。
- 产物先写临时文件，完成后再改名（踩坑要点：以"文件出现"为信号时先写临时文件再改名），然后设只读。

**第一阶段：装基础系统**
- 建一台临时的构建 VM，第二代，接 Default Switch：构建时可信，直接上网。
- 挂上 Ubuntu ISO 和一张 autoinstall seed（用决策 4 的写入器生成）。
- autoinstall 的内容：
  - 装 `ubuntu-server-minimal`，加上 curl、ca-certificates、xz-utils、tar、python3。nftables、dnsmasq 不在这里装：dnsmasq 装上就会监听所有网卡的 53 端口，只能进路由镜像；
  - 不装 openssh-server；
  - 建用户 moor，免密 sudo，密码锁定；
  - cloud-init 的 `datasource_list: [ NoCloud, None ]`；
  - `shutdown: poweroff`。
- 回答 `Continue with autoinstall?`：
  - 用 WMI `Msvm_Keyboard.TypeKey` 逐键输入（`TypeText` 在 24.04.5 安装器上返回 0 却收不到字母，review.md 第 42 条），每 15 秒输入一次 `yes` 加回车，每次检查返回值；
  - 直到串口出现 late-commands 写出的标记 `MOOR-BUILD stage1-late`，或者满 40 分钟；
  - 这个办法开发 VM 用过；
  - 多余的回车只会在安装进度页上切换日志视图，无害。
- **串口**：构建 VM 的 COM1 接到命名管道 `\\.\pipe\moor-build-<VM 名>`，TS 用 `net.connect` 读取。autoinstall 的 late-commands 和第二阶段的脚本都往 `/dev/ttyS0` 写带 `MOOR-BUILD` 前缀的行。这是唯一的进度和结果通道：宿主机读不了 ext4。
  - Hyper-V 的串口转命名管道会丢字节：客户机一次写约 90 字节的 manifest 行时，中间丢过 4–9 个字节，连行尾的换行也丢过，两次构建都复现（review.md 第 49 条）。所以第二阶段往串口写一律经 `/run/moor-build-serial`（provision.sh 开头写出的 python3 小脚本，/run 是 tmpfs，不进镜像）：每次写 8 字节，`tcdrain` 等发完再写下一块。/run 挂载带 noexec，要用 `python3 /run/moor-build-serial` 运行，外面套 `timeout 20`（R3-I-2：`tcdrain` 没有期限，虚拟串口发不出去时不能一直挂着）；它失败或超时时退回直接写（`printf "\nMOOR-BUILD %s\n"`），provision.sh 和收尾单元都这样。
  - 小脚本和退路都在每条标记前先写一个 `\n`（R3-I-1）：前一行的行尾丢了、或写到一半失败由 echo 重写一整行时，这条标记仍从新行开始。
  - 宿主机按 `\n` 和单独的 `\r` 都切行。`\r` 来自 ttyS0 默认的 ONLCR（把 `\n` 转成 `\r\n`），不是脚本写的。
- **串口断开**（审查 B4、R2-I-1）：VM 重启时管道会断。断开时先看标记有没有已经到了；没有就查状态，Off 或 OffCritical 说明 VM 没写标记就关机了，立即失败，不等阶段期限；还在运行就重连，每次最多连 30 秒，连不上再查状态，直到阶段期限。
- **下载**（审查 B5）：ISO 和 Node 包下载时 60 秒没收到数据就中止，删掉 `.part`。
- **结束**：VM 关机后，摘掉 ISO，留下的系统盘就是 base。

**第二阶段：provisioning**
- 用 base 的差分盘起一台构建 VM，挂一张 provisioning seed。seed 里有：
  - `user-data`，它的 `runcmd` 执行 provisioning 脚本；
  - 已校验过的 Node 包；
  - 中转端包；
  - 要放进镜像的文件。
- **agent 镜像的 provisioning**：
  - 把 Node 解压到 `/usr/local`；
  - `npm install -g pnpm@11.5.2`；
  - 中转端包解压到 `/opt/moor/agent`（属主 root），在里面执行 `pnpm install --prod --frozen-lockfile --filter @moor/agent...`：装的是 Linux 版的依赖；
  - 以 moor 跑官方原生安装脚本 `curl -fsSL https://claude.ai/install.sh | bash`，装到 `/home/moor/.local/bin/claude`，不设 `DISABLE_AUTOUPDATER`；
  - 装 systemd 单元，加 `/etc/profile.d/moor.sh`，把 `/home/moor/.local/bin` 加进 PATH，保证 `bash -lc` 找得到 claude；
  - DNS 不经 systemd-resolved 的 stub（review.md 第 51 条）：drop-in `/etc/systemd/resolved.conf.d/moor.conf` 设 `DNSStubListener=no`，`/etc/resolv.conf` 改成指向 `../run/systemd/resolve/resolv.conf` 的符号链接（resolved 按网络配置写出，里面只有本 VLAN 的网关）。镜像的 nsswitch 是 `hosts: files dns`、没有 libnss-resolve，glibc 就直接问网关。原因：resolved 遇到 UDP 超时会把这台服务器降级成 TCP，而路由 VM 上的 TCP 查询转到宿主机 ICS 不通（ICS 只听 UDP 53），降级后这台 VM 的解析全部失败，直到 resolved 的宽限期过去；glibc 每次查询各自重试 UDP，不留降级状态；
  - 确认没有 sshd；
  - 往串口写清单，内容有 claude 版本、node 版本，标记为 `MOOR-BUILD manifest <json>`；
  - 清理：`apt clean`，删 shell 历史和 journal；
  - 最后用 `systemd-run --no-block` 起一个排在 `cloud-final.service` 之后的临时单元，在里面 `cloud-init clean --logs --machine-id`，成功才往串口写 `MOOR-BUILD done`，失败写 `MOOR-BUILD failed cloud-init clean`，然后关机。provisioning 是在 cloud-final 的 runcmd 里跑的，这时就 clean，cloud-final 结束时还会写状态，可能把 `/var/lib/cloud/instance` 建成真目录（审查 B1）。
- **路由镜像的 provisioning**：
  - 用 apt 装 nftables 和 dnsmasq；
  - 装 `guest/router/` 下的脚本和单元，启用 nftables 和 dnsmasq，dnsmasq 用路由 seed 里的配置，只在 VLAN 一侧服务；
  - 不装 Node、claude 和中转端；
  - 清理和关机同上。

**收尾**
- 宿主机按"合并差分盘"的方式把第二阶段的盘合成一个独立的 VHDX（`Convert-VHD -VHDType Dynamic`），写清单，设只读，删掉构建 VM 和临时文件。
- 构建失败时也删掉构建 VM，保留串口日志，日志位置写进错误信息。

**命名**：构建 VM 叫 `moor-build-<哈希>-<阶段>`，测试里叫 `moor-test-<运行编号>-build-<阶段>`。

**为什么不用 Ubuntu cloud image**：
- 官方只有 qcow2 和 Azure 版的 VHD。qcow2 在 Windows 上没有自带的转换工具；
- Azure 版的 cloud-init 只认 Azure 数据源，NoCloud 起不来，又没法在宿主机上离线改 ext4。

### 8. 网络：Private 交换机、VLAN 和路由 VM

**为什么不选端口 ACL 方案**：架构 6 节的备选方案是 Internal 交换机加端口 ACL。它要在宿主机上建带 IP 的虚拟网卡，还要配 NAT，这些都要管理员权限，而且会改宿主机的网络；ACL 在 Windows 客户端版上的效果也没实测过。路由 VM 方案不用这些。

**网络安装（`installNetwork`）**
- **交换机**：`New-VMSwitch -SwitchType Private -Name <交换机名>`。
- **路由 VM 的网卡**：
  - trunk 网卡：`Set-VMNetworkAdapterVlan -Trunk -AllowedVlanIdList "2-4094" -NativeVlanId 1`，接 Private 交换机；
  - 上行网卡：接上行交换机。
- **网卡命名**：两张网卡都用 TS 生成的固定 MAC（本地管理位置 1），seed 里的 netplan 按 MAC 匹配，命名为 `trunk0`、`uplink0`。
- **路由 VM 的规格**：1 个 CPU、1024 MiB 静态内存，自动启动。
- **路由 VM 的 seed**（`router-config.ts` 生成）：
  - VLAN 批处理文件：用 `ip -batch` 一次建 4093 个子接口 `vl<v>`，并配上网关地址；
  - nftables 规则集，中转端口在生成时写进去；
  - dnsmasq 配置；
  - 网关跟踪脚本的配置。
- **开机建子接口**（审查 B12）：查最后一个子接口 vl4094 在不在，不在就先删掉已有的 vl* 子接口，再用 `ip -batch` 整批重建，建了一半的情况也能重来。
- **改了中转端口**：重建路由 VM（`removeNetwork({ keepSwitch: true })` 再 `installNetwork`），镜像不变。中转端 VM 都接在交换机上，不带 keepSwitch 的 removeNetwork 会失败。
- **删除网络（`removeNetwork`）**（审查 A7、R2-F-3）：不带 keepSwitch 时，先用 checkSwitchFree 查交换机上除路由 VM 外还有没有网卡，有就以 `exists` 失败，什么都不动；通过后删路由 VM，再删交换机。各种情况见 review.md 第 2 轮。

**转发的开关**（审查 B2、B11、R2-I-2、R2-S-3）：规则集不在时（开机早期、关机时 nftables 停了以后）不能转发。
- 转发靠内核默认值在开机时关着，sysctl.d 里不设置 `net.ipv4.ip_forward`：运行中重新应用 sysctl 不会把它关掉。
- `moor-router-up` 在 `nft -f` 加载 seed 的规则集成功后才打开转发；`moor-router.service` 的 ExecStop 关掉转发。
- nftables.service 的 drop-in（`/etc/systemd/system/nftables.service.d/moor.conf`）清空 ExecStop 和 ExecReload：关机时不先清空规则集。
- `moor-router.service` 设 `PartOf=nftables.service`，nftables 重启（比如自动升级）时跟着重新加载规则集；drop-in 里 `Wants=moor-router.service`，nftables 分成 stop、start 两步时 moor-router 也会再起。
- dnsmasq 在约 4093 个子接口上各开 UDP、TCP 监听，超过默认的 fd 软上限 1024，drop-in 设 `LimitNOFILE=16384`（审查 B3）。

**nftables 规则（要点）**
- **prerouting（filter，优先级 raw 之前）**：从 `vl*` 进来的包，`(iifname . ip saddr)` 不在"每个 VLAN 的 VM 地址"集合里就丢弃。这条是防伪造源地址。
- **prerouting（nat）**：`(iifname . ip daddr)` 在"每个 VLAN 的网关地址"集合里，并且是 TCP、目标端口是中转端口，就 DNAT 到 `@host_target`。`host_target` 只放一个元素，是上行默认网关的地址。
- **input**：
  - 默认丢弃；
  - 允许回环；
  - 允许 established 和 related；
  - 从 `vl*` 进来、`(iifname . ip daddr)` 是自己这个 VLAN 的网关地址的 UDP 和 TCP 53 放行；
  - 上行接口只允许 DHCP 回应，其余都不回应。ICMP 也不回应：规格只要求连不上，不回应能让"连不上"一律表现为超时。
- **forward**：
  - 默认丢弃；
  - 允许 established 和 related；
  - 从 `vl*` 到 `uplink0`：
    - 经 DNAT 的连接放行（`ct status dnat`，目标就是 `host_target` 的中转端口）；
    - 目标地址在私有和保留地址集合（10/8、172.16/12、192.168/16、169.254/16、100.64/10）里的丢弃；
    - 目标是 `host_target` 的丢弃；
    - 其余放行。
  - `vl*` 之间的丢弃。
- **postrouting（nat）**：出 `uplink0` 的做 masquerade。

**跟踪上行网关**
- 宿主机重启后 Default Switch 换网段，路由 VM 跟着重新拿到 DHCP 地址。
- 脚本 `moor-router-gateway` 在开机时和每 10 秒（systemd timer）读 `ip -4 route show default dev uplink0`，和 `host_target` 里的元素比较，变了才用一条 `nft` 命令替换。
- 它用 `*.linux.test.ts` 测，PATH 里放假的 `ip` 和 `nft`，它们只记录调用。

**DNS**：dnsmasq 用 `interface=vl*`、`bind-dynamic`、`no-dhcp-interface=`，不对 `uplink0` 服务；上游用 systemd-resolved 从上行 DHCP 拿到的服务器（`resolv-file=/run/systemd/resolve/resolv.conf`）。
- dnsmasq 把 TCP 查询照样用 TCP 转给上游。上行是 Default Switch 时上游是宿主机的 ICS，只听 UDP 53，所以 VLAN 一侧的 TCP 查询连得上、但拿不到回答（2026-12-24 实测，review.md 第 51 条）。规格要求的是 TCP 53 可达，VM 的解析走 UDP（见决策 7 agent 镜像的 DNS），回答超过 512 字节需要改走 TCP 的查询会失败。

**VM 一侧的网卡**：DHCP 防护、路由器防护打开，MAC 地址欺骗关闭（vm-provisioning「建出的 VM 的设置」），防止 VM 冒充路由 VM 或者在 VLAN 里发 DHCP。

**规模**：4093 个 VLAN 子接口的规则都用集合（set）表示，规则条数不随 VM 数增长。开机建子接口用 `ip -batch`，实施时在端到端测试里记一次开机到中转端口可用的耗时。

### 9. 镜像里的服务

**`moor-agent.service`**
- `User=moor`，`WorkingDirectory=/home/moor`，`Environment=HOME=/home/moor`，`PATH` 包含 `/home/moor/.local/bin:/usr/local/bin:/usr/bin:/bin`；
- `ExecStart=/usr/local/bin/node /opt/moor/agent/agent/src/main.ts --config /etc/moor/agent.json`；
- `Restart=always`，`RestartSec=5`，`KillMode=control-group`；
- `After=cloud-final.service network-online.target`，`Wants=network-online.target`，`ConditionPathExists=/etc/moor/agent.json`。
- 不设 `NoNewPrivileges`：claude 和 exec 要用 sudo。
- 这顺带解决 architecture.md 8.3 里"exec 的进程组没人结束"的问题：中转端被杀时 systemd 收拾整个控制组。8.3 那一段由 P2 改，本变更只在 design 里记一笔，不动第 8 节。

**`moor-claude-update.timer` 和 `.service`**
- `OnCalendar=daily`，`RandomizedDelaySec=1h`，`Persistent=true`；
- service 以 moor 运行 `/home/moor/.local/bin/claude update`，`TimeoutStartSec=15min`，失败只记日志。

**其他**
- `/etc/sudoers.d/90-moor`：`moor ALL=(ALL) NOPASSWD:ALL`，权限 0440；
- `passwd -l moor`；
- 不装 sshd，也不留 getty 的自动登录；
- Hyper-V 控制台只有登录提示，进不去。

### 10. 新的测试手段

**测试网关**（`manager/test/hyperv/vm-gateway.ts`）
- 直接用 main 上的 `startGateway` 和 `parseConfig`，配置文件模式；
- 监听 `0.0.0.0` 的端口 0；
- 证书由 `generateCa`、`issueServerCert(ca, ['moor-manager', 'localhost'])` 签；
- 给每台测试 VM 现生成一个 `moor_at_` 格式的假 token，配一个绑定它的使用端 token；
- 测试用 `@moor/client-core` 的客户端连 `/client`，调 `exec` 在 VM 里执行命令。正式 VM 没有 sshd，exec 是唯一的入口。
- 宿主机在 Default Switch 上的地址用 `Get-NetIPAddress -InterfaceAlias 'vEthernet (Default Switch)'` 读，只读。

**资源命名和清理**（`manager/test/hyperv/resources.ts`）
- **命名**：测试建的 VM、交换机、VM 目录都叫 `moor-test-<运行编号>-<标签>`。VM 根目录是 `makeTempDir('hyperv')` 建的临时目录。
- **残留清理**：每个端到端文件开始时清理一次：
  - 列出名字以 `moor-test-` 开头的 VM 和交换机，解析出运行编号；
  - 这个运行编号还有 pid 文件里进程活着的临时目录，就跳过；
  - 否则强制关机、删除；
  - 选哪些资源要删，逻辑写成纯函数，有单元测试。
- **收尾**：结束时删本次运行的全部 VM 和交换机。镜像缓存在 `.dev/vm-images/`，不删。
- **锁**：
  - 保证同一宿主机同一时间只有一组 Hyper-V 端到端测试在跑，几个 worktree 之间也一样。
  - 不能用 `makeTempDir`：它用 mkdtemp，每次得到的目录名都不同，起不到锁的作用。
  - 做法：端到端文件开始时，用 `mkdirSync`（不带 recursive）建固定路径 `<canonicalTmpdir()>/moor-test-hyperv-lock`。
    - 建成功就算拿到锁，往里写 pid 文件，格式和 test-kit 的一样。
    - 返回 EEXIST 时读里面的 pid：进程还在就等（有期限，超时就失败，写明锁被谁占着）；进程不在了，或者没有 pid 文件且目录建出超过 60 秒（建了锁目录、还没写 pid 就崩溃），就打破这个锁再试。
    - 打破之前先拿次级锁 `moor-test-hyperv-lock.break`（同样用 `mkdirSync`），拿到后重读一次 pid 再决定，免得两个进程同时打破、各自以为拿到了锁（审查 C2-T4）。
  - 结束时删掉锁目录。
  - 选锁的逻辑写成纯函数，有单元测试。
  - P2 的端到端测试跑之前查这个目录在不在，在就等。
- **和 P2 的端到端测试不同时跑**：P2 的测试用开发 VM，锁在开发 VM 的 `~/moor-e2e/lock`。tasks 里要求跑之前先 `ssh moor-dev 'flock -n ~/moor-e2e/lock true'`，退出码 0 才开始。

**宿主机前提检查**（`manager/test/hyperv/preflight.ts`，只读）
- 当前用户在 Hyper-V Administrators 组里，或者是管理员；
- Default Switch 存在；
- 防火墙有允许 `process.execPath` 入站的启用规则（`Get-NetFirewallApplicationFilter`）。
- 不满足就让端到端文件在 `beforeAll` 里失败，信息写明缺什么、要用户做什么。测试不改防火墙。

**期限**：e2e 层没有统一的超时，每个用例写明自己的期限：
- 镜像构建：首次 60 分钟，命中缓存几秒；
- 建 VM 到中转端上线：10 分钟；
- 隔离探测：每次 5 秒。

**隔离探测的写法**
- 在 VM 里用 `timeout 5 bash -c 'exec 3<>/dev/tcp/<地址>/<端口>'` 探测，退出码不为 0 算连不上。
- 每个"连不上"的用例都配一个"能连上"的对照，证明探测方法本身是对的：
  - 宿主机自己连测试监听；
  - VM 自己连 `127.0.0.1:8080`；
  - VM 连 moor-manager 的中转端口。

**场景放在哪一层**
- **单元**：
  - `validate`、`vlan`、`iso9660`（加独立读取器）、`seed`、`router-config`；
  - 输入哈希和缓存（用假的下载函数）；
  - 状态归类；
  - 资源清理的选择逻辑；
  - 规则 JSON 和 TS 常量一致。
- **集成**（`*.int.test.ts`，宿主机 Windows）：`powershell.ts` 配回显脚本：参数原样到达、脚本侧再校验、失败的处理、命令行和环境变量里没有 token。
- **Linux**（`*.linux.test.ts`）：路由 VM 的网关跟踪脚本，用假的 `ip`、`nft`。
- **端到端**（`*.e2e.test.ts`）：其余所有要真实 Hyper-V 的场景。

### 11. 跟变更一起改的文档

**`docs/architecture.md`**
- 第 6 节写清这几样：
  - Private 交换机、VLAN 2–4094、10.64.0.0/18 的 /30 换算；
  - 路由 VM 接 Default Switch 上行、DNAT 到宿主机、跟踪网关；
  - DNS 由路由 VM 提供；
  - 防伪造源地址；
  - 端口 ACL 备选不采用，并写明理由；
  - 中转端入口单独监听仍是 P3b 的事。
- 4.4 的"Hyper-V 编排"那一条改成：
  - PowerShell 薄层，参数经 stdin 以 JSON 传入；
  - 黄金镜像由 Ubuntu ISO 两阶段构建；
  - seed 由管理端自己生成；
  - seed 在中转端第一次连上后弹出并删除。
- 只改这两处。第 1 节、第 8 节和其他条目不动（第 8 节由 P2 改）。

**`docs/hyperv.md`（新）**
- 宿主机前提：Hyper-V Administrators、Default Switch、防火墙允许 node 入站、磁盘空间；
- 怎么构建镜像、怎么做网络安装、怎么建和删 VM（给 P3b 和管理员看）；
- 端到端测试怎么跑、怎么清残留。

### 12. 和其他变更的关系

- **P2**：并行开发，不碰对方的规格和代码目录。
  - 本变更不 import P2 新增的模块。
  - P2 改网关的鉴权时保留配置文件模式（共用约定），本变更的端到端测试照常能用。
  - architecture.md 后合回 main 的一方解决冲突。
- **P3b**：
  - 写 `VmProvider` 的适配层：分配 VLAN 号并存进 providerData，调本变更的 `createVm` 等函数；
  - 正式的中转端入口监听在 Default Switch 一侧，端口要和路由 VM 的中转端口一致；
  - 托管 frpc，分开监听两个入口；
  - 升级已建 VM 上的中转端。

## Risks / Trade-offs

- **建 Private 交换机可能要管理员权限**。Hyper-V Administrators 按说有完整的 Hyper-V 权限。
  → 网络安装在 PowerShell 返回权限错误时，以 `permission` 错误码失败，提示以管理员身份跑 `manager/hyperv/install-network-admin.ps1`。这个脚本只建交换机，不做别的。tasks 里写明：遇到这种情况就停下，请用户跑一次。
- **自动回答 `Continue with autoinstall?` 靠虚拟键盘定时输入**，安装器的界面变了可能失效。
  → 串口标记 40 分钟内不出现就失败，并保留串口日志。实施时第一次构建要在 tasks 里记下实际耗时。还不行就停下报告，不改用别的办法：比如改 ISO 的 grub 参数，要能写可启动的 El Torito 镜像，工作量大。
- **第二代 VM 的 COM 口接命名管道、VM 里写 `/dev/ttyS0`，这条通道没在本机实测**。
  → 实施时第一次构建先验证串口有输出。不通就改用 Hyper-V 的 KVP（键值对交换，VM 里写、宿主机经 WMI 读），只改决策 7 的传输方式，规格不变。
- **claude 的原生安装脚本和 npm 依赖来自网络，不固定哈希**（用户决定 claude 自动更新）。
  → 只从官方源取；实际装上的版本写进清单。中转端依赖用 `--frozen-lockfile` 锁住版本，lockfile 里有完整性哈希。
- **新版 claude 可能和 SDK 0.3.330 不兼容**（用户已接受）。
  → 清单里记 claude 版本，P2 的健康上报会显示；SDK 升级靠 P3b。开发 VM 仍固定 2.1.330。
- **差分盘能不能扩容（`Resize-VHD`）没实测**。
  → 端到端测试有"磁盘扩到要的大小"。不行就改成先建一份新的动态盘再复制，或者在第二阶段就把镜像做到大尺寸、建 VM 时只能扩不能缩。改法写进 tasks 的结果，规格不变。
- **4093 个 VLAN 子接口可能拖慢路由 VM 的开机**。
  → 用 `ip -batch` 和集合规则；端到端测试记下开机到可用的耗时，超过 3 分钟就记进审查记录，再看是不是改成按需建子接口（要改规格，先报告用户）。
- **宿主机防火墙**：正式环境由管理员配。
  → 端到端测试只做只读检查，不满足就失败并提示。`docs/hyperv.md` 写明正式环境要放行中转端口，只对 Default Switch 网卡。
- **端到端测试耗时长**：首次构建镜像约 30 到 60 分钟。
  → 镜像按内容哈希缓存，只有构建输入变了才重建；测试 VM 用差分盘，几分钟就能起来。
- **磁盘空间**：base、agent、router 三个镜像加下载的 ISO，大约 10 GB。
  → 写进 `docs/hyperv.md` 的前提。缓存里旧哈希的镜像不自动删，文档里写清理办法。

## Migration Plan

新增的基础设施，不影响已有功能，没有迁移。开发 VM 继续按 `docs/dev-vm.md` 使用，不改它。回退：撤掉本变更的合并提交即可。机器上留下的 `.dev/vm-images/` 和 `moor-test-` 资源按 `docs/hyperv.md` 清理。
