# Hyper-V 基础设施用法

P3a（`openspec/changes/p3a-vm-infra/`）做的 VM 基础设施：黄金镜像、每台 VM 的 seed、Hyper-V 编排、路由 VM 和 VLAN 隔离。代码在 `manager/src/hyperv/`（TS）和 `manager/hyperv/`（PowerShell 和进镜像的文件）。设计见 `docs/architecture.md` 第 6 节和 4.4，细节见 p3a-vm-infra 的 design.md。

## 宿主机前提

- **Hyper-V Administrators**：跑构建、网络安装和建 VM 的用户属于本机的 Hyper-V Administrators 组（或者是管理员）。不需要提权就能用 `Get-VM`、`New-VM`、`New-VMSwitch` 这些命令。如果建 Private 交换机仍然报权限错误，见下文「网络安装」里的 `install-network-admin.ps1`。
- **Default Switch**：Hyper-V 自带的 Default Switch 存在。构建镜像时构建 VM 接它直接上网；路由 VM 的上行网卡也接它。
- **防火墙允许 node 入站**：VM 里的中转端经路由 VM 连宿主机上的管理端中转端口，宿主机防火墙要放行。测试时要有一条启用的入站允许规则，程序是跑测试的那个 `node.exe`（`process.execPath`）；正式环境由管理员放行中转端口，只对 `vEthernet (Default Switch)` 这张网卡生效。测试只做只读检查，不改防火墙。
- **磁盘空间**：约 10 GB。base、agent、router 三个镜像加下载的 Ubuntu ISO 和 Node 包，每台 VM 的差分盘另算（起机后几百 MB，随使用增长）。

## 构建镜像

（第 7 组补）

## 网络安装

（第 8 组补）

## 建 VM、删 VM

（第 8 组补）

## 端到端测试

（第 9 组补）
