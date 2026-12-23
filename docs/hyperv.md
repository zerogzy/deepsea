# Hyper-V 基础设施用法

P3a（`openspec/changes/p3a-vm-infra/`）做的 VM 基础设施：黄金镜像、每台 VM 的 seed、Hyper-V 编排、路由 VM 和 VLAN 隔离。代码在 `manager/src/hyperv/`（TS）和 `manager/hyperv/`（PowerShell 和进镜像的文件）。设计见 `docs/architecture.md` 第 6 节和 4.4，细节见 p3a-vm-infra 的 design.md。

## 宿主机前提

- **Hyper-V Administrators**：跑构建、网络安装和建 VM 的用户属于本机的 Hyper-V Administrators 组（或者是管理员）。不需要提权就能用 `Get-VM`、`New-VM`、`New-VMSwitch` 这些命令。如果建 Private 交换机仍然报权限错误，见下文「网络安装」里的 `install-network-admin.ps1`。
- **Default Switch**：Hyper-V 自带的 Default Switch 存在。构建镜像时构建 VM 接它直接上网；路由 VM 的上行网卡也接它。
- **防火墙允许 node 入站**：VM 里的中转端经路由 VM 连宿主机上的管理端中转端口，宿主机防火墙要放行。测试时要有一条启用的入站允许规则，程序是跑测试的那个 `node.exe`（`process.execPath`）；正式环境由管理员放行中转端口，只对 `vEthernet (Default Switch)` 这张网卡生效。测试只做只读检查，不改防火墙。
- **磁盘空间**：约 10 GB。base、agent、router 三个镜像加下载的 Ubuntu ISO 和 Node 包，每台 VM 的差分盘另算（起机后几百 MB，随使用增长）。

## 构建镜像

```
node manager/src/hyperv/cli.ts build-images --cache <缓存目录>
```

测试用的缓存目录是 `.dev/vm-images/`。命令以普通用户身份运行即可，要求在 Hyper-V Administrators 组里。成功时输出各产物的路径；失败时以非 0 退出，错误信息里有串口日志的位置。命令行入口在第 8 组补齐；代码里直接调 `manager/src/hyperv/image/build.ts` 的 `buildImages({ cacheDir })`。

**产出**（都在缓存目录下）

| 文件 | 内容 |
|---|---|
| `downloads/ubuntu-24.04.5-live-server-amd64.iso`、`downloads/node-v24.24.0-linux-x64.tar.xz` | 下载的安装介质和 Node 包，哈希写死在 `manager/src/hyperv/image/inputs.ts` |
| `base-<哈希>.vhdx` | 第一阶段：Ubuntu Server 最小安装，用户 moor（免密 sudo、密码锁定），没有 sshd |
| `agent-<哈希>.vhdx` | 中转端的黄金镜像：Node、中转端（`/opt/moor/agent`）、moor 用户原生安装的 claude、`moor-agent` 服务、每天一次的 `claude update` |
| `router-<哈希>.vhdx` | 路由镜像：nftables、dnsmasq、`moor-router` 服务和网关跟踪 |
| `<产物>.manifest.json` | 清单：输入哈希、每项输入、Ubuntu ISO 的文件名，agent 镜像另有 claude 和 Node 的版本 |
| `logs/<产物>.serial.log` | 构建 VM 的串口输出，构建失败时看它 |

产物和清单都是只读的。哈希是对构建输入（ISO 和 Node 包的 SHA-256、`manager/hyperv/autoinstall`、`provision`、`guest` 下的文件、中转端包）算的，输入不变时再跑一次直接返回已有的产物，不下载、不启动构建 VM。任何一项输入变了就出一个新文件名，旧的产物留着不动。

**过程**
- 下载的文件先写 `.part`，SHA-256 对得上才改名；缓存里的文件哈希不对就删掉重下。哈希不对时构建失败，不启动构建 VM。
- 构建 VM 叫 `moor-build-<哈希>-<阶段>`，接 Default Switch 上网，COM1 接命名管道 `\\.\pipe\moor-build-<VM 名>`。宿主机读不了 ext4，进度和结果都经串口上带 `MOOR-BUILD ` 前缀的行回报。
- 第一阶段挂 Ubuntu ISO 和 autoinstall seed。开机 60 秒后起每 15 秒经虚拟键盘输入一次 `yes` 回答 `Continue with autoinstall?`，40 分钟内没装完就失败。首次构建大约 30 到 60 分钟，大部分时间花在第一阶段。
- 第二阶段以 base 为父盘建差分盘，挂 provisioning seed，脚本做完后关机。宿主机用 `Convert-VHD` 把差分盘合成独立的动态盘。
- 不论成败，构建 VM 和工作目录 `work/` 都会删掉。如果删除失败（例如进程被强行结束），按下面"清理"一节手动删 `moor-build-` 开头的 VM。

**清理**：缓存里旧哈希的产物不会自动删。确认没有 VM 还在用它作父盘后（`Get-VM | Get-VMHardDiskDrive | Get-VHD` 看 `ParentPath`），先去掉只读属性再删：`attrib -r <文件>`，然后删除产物和它的清单。

## 网络安装

（第 8 组补）

## 建 VM、删 VM

（第 8 组补）

## 端到端测试

（第 9 组补）
