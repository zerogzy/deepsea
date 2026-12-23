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

测试用的缓存目录是 `.dev/vm-images/`。命令以普通用户身份运行即可，要求在 Hyper-V Administrators 组里。成功时输出一行 JSON，是各产物的路径；失败时以非 0 退出，错误信息里有串口日志的位置。`--kinds agent` 或 `--kinds router` 只要其中一种（base 总是按需构建）。代码里调 `manager/src/hyperv/image/build.ts` 的 `buildImages({ cacheDir })`。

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

## 命令行入口

`node manager/src/hyperv/cli.ts <命令> [选项]`，给管理员和 P3b 用，命令和 `manager/src/hyperv/vms.ts` 的 API 一一对应。

- 成功退出 0。`state` 只输出 `running`、`stopped`、`missing` 之一，其余命令输出一行 JSON。
- 用法错误退出 2。
- 操作失败退出 1，stderr 一行 `error: <信息>`。信息里有操作名和错误码（`bad_param`、`exists`、`not_found`、`permission`、`hyperv`、`timeout`），不含参数的值。

每个操作经 `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File manager/hyperv/runner.ps1` 执行，参数以 JSON 经 stdin 传入。runner 按 `manager/hyperv/rules.json` 再校验一次，才加载 `MoorHyperV.psm1`。`rules.json` 由 `node manager/src/hyperv/write-rules.ts` 从 `validate.ts` 生成，改了规则要重新生成，有单元测试核对两边一致。

## 网络安装

```
node manager/src/hyperv/cli.ts install-network --switch <交换机名> --router <路由 VM 名> --router-image <router-哈希.vhdx> --vm-root <VM 根目录> --relay-port <中转端口> [--uplink "Default Switch"]
node manager/src/hyperv/cli.ts remove-network --switch <交换机名> --router <路由 VM 名> --vm-root <VM 根目录> [--keep-switch]
```

- `install-network` 先看交换机：
  - 不存在就建一个 Private 交换机；
  - 已经存在并且是 Private 的，直接用；
  - 存在但不是 Private 的，以 `exists` 失败。
- 然后用路由镜像建路由 VM：1 个 CPU、1024 MiB，自动启动。trunk 网卡接这个交换机，放行 VLAN 2–4094；上行网卡接 `--uplink`。两张网卡的 MAC 由路由 VM 名算出，每次都一样。中转端口写进路由 VM 自己的 seed，改端口就先 `remove-network` 再 `install-network`，镜像不用重建。
- 宿主机的网卡、IP 设置和 NAT 都不改，Private 交换机没有宿主机网卡。
- **没有权限建交换机**：错误码是 `permission`，信息里写明要跑哪个脚本。以管理员身份打开 PowerShell，跑一次：

  ```
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File manager\hyperv\install-network-admin.ps1 -SwitchName <交换机名>
  ```

  这个脚本只建 Private 交换机（已经有了就不动）。之后以普通用户身份再跑 `install-network`，就会用这个交换机。端到端测试用的交换机名是 `moor-test-shared-sw`，也是脚本的默认值。
- `remove-network` 删路由 VM 和它的目录，再删交换机。`--keep-switch` 时留下交换机（用户建的共用交换机）。都不存在算成功。

## 建 VM、删 VM

```
node manager/src/hyperv/cli.ts create-vm --name <名字> --cpus <n> --memory-mib <n> --disk-gib <n> --vlan <2-4094> \
  --manager-url wss://moor-manager:<端口>/agent --ca <CA 证书 PEM 文件> --switch <交换机名> --base-image <agent-哈希.vhdx> --vm-root <VM 根目录> < token 文件
node manager/src/hyperv/cli.ts remove-vm --name <名字> --vm-root <VM 根目录>
node manager/src/hyperv/cli.ts state --name <名字>
```

- **token 只从 stdin 读**（去掉结尾的换行），命令行上出现 `--token` 一律拒绝：命令行别的进程看得见。token 只写进 VM 目录里的 seed ISO，不交给 PowerShell，不进日志和错误信息。
- `create-vm` 先校验全部参数，不合格就以 `bad_param` 失败，指出是哪个参数，这时什么都还没做。名字 1–63 位，只能是小写字母、数字和 `-`，不以 `-` 开头。内存是 1024 以上的偶数 MiB；磁盘不能小于黄金镜像的虚拟大小。
- 建 VM 时先建 `<VM 根目录>\<名字>\`（已存在就以 `exists` 失败），再写 `seed.iso`，然后建第二代 VM 并开机：
  - 安全启动，模板 MicrosoftUEFICertificateAuthority；
  - 静态内存，关闭检查点，宿主机开机时自动启动；
  - 系统盘是以黄金镜像为父盘的差分盘，扩到 `--disk-gib`；
  - 网卡是 access 模式的 VLAN，打开 DHCP 防护和路由器防护，关闭 MAC 地址欺骗；
  - 地址由 VLAN 号算出：VM 是 `10.64.0.0` 加 4v 再加 2，网关和 `moor-manager` 是加 1。
  建 VM 失败时删掉这个目录。成功时输出 VM 目录和地址。
- 弹出 seed（`ejectSeed`）：清空 DVD 驱动器，再删 `seed.iso`。VM 不用关机，弹出后重启照常连回。这一步还没有单独的命令，P3b 直接调 API。
- `remove-vm` 依次强制关机、删 VM、删 `<VM 根目录>\<名字>\` 整个目录，黄金镜像不动。删除前对 VM 根目录和 VM 目录都做 realpath，VM 目录必须正好是 `<VM 根目录>\<名字>`，而且本身不能是符号链接或目录联接，否则以 `bad_param`（参数 `vmRoot`）拒绝，什么都不删。VM 和目录都不存在算成功。
- `state` 把 Hyper-V 的状态归成三种：
  - Running、Starting、Saving、Pausing、Resuming 是 `running`；
  - Off、Stopping、Saved、Paused 是 `stopped`；
  - 不认识的状态也算 `stopped`；
  - 找不到 VM 是 `missing`。

## 端到端测试

（第 9 组补）
