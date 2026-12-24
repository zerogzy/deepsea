# Proposal

## Why

到 P1c 为止，中转端只在一台手工装的开发 VM 里跑过：开着 sshd，凭据手工拷进去，接在 Default Switch 上，能访问宿主机和局域网。正式的 VM 要做到这几点：
- 由管理端按需批量建出来，自动起机；
- 中转端用注入的独立凭据连回管理端；
- 不开入站端口；
- VM 之间、VM 和内网之间网络隔离。

P3a 先把这套 VM 基础设施做出来，不依赖 P2 的代码，和 P2 并行开发；P3b 再把它接进 P2 的 VM 状态机。

## What Changes

- **黄金镜像**：
  - 从固定版本的 Ubuntu Server 24.04 官方 ISO 无人值守安装，下载后校验 SHA-256；
  - 镜像里装：Node 24.24.0、以 moor 用户原生安装的 claude（保留自动更新，另有每天跑一次 `claude update` 的 systemd timer 兜底）、python3、curl；
  - 中转端作为 systemd 服务 `moor-agent` 运行；
  - 不装 sshd，moor 用户密码锁定、免密 sudo，cloud-init 只开 NoCloud；
  - 镜像按构建输入的内容哈希命名和缓存，建好后设为只读。
- **seed ISO**：
  - 用 TS 自己写 ISO9660 写入器（卷标 `cidata`），不依赖 oscdimg 或 IMAPI；
  - 每台 VM 的 seed 里有：主机名、中转端配置、CA 证书、接入凭据、`/etc/hosts` 里 `moor-manager` 一行、按 VLAN 号算出的静态网络配置。
- **Hyper-V 编排**：
  - PowerShell 模块加 TS 封装（`manager/src/hyperv/`），能建 VM、开机、关机、重启、删除、弹出 seed、查状态，另有一次性的网络安装（建 Private 交换机和路由 VM）；
  - 参数经 stdin 以 JSON 交给 PowerShell，不拼命令字符串；
  - 计算和校验都在 TS 里，PowerShell 只是调 Hyper-V cmdlet 的薄层；
  - VLAN 号由调用方给，P3b 负责分配。
- **网络隔离**：
  - 所有 VM 接一个 Private 交换机，每台 VM 一个 VLAN（access 模式），接入 2–4094，最多 4093 台；
  - 一台路由 VM 接 trunk，上行接 Default Switch，不用管理员权限、不改宿主机网络；
  - 路由 VM 做 NAT 出网和 DNS 转发；只放行到管理端中转端口的流量（DNAT 到宿主机，宿主机地址变了跟着变），拒绝内网地址、宿主机的其他端口和 VM 之间的流量，丢弃伪造源地址的包；
  - 路由 VM 也不开任何管理入口。
- **测试**：
  - 新的端到端测试：真实 Hyper-V，建路由 VM 和两台 VM，中转端用注入的凭据连回测试网关，从 VM 里实际去连内网和其他 VM、必须连不通，`claude update` 不用交互能跑完，弹出 seed 和删除 VM 后文件都没了；
  - 测试资源一律 `moor-test-<运行编号>-` 前缀，测完清理，残留只清已没有存活进程的那次运行留下的。
- **文档**：
  - 改 `docs/architecture.md` 第 6 节和 4.4 里"Hyper-V 编排"那一条；
  - 新增 `docs/hyperv.md`，写构建镜像、网络安装、测试前提的用法。

## Capabilities

### New Capabilities
- `vm-image`：黄金镜像怎么构建、里面有什么、怎么缓存。包括中转端服务、claude 自动更新，以及 moor 用户和登录方式。
- `vm-provisioning`：
  - 按参数建 VM 及其设置，seed 的内容和格式；
  - 开机、关机、重启、查状态、弹出 seed、删除；
  - 参数怎么传给 PowerShell，凭据不进命令行和日志。
- `vm-network-isolation`：
  - 网络安装：Private 交换机和路由 VM；
  - 按 VLAN 号给 VM 分配地址；
  - VM 能连什么：管理端的中转端口、外网、DNS；
  - VM 连不到什么：内网、宿主机的其他端口、其他 VM、路由 VM 的其他端口；
  - 防伪造源地址。

### Modified Capabilities
（无。P3a 不改已有的规格。）

## Impact

- **新代码**：
  - `manager/src/hyperv/`：TS 封装、seed 生成、ISO9660 写入器、路由配置生成、镜像构建编排；
  - `manager/hyperv/`：PowerShell 模块、autoinstall 和 provisioning 模板、路由 VM 和 VM 里用的脚本与 systemd 单元；
  - `manager/test/`：本变更的场景测试和端到端测试辅助。
- **不改的**：
  - 中转端代码和它的配置格式。seed 照 main 上 `agent/src/config.ts` 的格式写 `/etc/moor/agent.json`。
  - 网关代码。端到端测试直接用 main 上网关的配置文件模式。
- **不碰的**：P2 新增的模块、已有的规格，以及 `packages/test-kit` 的共用文件（端到端辅助放在本变更自己的目录里，免得和并行的 P2 冲突）。
- **外部依赖**：
  - 构建时下载 Ubuntu Server ISO 和 Node 二进制包（都校验哈希），还有 claude 的官方安装脚本和 npm 上的依赖（来自官方源，不固定哈希：claude 要自动更新）；
  - 运行时只用 Windows 自带的 PowerShell 和 Hyper-V 模块。
- **宿主机前提**：
  - 用户属于 Hyper-V Administrators；
  - 防火墙允许 node 入站（端到端测试只检查，不改）。
  - 如果建 Private 交换机需要提权，要请用户以管理员身份跑一次安装脚本。
- **和其他变更的关系**：
  - 和 P2 并行，规格、代码目录都不重叠；
  - architecture.md 各改各的段落，后合回 main 的那个解决冲突。
  - P3b 负责把 P2 的 `VmProvider` 接到本变更的模块上，并负责分配 VLAN 号、托管 frpc、分开监听两个入口，以及升级已建 VM 上的中转端。
