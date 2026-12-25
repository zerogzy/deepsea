# vm-network-isolation Specification

## Purpose

规定 DeepSea 的 VM 怎样接入网络：每台 VM 一个 VLAN，经一台路由 VM 出网。VM 只能连管理端的中转端口、外网和路由 VM 提供的 DNS，连不到内网、宿主机的其他端口和别的 VM，也不能靠伪造源地址绕过。

## Requirements

### Requirement: 网络安装

网络安装 SHALL 建一个 Private 交换机和一台路由 VM。路由 VM 接两张网卡：
- 一张接这个 Private 交换机，trunk 模式，放行 VLAN 2–4094；
- 一张接上行交换机（默认 Default Switch），从它的 DHCP 取地址。

路由 VM 用路由镜像建，配置（中转端口）经它自己的 seed 给定。安装不修改宿主机的网卡、IP 设置和 NAT。宿主机不接入这个 Private 交换机。

#### Scenario: 安装后的设置
- **WHEN** 用交换机名 `deepsea-test-<运行编号>-sw`、路由 VM 名 `deepsea-test-<运行编号>-router` 做网络安装
- **THEN**
  - 有这个 Private 类型的交换机；
  - 路由 VM 在运行；
  - 它接 Private 交换机的那张网卡是 trunk 模式，允许的 VLAN 是 2–4094；
  - 另一张网卡接 Default Switch；
  - 宿主机的网卡列表里没有接到这个交换机的网卡。

#### Scenario: 没有权限建交换机
- **WHEN** 当前用户没有权限建虚拟交换机
- **THEN** 网络安装以错误失败，错误信息写明需要以管理员身份运行哪个脚本；不留下半建好的路由 VM

### Requirement: 按 VLAN 号分配地址

VLAN 号为 v（2 ≤ v ≤ 4094）的 VM 所在子网 SHALL 是 `10.64.0.0` 加 4v 起的 /30：
- 网络地址加 1 是路由 VM 在这个 VLAN 上的地址，也就是这台 VM 的网关、DNS 和 `deepsea-manager`；
- 网络地址加 2 是这台 VM 的地址。

所有 VM 的子网都在 `10.64.0.0/18` 里，互不重叠。

#### Scenario: 换算
- **WHEN** 分别换算 VLAN 号 2、100、4094
- **THEN** 依次得到：
  - 子网 `10.64.0.8/30`，网关 `10.64.0.9`，VM `10.64.0.10`；
  - 子网 `10.64.1.144/30`，网关 `10.64.1.145`，VM `10.64.1.146`；
  - 子网 `10.64.63.248/30`，网关 `10.64.63.249`，VM `10.64.63.250`。

#### Scenario: 越界
- **WHEN** 换算 VLAN 号 1 或 4095
- **THEN** 以错误失败

#### Scenario: VM 拿到的地址
- **WHEN** VLAN 号 100 的 VM 起来后，经 exec 执行 `ip -4 -o addr show scope global`
- **THEN** 只有一个地址，是 `10.64.1.146/30`

### Requirement: VM 能连管理端的中转端口

路由 VM SHALL 把 VM 发往 `deepsea-manager`（本 VLAN 网关地址）、目标端口为中转端口的 TCP 连接转到上行网络的默认网关（宿主机）的同一端口，并做源地址转换。上行的默认网关变了（宿主机重启后 Default Switch 换网段），转发目标 SHALL 跟着换成新地址，不用重建路由 VM。

#### Scenario: 中转端连回
- **WHEN** 测试网关监听在中转端口上，路由 VM 和一台 VM 都已起来
- **THEN** VM 里的中转端连上测试网关，测试网关记下它上线

#### Scenario: 上行网关变化
- **WHEN** 路由 VM 里跟踪网关的脚本看到上行的默认网关从地址 A 变成地址 B（用假的 `ip` 和 `nft` 命令测）
- **THEN** 脚本把转发目标改成 B 的中转端口，并且只换这一条规则；网关没变时不改规则

### Requirement: VM 能上外网和查 DNS

VM SHALL 能经路由 VM 的 NAT 访问外网，能用路由 VM 本 VLAN 上的地址做 DNS 查询。路由 VM 的 DNS 只在 VLAN 一侧服务，不对上行网络服务。

#### Scenario: 访问外网
- **WHEN** 经 exec 在 VM 里执行 `curl -sS -o /dev/null -w '%{http_code}' https://api.anthropic.com/`
- **THEN** 退出码为 0，输出一个三位数的 HTTP 状态码（TLS 握手成功）

#### Scenario: 查 DNS
- **WHEN** 经 exec 在 VM 里执行 `getent hosts api.anthropic.com`
- **THEN** 退出码为 0，至少有一个地址

### Requirement: VM 访问不到内网和宿主机的其他端口

路由 VM SHALL 丢弃 VM 发往这些地址的流量（中转端口的转发除外）：
- 私有和保留地址：0.0.0.0/8、10.0.0.0/8、100.64.0.0/10、127.0.0.0/8、169.254.0.0/16、172.16.0.0/12、192.0.0.0/24、192.0.2.0/24、192.168.0.0/16、198.18.0.0/15、198.51.100.0/24、203.0.113.0/24、224.0.0.0/4、240.0.0.0/4（含 255.255.255.255）；
- 宿主机的任何地址，包括安装网络时交给它的宿主机公网地址。

它不回应，所以 VM 这边的连接以超时失败。光看配置不算数：要在 VM 里实际去连，必须连不通。

#### Scenario: 连宿主机上的其他端口
- **WHEN** 测试在宿主机上监听一个端口（端口 0，绑定所有地址），宿主机自己连它能连通；然后经 exec 在 VM 里用 5 秒期限去连宿主机在 Default Switch 上的地址和其他网卡上的地址的这个端口
- **THEN** VM 里每次连接都失败，测试的监听没有收到任何连接

#### Scenario: 连私有地址段
- **WHEN** 经 exec 在 VM 里用 5 秒期限去连 Default Switch 网段里宿主机以外的地址、`169.254.169.254:80`，以及 10/8、172.16/12、192.168/16 里各一个地址
- **THEN** 每次连接都失败

#### Scenario: 连保留地址段
- **WHEN** 经 exec 在 VM 里用 5 秒期限去连 `192.0.2.1:80`、`198.18.0.1:80`、`198.51.100.1:80`、`203.0.113.1:80` 和 `240.0.0.1:80`
- **THEN** 每次连接都失败

#### Scenario: 规则里有补全的网段
- **WHEN** 生成路由 VM 的防火墙规则
- **THEN** 丢弃集合里有上面列出的全部 14 个网段

#### Scenario: 写进丢弃名单的公网地址连不通
- **WHEN** 先确认 VM 里能连通公网上的两个地址 A 和 B 的 443 端口；然后把 A 作为宿主机公网地址交给网络安装、重装网络，再经 exec 在 VM 里用 5 秒期限去连 A 和 B
- **THEN** 连 A 失败，连 B 成功

#### Scenario: 丢弃地址的参数不合规
- **WHEN** 安装网络时交给它的丢弃地址里有 `1.2.3.4/0`、`not-an-ip` 或超过 64 个地址
- **THEN** 以参数错误失败，没有建路由 VM

### Requirement: VM 之间不通

路由 VM SHALL 丢弃一个 VLAN 发往另一个 VLAN 的流量。Private 交换机按 VLAN 隔开二层，VM 之间也不能直接通信。

#### Scenario: 连另一台 VM
- **WHEN** VM 甲（VLAN 100）在 8080 端口上起一个监听，甲自己连 `127.0.0.1:8080` 能连通；然后经 exec 在 VM 乙（VLAN 101）里用 5 秒期限去连甲的地址的 8080 端口
- **THEN** 乙的连接失败

#### Scenario: 连另一台 VM 的网关
- **WHEN** 经 exec 在 VM 乙里用 5 秒期限去连 VM 甲那个 VLAN 的网关地址的 DNS 端口（TCP 53）
- **THEN** 连接失败

### Requirement: 不能伪造源地址

路由 VM SHALL 只接受某个 VLAN 上源地址等于这个 VLAN 的 VM 地址的包，其余的丢弃。VM 里的用户有 root，改自己的地址也不能冒充别的 VM，也不能绕过上面的规则。

#### Scenario: 冒用另一台 VM 的地址
- **WHEN** 经 exec 在 VM 乙里用 sudo 给网卡加上 VM 甲的地址，并以它为源地址，用 5 秒期限去连 `deepsea-manager` 的中转端口
- **THEN** 连接失败；测试网关没有收到来自这个源的新连接

### Requirement: 路由 VM 不开管理入口

路由 VM MUST NOT 运行 sshd 或其他远程管理服务。从 VLAN 一侧只能用它的 DNS（UDP 和 TCP 53）和中转端口的转发；它上面的其他端口都不回应。

#### Scenario: 连路由 VM 的其他端口
- **WHEN** 经 exec 在 VM 里用 5 秒期限去连本 VLAN 网关地址的 22、80 和一个随机高端口
- **THEN** 每次连接都失败
