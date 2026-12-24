## ADDED Requirements

### Requirement: claude 走 stable 通道

镜像 SHALL 安装 claude 的 stable 通道，并让它之后的自动更新和每天的 `claude update` 都留在 stable 通道：moor 用户的 claude 设置里 `autoUpdatesChannel` 为 `stable`。构建时装完 claude 后设置里没有这一项的，构建 MUST 失败。「镜像按构建输入的内容哈希命名和缓存」里"构建当时最新的"指 stable 通道里当时的版本。

#### Scenario: 设置里是 stable 通道
- **WHEN** 经 exec 查看 `/home/moor/.claude/settings.json`
- **THEN** 里面 `autoUpdatesChannel` 的值是 `stable`

#### Scenario: 更新时查的是 stable 通道
- **WHEN** 经 exec 以 moor 执行 `claude update`，stdin 是空的，期限 5 分钟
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
- **THEN** 里面有一条把 `moor-agent.service` 排除在自动重启之外的配置

### Requirement: 中转端按版本放目录

镜像里的中转端 SHALL 装在以版本命名的目录里，`/opt/moor/agent` 是指向当前版本的符号链接，版本目录里有一个版本文件。镜像 SHALL 带升级脚本和升级用的暂存目录（moor 用户可写）。安装目录和升级脚本属 root，moor 用户不可写。

#### Scenario: 目录布局
- **WHEN** 经 exec 执行 `readlink /opt/moor/agent` 和 `cat /opt/moor/agent/VERSION`
- **THEN** 链接指向 `agent-<版本>`，版本文件的内容是同一个版本，16 个十六进制字符

#### Scenario: 管理端看到的版本
- **WHEN** 用黄金镜像建的 VM 连上管理端，管理端调用 `agent.health`
- **THEN** `agentVersion` 和构建这个镜像时的中转端包的版本相同

#### Scenario: 升级脚本和权限
- **WHEN** 经 exec 执行 `stat -c '%U %a' /usr/local/sbin/moor-agent-upgrade /opt/moor` 和 `test -w /var/lib/moor/upgrade`
- **THEN** 前两个的属主是 `root`、其他用户没有写权限；暂存目录对 moor 可写
