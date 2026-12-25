# vm-provisioning Specification

## Purpose

规定管理端怎样在 Hyper-V 上按参数建出 DeepSea 的 VM，怎样把主机名、网络、中转端配置和接入凭据经 seed 注入进去，以及开机、关机、重启、查状态、弹出 seed、删除这些操作的结果。参数一律以结构化数据交给 PowerShell，凭据不进命令行和日志。

## Requirements

### Requirement: 建 VM 的参数先校验

建 VM SHALL 先在调用任何 Hyper-V 命令之前校验参数，不合格就以参数错误失败，错误信息写明是哪个参数，不回显 token。参数和规则：
- 名字：`^[a-z0-9][a-z0-9-]{0,62}$`；
- CPU：1 到 64 的整数；
- 内存：1024 以上的整数，单位 MiB；
- 磁盘：不小于黄金镜像的虚拟大小，单位 GiB；
- VLAN 号：2 到 4094 的整数；
- managerUrl：`wss://deepsea-manager:<端口>/agent`；
- CA：PEM 证书；
- token：`^[A-Za-z0-9_-]{1,512}$`；
- 黄金镜像、VM 根目录：已存在的绝对路径。

#### Scenario: 名字里带 PowerShell 特殊字符
- **WHEN** 用名字 `x'; Remove-VM -Name * -Force; '` 建 VM
- **THEN** 以参数错误失败，错误信息指出是名字；没有启动任何 PowerShell 进程，已有的 VM 一台不少

#### Scenario: VLAN 号越界
- **WHEN** 用 VLAN 号 1 或 4095 建 VM
- **THEN** 以参数错误失败，错误信息指出是 VLAN 号

#### Scenario: 错误信息不回显 token
- **WHEN** 用含空白的 token 建 VM
- **THEN** 以参数错误失败，错误信息里没有 token 的任何部分

#### Scenario: token 里有范围之外的字符
- **WHEN** 用含 U+0085、含 `:`、含 `#` 或含中文的 token 建 VM
- **THEN** 每一种都以参数错误失败，错误信息指出是 token，里面没有 token 的任何部分；没有写出 seed

#### Scenario: 管理端签发的接入凭据合规
- **WHEN** 用 `deepsea_at_` 加 43 个 base64url 字符的 token 建 VM
- **THEN** 参数校验通过

### Requirement: 参数经结构化数据传给 PowerShell

TS 封装 SHALL 以固定的脚本路径启动 PowerShell（不用 `-Command` 拼接字符串），把操作名和全部参数编成一个 JSON，经 stdin 交给它。脚本 SHALL 再按同样的规则校验一遍参数，把结果以一行 JSON 写到 stdout。参数原样当作数据，MUST NOT 被当作 PowerShell 代码执行。

#### Scenario: 参数里的特殊字符原样到达
- **WHEN** 用一个只回显收到的参数的测试脚本，传入含 `'`、`"`、`;`、`$()`、`` ` ``、换行和中文的字符串
- **THEN** 回显的值和传入的逐字节相同，没有执行任何额外的命令

#### Scenario: 脚本侧再校验一次
- **WHEN** 绕过 TS 的校验，直接把名字为 `a;b` 的 JSON 交给 PowerShell 脚本
- **THEN** 脚本以参数错误失败，stdout 的 JSON 里写明是名字，没有调用任何 Hyper-V 命令

#### Scenario: PowerShell 失败
- **WHEN** PowerShell 以非 0 退出，或者 stdout 不是一行合法 JSON
- **THEN** TS 封装以错误失败，错误里有操作名和退出码，不含 stdin 的内容

### Requirement: 凭据不进命令行和日志

接入 token SHALL 只经 stdin 和 seed ISO 交给 VM。它 MUST NOT 出现在任何进程的命令行、环境变量、日志、错误信息和 seed 以外的文件里。

#### Scenario: 建 VM 时的命令行
- **WHEN** 建 VM 期间记录 TS 封装启动的每个进程的命令行和环境变量
- **THEN** 里面都没有 token

#### Scenario: 失败时的错误和日志
- **WHEN** 建 VM 在写完 seed 之后的某一步失败
- **THEN** 返回的错误和写出的日志里都没有 token

### Requirement: 建出的 VM 的设置

建 VM SHALL 建出一台第二代 VM，并开机。设置如下：
- 安全启动打开，模板为 MicrosoftUEFICertificateAuthority；
- 静态内存，大小和 CPU 数按参数；
- 关闭检查点；
- 宿主机开机时自动启动；
- 系统盘是以黄金镜像为父盘的差分盘，扩到参数给的大小；
- 网卡接给定的交换机，VLAN 为 access 模式、VLAN 号按参数，打开 DHCP 防护和路由器防护，关闭 MAC 地址欺骗；
- seed ISO 挂在 DVD 驱动器上。

VM 的文件都在 `<VM 根目录>/<名字>/` 下。

#### Scenario: VM 的设置
- **WHEN** 用 CPU 2、内存 2048 MiB、VLAN 号 100 建一台 VM，读回它的 Hyper-V 设置
- **THEN**
  - 代次为 2，安全启动模板为 MicrosoftUEFICertificateAuthority；
  - 动态内存关闭，启动内存 2048 MiB，处理器数 2；
  - 检查点类型为 Disabled；
  - 自动启动动作为 Start；
  - 网卡的 VLAN 是 access 模式、VLAN 号 100，DhcpGuard 和 RouterGuard 为 On，MacAddressSpoofing 为 Off；
  - 系统盘的父盘是黄金镜像；
  - VM 的状态是 Running。

#### Scenario: 磁盘扩到要的大小
- **WHEN** 用磁盘 40 GiB 建 VM，中转端连上后经 exec 执行 `df -B1G --output=size /`
- **THEN** 根文件系统的大小在 37 GiB 以上

#### Scenario: 同名的 VM 已存在
- **WHEN** 用一个已有 VM 的名字再建一次
- **THEN** 以错误失败，已有的 VM 和它的文件不变

### Requirement: seed 的格式

seed SHALL 是卷标为 `cidata` 的 ISO9660 镜像，带能表示 `user-data`、`meta-data`、`network-config` 这些长文件名的扩展，Linux 和 cloud-init 能直接读出原名和原内容。它由管理端自己生成，不依赖外部工具。

#### Scenario: 读回文件名和内容
- **WHEN** 生成一个含 `user-data`、`meta-data`、`network-config` 三个文件的 seed，用测试里独立写的读取器解析
- **THEN** 卷标是 `CIDATA`（按 ISO9660 的写法）；三个文件名原样读出；内容和写入的逐字节相同

#### Scenario: 几 MB 的文件
- **WHEN** 生成一个含 30 MiB 文件的镜像（构建镜像时放 Node 包和中转端包要用）
- **THEN** 读取器读出的内容和写入的逐字节相同

#### Scenario: cloud-init 认得它
- **WHEN** 用生成的 seed 起一台 VM
- **THEN** VM 的主机名等于 seed 里给的主机名

### Requirement: seed 的内容

每台 VM 的 seed SHALL 包含以下内容：
- 主机名；
- `/etc/deepsea/agent.json`：格式照中转端配置，`managerUrl`、`ca`、`tokenFile`、`claudePath` 为 `/home/deepsea/.local/bin/claude`；
- `/etc/deepsea/ca.crt`；
- `/etc/deepsea/agent.token`：属主 deepsea，权限 0600；
- `/etc/hosts` 里一行，把 `deepsea-manager` 指到本 VLAN 的网关地址；
- 静态网络配置：地址、网关、DNS 都按 VLAN 号算出（见 vm-network-isolation）。

#### Scenario: 生成的 seed
- **WHEN** 用 VLAN 号 100、端口 8443 生成 seed，解析其中的 cloud-init 文件
- **THEN**
  - `agent.json` 的 `managerUrl` 是 `wss://deepsea-manager:8443/agent`，`claudePath` 是 `/home/deepsea/.local/bin/claude`；
  - token 文件的属主是 `deepsea:deepsea`，权限是 `0600`；
  - hosts 那一行把 `deepsea-manager` 指到 VLAN 100 的网关地址；
  - 网络配置里的地址、网关和 DNS 等于 VLAN 100 算出的值。

#### Scenario: VM 里的文件
- **WHEN** VM 起来、中转端连上后，经 exec 执行 `stat -c '%U %a' /etc/deepsea/agent.token` 和 `getent hosts deepsea-manager`
- **THEN** 输出 `deepsea 600`；deepsea-manager 解析到本 VLAN 的网关地址

### Requirement: 弹出 seed

弹出 seed SHALL 把 VM 的 DVD 驱动器清空，并删除 seed ISO 文件。VM 不关机。弹出之后 VM 重启，中转端 SHALL 照常连回：配置和凭据已经写在 VM 的磁盘上。对已经弹出过的 VM 再弹出一次算成功。

#### Scenario: 弹出后文件没了
- **WHEN** 中转端连上后弹出 seed
- **THEN** VM 的 DVD 驱动器没有挂载文件；`<VM 根目录>/<名字>/` 下没有 seed ISO；VM 仍是 Running

#### Scenario: 弹出后重启照常连回
- **WHEN** 弹出 seed 之后重启 VM
- **THEN** 管理端在期限内记下这台中转端重新上线

#### Scenario: 重复弹出
- **WHEN** 对已经弹出过 seed 的 VM 再弹出一次
- **THEN** 操作成功，没有错误

### Requirement: 开机、关机、重启和查状态

封装 SHALL 提供开机、关机、重启和查状态：
- 关机先尝试正常关机，期限内没关掉就强制关；
- 查状态只返回 `running`、`stopped`、`missing` 之一，Hyper-V 的其他状态归入最接近的一种，归类规则写在 design 里。

#### Scenario: 关机再开机
- **WHEN** 对一台运行中的 VM 关机，再开机
- **THEN** 关机后查状态是 `stopped`；开机后是 `running`，中转端在期限内重新上线

#### Scenario: 查一台不存在的 VM
- **WHEN** 查一个不存在的名字
- **THEN** 返回 `missing`，不报错

### Requirement: 删除 VM

删除 SHALL 依次强制关机、删除 VM、删除 `<VM 根目录>/<名字>/` 整个目录（差分盘、seed ISO、VM 配置文件）。删除的目录 MUST 是 VM 根目录的直接子目录，并且名字等于 VM 名；不满足时拒绝删除。VM 已经不存在时算成功。黄金镜像 MUST NOT 被改动或删除。

#### Scenario: 删除后什么都不剩
- **WHEN** 删除一台运行中的 VM
- **THEN** Hyper-V 里查不到这个名字；`<VM 根目录>/<名字>/` 不存在；黄金镜像文件还在，修改时间没变

#### Scenario: 删除不存在的 VM
- **WHEN** 删除一个不存在的名字
- **THEN** 操作成功，没有错误

#### Scenario: 目录不在 VM 根目录下
- **WHEN** 删除时给的 VM 根目录经过符号链接或 `..`，解析后 `<名字>` 目录不在它下面
- **THEN** 拒绝删除，以错误失败，什么文件都不删

### Requirement: 接交换机之前确认它是 Private

建 VM 和建路由 VM 时，系统 SHALL 先按名字取到唯一的一个交换机对象，再把网卡接到这个对象上，不按名字去接。中转端 VM 的网卡和路由 VM 的 trunk 网卡要接的交换机 MUST 是 Private 类型；不是的话以 `exists` 失败，不建 VM。

#### Scenario: 交换机不是 Private
- **WHEN** 要接的交换机存在，但它是 Internal 或 External 类型，用它建 VM
- **THEN** 以 `exists` 失败；没有建出 VM，没有留下 VM 目录

#### Scenario: 交换机是 Private
- **WHEN** 要接的交换机是 Private 类型，用它建 VM
- **THEN** VM 建成，它的网卡接在这个交换机上

### Requirement: VM 里的 DNS 查询带 EDNS0

seed SHALL 让 VM 第一次开机时把 `/etc/resolv.conf` 写成普通文件：一行本 VLAN 网关的 `nameserver`，一行 `options edns0`。这个文件在 seed 弹出、重启之后 MUST 仍然是这样。

#### Scenario: 第一次开机之后
- **WHEN** 用黄金镜像和 VLAN 号 5 的 seed 建 VM，中转端连上后经 exec 查看 `/etc/resolv.conf`
- **THEN** 它是普通文件，不是符号链接；内容是 `nameserver 10.64.0.21` 和 `options edns0` 两行

#### Scenario: 弹出 seed 并重启之后
- **WHEN** 弹出 seed、重启 VM，中转端重新连上后经 exec 查看 `/etc/resolv.conf`
- **THEN** 内容和重启前相同；经 exec 解析一个公网域名成功
