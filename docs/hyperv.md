# Hyper-V 基础设施用法

P3a（`openspec/changes/p3a-vm-infra/`）做的 VM 基础设施：黄金镜像、每台 VM 的 seed、Hyper-V 编排、路由 VM 和 VLAN 隔离。代码在 `manager/src/hyperv/`（TS）和 `manager/hyperv/`（PowerShell 和进镜像的文件）。设计见 `docs/architecture.md` 第 6 节和 4.4，细节见 p3a-vm-infra 的 design.md。

## 宿主机前提

- **Hyper-V Administrators**：跑构建、网络安装和建 VM 的用户属于本机的 Hyper-V Administrators 组（或者是管理员）。不需要提权就能用 `Get-VM`、`New-VM`、`New-VMSwitch` 这些命令。如果建 Private 交换机仍然报权限错误，见下文「网络安装」里的 `install-network-admin.ps1`。
- **Default Switch**：Hyper-V 自带的 Default Switch 存在。构建镜像时构建 VM 接它直接上网；路由 VM 的上行网卡也接它。
- **防火墙允许 node 入站**：VM 里的中转端经路由 VM 连宿主机上的管理端中转端口，宿主机防火墙要放行。测试时要有一条启用的入站允许规则，程序是跑测试的那个 `node.exe`（`process.execPath` 解开目录联接后的真实路径，见下文「端到端测试」）；正式环境由管理员放行中转端口，只对 `vEthernet (Default Switch)` 这张网卡生效。测试只做只读检查，不改防火墙。
- **磁盘空间**：约 20 GB。base、agent、router 三个镜像各约 5 GB（动态盘的文件大小，2026-12-24 实测 4.6–5.7 GB），下载的 Ubuntu ISO 约 3.8 GB，Node 包几十 MB；构建时 `work/` 里另要约 6 GB 的临时空间。输入变了会生成新文件名的产物，旧的不自动删，确认没有 VM 用它做父盘后可以手动删。每台 VM 的差分盘另算（起机后几百 MB，随使用增长）。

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
- 然后用路由镜像建路由 VM：1 个 CPU、1024 MiB，自动启动。trunk 网卡接这个交换机，放行 VLAN 2–4094；上行网卡接 `--uplink`，写法要和交换机名完全一致（`"default switch"` 这样只差大小写的以 `exists` 失败）。两张网卡的 MAC 由路由 VM 名算出，每次都一样。中转端口写进路由 VM 自己的 seed，改端口就先 `remove-network --keep-switch` 再 `install-network`，中转端 VM 留在交换机上，镜像不用重建。
- 宿主机的网卡、IP 设置和 NAT 都不改，Private 交换机没有宿主机网卡。
- **没有权限建交换机**：错误码是 `permission`，信息里写明要跑哪个脚本。以管理员身份打开 PowerShell，跑一次：

  ```
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File manager\hyperv\install-network-admin.ps1 -SwitchName <交换机名>
  ```

  这个脚本只建 Private 交换机（已经有了就不动）。之后以普通用户身份再跑 `install-network`，就会用这个交换机。端到端测试用的交换机名是 `moor-test-shared-sw`，也是脚本的默认值。
- `remove-network` 删路由 VM 和它的目录，再删交换机。`--keep-switch` 时留下交换机（用户建的共用交换机）。都不存在算成功。
- 交换机上还接着别的 VM 的网卡时，删交换机以 `exists` 失败，交换机和网卡都不动（不会把中转端 VM 悄悄断网）。不带 `--keep-switch` 的 `remove-network` 在删路由 VM 之前就先查这一点：除了路由 VM 还有别的 VM 接着，就以 `exists` 失败，路由 VM 也不删。所以要整个拆掉网络，先 `remove-vm` 删掉这个网络里的中转端 VM，再 `remove-network`。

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
  建 VM 失败时收拾这个目录。失败是超时或 Hyper-V 出错时，VM 可能已经建出来了：先查同名 VM，它的目录正是这次的 `<VM 根目录>\<名字>` 才把它删掉，在别处的不动。查不清（同名的不止一台、查询本身失败）或者删 VM 失败时，目录留着、记一行日志：这时再 `remove-vm` 一次，就能把 VM 和目录一起清掉。删目录之前会再定位一次，VM 根目录在这期间被换成指向别处的联接就不删。目录删不掉（被 VM 的文件占着）只记日志。报出的总是建 VM 本身的错误。成功时输出 VM 目录和地址。
- 弹出 seed（`ejectSeed`）：清空 DVD 驱动器，再删 `seed.iso`。VM 不用关机，弹出后重启照常连回。这一步还没有单独的命令，P3b 直接调 API。
- `remove-vm` 依次强制关机、删 VM、删 `<VM 根目录>\<名字>\` 整个目录，黄金镜像不动。删除前对 VM 根目录和 VM 目录都做 realpath，VM 目录必须正好是 `<VM 根目录>\<名字>`，而且本身不能是符号链接或目录联接，否则以 `bad_param`（参数 `vmRoot`）拒绝，什么都不删。VM 和目录都不存在算成功。
- Hyper-V 允许重名，VM 和交换机都是。按名字找到不止一台 VM 时，删除、弹出 seed、开关机、查状态都以 `exists` 失败，哪台都不动；建 VM 时已有只差大小写的 VM 也算已存在。同名的交换机不止一台时，查、建、删交换机和在它上面建 VM 都以 `exists` 失败。Hyper-V 按名字接交换机时不分大小写，所以交换机名也不分大小写比较：已有一台只差大小写的交换机（比如自己建的 External 交换机 `MOOR-SW`）时，同样以 `exists` 失败，免得中转端 VM 被接到那台上；要接的交换机不存在时，建 VM 以 `not_found` 失败。删除和弹出 seed 之前还核对按名字找到的 VM 就在 `<VM 根目录>\<名字>`，在别处就以 `exists` 失败，什么都不动；这一步只读 VM 的路径，不碰盘，盘文件已经不在的 VM 也删得掉。
- `state` 把 Hyper-V 的状态归成三种：
  - Running、Starting、Saving、Pausing、Resuming 是 `running`；
  - Off、Stopping、Saved、Paused 是 `stopped`；
  - 不认识的状态也算 `stopped`；
  - 找不到 VM 是 `missing`。

## 端到端测试

端到端测试在宿主机上跑真实的 Hyper-V，文件是 `manager/test/scenarios/` 下的 `vm-image/image.e2e.test.ts`、`vm-provisioning/provisioning.e2e.test.ts`、`vm-network-isolation/isolation.e2e.test.ts`。辅助代码在 `manager/test/hyperv/`。

**跑之前**

1. 先检查宿主机前提（只读）：

   ```
   node manager/test/hyperv/preflight.ts
   ```

   输出 `preflight ok` 才往下走。不通过时会列出缺什么、要怎么处理。测试不改防火墙。防火墙规则按 `node.exe` 的真实路径匹配：用 nvm 这类工具时，`process.execPath` 是目录联接里的路径（例如 `C:\nvm4w\nodejs\node.exe`），preflight 会先解开联接再查，所以规则要写联接指向的那个 `node.exe`。换了 Node 版本，就要给新版本的 `node.exe` 加规则。
2. P2 的端到端测试用开发 VM。两边不同时跑：`ssh moor-dev 'flock -n ~/moor-e2e/lock true'` 的退出码为 0 才开始。

**怎么跑**

```
MOOR_E2E=1 pnpm test:e2e manager/test/scenarios/vm-image manager/test/scenarios/vm-provisioning manager/test/scenarios/vm-network-isolation
```

- 只跑这三个目录，不跑 P0–P1 的端到端测试，那些会耗订阅额度。
- 第一次要构建镜像，约 30 到 60 分钟。之后命中 `.dev/vm-images/` 里的缓存，只要几秒。镜像缓存测试不会删。

**锁**

- 同一台宿主机同一时间只跑一组 Hyper-V 端到端测试，几个 worktree 之间也一样。
- 锁是目录 `<临时目录>\moor-test-hyperv-lock`，里面的 `moor-test.pid` 写着持有锁的进程号。
- 端到端文件开始时建这个目录：
  - 目录已存在、进程还在：等，最多 30 分钟，超时就失败，信息写明锁被哪个进程占着；
  - 进程已经不在：删掉旧锁再拿。
- 结束时删掉锁目录。

**资源和残留**

- 测试建的 VM、交换机和 VM 目录都叫 `moor-test-<运行编号>-<标签>`，VM 目录放在 `moor-test-` 前缀的临时目录里。
- 每个端到端文件开始时清理残留：
  - 列出名字以 `moor-test-` 开头的 VM 和交换机；
  - 运行编号还有活进程的跳过（临时目录里有 `moor-test.pid` 且进程还在），其余的强制关机后删除；
  - `moor-test-shared-sw`（用 `install-network-admin.ps1` 建的共用交换机）不删。
- 结束时删本次运行建的全部 VM 和交换机。

测试中途被强行结束、又不想等下一次运行来清理时，手动清：

```powershell
Get-VM | Where-Object { $_.Name -like 'moor-test-*' } | Stop-VM -TurnOff -Force
Get-VM | Where-Object { $_.Name -like 'moor-test-*' } | Remove-VM -Force
Get-VMSwitch | Where-Object { $_.Name -like 'moor-test-*' -and $_.Name -ne 'moor-test-shared-sw' } | Remove-VMSwitch -Force
```

- VM 目录在临时目录下，名字以 `moor-test-` 开头，可以直接删掉。
- 确认没有测试在跑之后，再删 `moor-test-hyperv-lock`。
