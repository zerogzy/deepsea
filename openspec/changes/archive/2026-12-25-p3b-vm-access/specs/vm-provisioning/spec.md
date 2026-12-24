## MODIFIED Requirements

### Requirement: 建 VM 的参数先校验

建 VM SHALL 先在调用任何 Hyper-V 命令之前校验参数，不合格就以参数错误失败，错误信息写明是哪个参数，不回显 token。参数和规则：
- 名字：`^[a-z0-9][a-z0-9-]{0,62}$`；
- CPU：1 到 64 的整数；
- 内存：1024 以上的整数，单位 MiB；
- 磁盘：不小于黄金镜像的虚拟大小，单位 GiB；
- VLAN 号：2 到 4094 的整数；
- managerUrl：`wss://moor-manager:<端口>/agent`；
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
- **WHEN** 用 `moor_at_` 加 43 个 base64url 字符的 token 建 VM
- **THEN** 参数校验通过

## ADDED Requirements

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
