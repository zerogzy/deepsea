# vm-image Specification

## Purpose

规定 DeepSea 用的 VM 黄金镜像怎样从官方 Ubuntu 安装介质构建、里面装了什么、以什么方式运行中转端和让 claude 保持更新，以及镜像怎样按内容缓存，供建 VM 时作为差分盘的父盘。

## Requirements

### Requirement: 下载的安装介质和运行时先校验哈希

构建镜像时，系统 SHALL 用写死在代码里的 SHA-256 校验下载的 Ubuntu Server ISO 和 Node 二进制包。校验不通过的文件 MUST NOT 用于构建，也不留在缓存目录里；构建以非 0 退出，错误信息写明是哪个文件，不启动构建用的 VM。已经在缓存里、哈希正确的文件不重新下载。

#### Scenario: 下载的 ISO 哈希不对
- **WHEN** 下载到的 Ubuntu ISO 的 SHA-256 和写死的值不同
- **THEN** 构建以非 0 退出，错误信息里有 ISO 的文件名；缓存目录里没有这个文件；没有建出任何 Hyper-V VM

#### Scenario: 缓存里的文件被改过
- **WHEN** 缓存目录里已有同名的 Node 包，但内容和写死的哈希对不上
- **THEN** 构建不使用它，重新下载；重新下载后仍对不上时以非 0 退出

#### Scenario: 缓存里的文件正确
- **WHEN** 缓存目录里已有哈希正确的 ISO 和 Node 包，再次构建
- **THEN** 不发起下载请求

### Requirement: 镜像按构建输入的内容哈希命名和缓存

镜像文件名 SHALL 包含构建输入的内容哈希。构建输入包括 ISO 和 Node 的哈希、autoinstall 和 provisioning 模板、中转端打包的内容。输入不变时，再次构建 SHALL 直接返回已有的镜像，不再启动构建 VM；任何一项输入变化，产生新的文件名。镜像建好后 SHALL 设为只读。claude 的版本取构建当时最新的，不算进哈希，实际版本记在镜像旁的清单文件里。

#### Scenario: 输入不变
- **WHEN** 已经建好一个镜像，用同样的输入再构建一次
- **THEN** 返回同一个镜像路径，没有启动任何 Hyper-V VM

#### Scenario: 中转端代码变了
- **WHEN** 中转端打包的内容和上次不同，其余输入不变
- **THEN** 产生一个文件名不同的新镜像，旧镜像保留不动

#### Scenario: 镜像是只读的
- **WHEN** 镜像构建完成
- **THEN** 镜像文件带只读属性；清单文件里有 claude 版本、Node 版本和 Ubuntu ISO 的文件名

### Requirement: 镜像里的软件

用黄金镜像起来的 VM SHALL 有这些软件：Node 24.24.0、以 deepsea 用户原生安装的 claude、python3、bash 和 curl。在 deepsea 用户的登录 shell（`bash -lc`）里 MUST 能直接找到 `node`、`claude`、`python3`：中转端的 exec 和使用端经 exec 调 claude 都靠它。

#### Scenario: 登录 shell 找得到运行时
- **WHEN** 经中转端的 exec 在 VM 里执行 `command -v node claude python3`
- **THEN** 退出码为 0，输出三行绝对路径，claude 的路径在 `/home/deepsea/.local/bin/` 下

#### Scenario: Node 版本
- **WHEN** 经 exec 执行 `node --version`
- **THEN** 输出 `v24.24.0`

### Requirement: deepsea 用户和登录方式

VM 里 SHALL 有用户 `deepsea`，免密码 sudo，密码锁定。镜像 MUST NOT 安装 sshd，VM 里没有任何对外监听的 TCP 端口；Hyper-V 控制台也登不进去。

#### Scenario: 没有对外监听的端口
- **WHEN** 经 exec 执行 `ss -ltnH`
- **THEN** 输出里只有监听在回环地址（127.0.0.0/8、::1）上的端口

#### Scenario: 没有 sshd
- **WHEN** 经 exec 执行 `command -v sshd`
- **THEN** 退出码不为 0

#### Scenario: 密码锁定、免密 sudo
- **WHEN** 经 exec 执行 `passwd -S deepsea` 和 `sudo -n true`
- **THEN** `passwd -S` 输出的第二列是 `L`；`sudo -n true` 退出码为 0

### Requirement: 中转端作为系统服务运行

镜像 SHALL 带 systemd 服务 `deepsea-agent`。它以 deepsea 用户运行，读 `/etc/deepsea/agent.json` 启动中转端，在 cloud-init 写完 seed 里的文件之后才启动。进程退出后自动重启。停止服务时 MUST 结束它的整个控制组，包括 exec 起的、自己 `setsid` 的子进程。

#### Scenario: 起机后自动连回管理端
- **WHEN** 用黄金镜像加一份有效的 seed 建 VM 并开机
- **THEN** 不需要任何人工操作，管理端在期限内记下这台中转端上线

#### Scenario: 以 deepsea 运行
- **WHEN** 经 exec 执行 `id -un`
- **THEN** 输出 `deepsea`

#### Scenario: 中转端进程被杀后自动重启
- **WHEN** 经 exec 用 `sudo` 向中转端主进程发 SIGKILL
- **THEN** 管理端先记下这台中转端离线，之后在期限内记下它重新上线

#### Scenario: 停止服务时结束 exec 留下的进程
- **WHEN** 经 exec 用 `setsid` 起一个长时间运行的进程，再 `sudo systemctl restart deepsea-agent`
- **THEN** 中转端重新上线后，经 exec 查不到那个进程

### Requirement: claude 自动更新

镜像 MUST NOT 关闭 claude 自带的自动更新：VM 里的环境和 claude 设置不含 `DISABLE_AUTOUPDATER`。镜像 SHALL 另带一个 systemd timer，每天以 deepsea 用户运行一次 `claude update`，错过的时间开机后补跑。`claude update` MUST 不需要交互就能跑完。

#### Scenario: timer 已启用
- **WHEN** 经 exec 执行 `systemctl is-enabled deepsea-claude-update.timer`
- **THEN** 输出 `enabled`

#### Scenario: claude update 不用交互
- **WHEN** 经 exec 以 deepsea 执行 `claude update`，stdin 是空的，期限 5 分钟
- **THEN** 进程在期限内退出，退出码为 0

#### Scenario: 没有关闭自动更新
- **WHEN** 经 exec 执行 `bash -lc 'echo "${DISABLE_AUTOUPDATER-unset}"'`，并查看 `/home/deepsea/.claude/settings.json`（存在时）
- **THEN** 输出 `unset`；settings.json 里没有 `autoUpdates: false` 或 `DISABLE_AUTOUPDATER`

### Requirement: claude 走 stable 通道

镜像 SHALL 安装 claude 的 stable 通道，并让它之后的自动更新和每天的 `claude update` 都留在 stable 通道：deepsea 用户的 claude 设置里 `autoUpdatesChannel` 为 `stable`。构建时装完 claude 后设置里没有这一项的，构建 MUST 失败。「镜像按构建输入的内容哈希命名和缓存」里"构建当时最新的"指 stable 通道里当时的版本。

#### Scenario: 设置里是 stable 通道
- **WHEN** 经 exec 查看 `/home/deepsea/.claude/settings.json`
- **THEN** 里面 `autoUpdatesChannel` 的值是 `stable`

#### Scenario: 更新时查的是 stable 通道
- **WHEN** 经 exec 以 deepsea 执行 `claude update`，stdin 是空的，期限 5 分钟
- **THEN** 退出码为 0，输出里有 `stable`

#### Scenario: 装完没有这一项
- **WHEN** 构建时 claude 的安装脚本没有把 `autoUpdatesChannel` 写成 `stable`（测试用替身的安装脚本）
- **THEN** 第二阶段以失败结束，没有产出 agent 镜像

### Requirement: 自动装安全补丁，不自动重启

镜像 SHALL 打开 Ubuntu 的自动安全更新（unattended-upgrades，只从安全源），MUST NOT 自动重启系统。自动更新之后的服务重启 MUST NOT 涉及中转端：装补丁不能打断对话。

#### Scenario: 自动更新已打开
- **WHEN** 经 exec 执行 `apt-config dump` 并筛出 `APT::Periodic::Unattended-Upgrade` 和 `Unattended-Upgrade::Automatic-Reboot`
- **THEN** 前者的值是 `1`，后者的值是 `false`

#### Scenario: 只有安全源
- **WHEN** 经 exec 执行 `apt-config dump` 并筛出 `Unattended-Upgrade::Allowed-Origins`
- **THEN** 列出的来源都以 `-security` 结尾或是 ESM 的安全源，没有 `-updates` 和 `-backports`

#### Scenario: 定时器已启用
- **WHEN** 经 exec 执行 `systemctl is-enabled apt-daily-upgrade.timer`
- **THEN** 输出 `enabled`

#### Scenario: 装补丁后不重启中转端
- **WHEN** 经 exec 查看 needrestart 的配置目录
- **THEN** 里面有一条把 `deepsea-agent.service` 排除在自动重启之外的配置

### Requirement: 中转端按版本放目录

镜像里的中转端 SHALL 装在以版本命名的目录里，`/opt/deepsea/agent` 是指向当前版本的符号链接，版本目录里有一个版本文件。镜像 SHALL 带升级脚本和升级用的暂存目录（deepsea 用户可写）。安装目录和升级脚本属 root，deepsea 用户不可写。

#### Scenario: 目录布局
- **WHEN** 经 exec 执行 `readlink /opt/deepsea/agent` 和 `cat /opt/deepsea/agent/VERSION`
- **THEN** 链接指向 `agent-<版本>`，版本文件的内容是同一个版本，16 个十六进制字符

#### Scenario: 管理端看到的版本
- **WHEN** 用黄金镜像建的 VM 连上管理端，管理端调用 `agent.health`
- **THEN** `agentVersion` 和构建这个镜像时的中转端包的版本相同

#### Scenario: 升级脚本和权限
- **WHEN** 经 exec 执行 `stat -c '%U %a' /usr/local/sbin/deepsea-agent-upgrade /opt/deepsea` 和 `test -w /var/lib/deepsea/upgrade`
- **THEN** 前两个的属主是 `root`、其他用户没有写权限；暂存目录对 deepsea 可写
