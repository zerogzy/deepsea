# 开发 VM 搭建说明

P0 用一台手动建的 Hyper-V Linux VM 跑中转端和真实 claude，用于 Linux 专有测试（`pnpm test:vm`）、录制 claude 输出和端到端测试。管理端和命令行客户端跑在宿主机上。设计依据见 `openspec/changes/archive/2026-12-21-p0-relay-poc/design.md` 决策 16。

> 这台 VM 只用于开发。为了同步代码和远程跑测试，它开着 sshd，这和正式 VM"不开入站端口、不跑 sshd"的要求不同。正式 VM 的做法在 P3 另行设计。

下面的步骤由用户手动完成。命令里的 `<...>` 换成实际的值。

## 1. 约定

| 项 | 值 |
|---|---|
| VM 名称和主机名 | `moor-dev` |
| 系统 | Ubuntu Server 24.04 LTS（x86_64） |
| 代次和网络 | 第二代 VM，接 Hyper-V 的 Default Switch |
| 资源（建议） | 2 个 CPU、4 GB 内存、40 GB 动态磁盘 |
| VM 里的用户 | `moor`，非 root（claude 拒绝在 root 下跳过权限确认），有 sudo |
| Node | 24 LTS 或更高 |
| pnpm | 11.5.2，与宿主机一致 |
| claude CLI | 2.1.330，与 `@anthropic-ai/claude-agent-sdk` 0.3.330 的 `claudeCodeVersion` 一致 |
| 宿主机 ssh 别名 | `moor-dev`（`pnpm test:vm` 用它连 VM） |
| VM 里的工作区 | 每个 worktree 一个：`/home/moor/deepsea-vm/<slug>/work`，由 `pnpm test:vm` 同步（每次同步会删掉上次的文件，只保留 `node_modules`，不要在这里放别的东西）。`<slug>` 是 worktree 目录名（转小写，`[a-z0-9]` 以外换成 `-`，连续的合成一个、去掉首尾，最多 32 个字符，为空时用 `wt`）加 `-` 加绝对路径 SHA-256 的前 8 位（Windows 上先把整个路径转小写再算），例如 `moor-p1b-followups-5184c844`；`pnpm test:vm` 开始时打印 `test:vm: VM 目录 ~/deepsea-vm/<slug>`。锁和依赖标记也在 `~/deepsea-vm/<slug>/` 下，所以不同 worktree 可以同时跑 |
| 原始录制 | `/home/moor/deepsea-recordings-raw`，未脱敏，只留在 VM 里（2026-12-25 改名之前录的在 `/home/moor/moor-recordings-raw`） |
| 管理端端口 | 8443 |

SDK 和 claude CLI 的版本搭配已在任务 2.5 确认（2026-12-21）：`@anthropic-ai/claude-agent-sdk` 0.3.330 加 claude 2.1.330，用 `scripts/sdk-spike.ts --scenario spike` 跑通两轮对话、一次中断和中断后再发一轮。跳过审批模式要同时给 `permissionMode: 'bypassPermissions'` 和 `allowDangerouslySkipPermissions: true`，并且 claude 不能以 root 运行。升级任何一个都要重新跑这个验证，并重新录制模拟 claude 的输出。

SDK 验证和录制（会消耗订阅额度，先经用户同意）：先在宿主机跑一次 `pnpm test:vm` 把代码同步过去，记下它打印的 `<slug>`，再

```bash
ssh moor-dev 'cd ~/deepsea-vm/<slug>/work && node scripts/sdk-spike.ts --scenario <spike|single|two-turn|interrupt|bash> --record-dir ~/deepsea-recordings-raw'
```

录下的原始文件在 VM 里脱敏后才能拷出来。脱敏要给出 VM 里录制账号的两个文件，第一层按其中的真实值替换（design.md 决策 15）：

```bash
ssh moor-dev 'cd ~/deepsea-vm/<slug>/work && node scripts/redact-recording.ts --claude-json ~/.claude.json --credentials ~/.claude/.credentials.json ~/deepsea-recordings-raw/<文件> ~/deepsea-recordings-redacted/<场景>.jsonl'
```

VM 目录的清理（脚本不自动删）：
- p1b-followups 之前的 `test:vm` 所有 worktree 共用 `~/moor-vm/work`、`~/moor-vm/lock`、`~/moor-vm/deps-stamp`。还没合进 p1b-followups 的 worktree 仍在用它们；所有 worktree 都合进之后，可以手动删这三项：`ssh moor-dev 'rm -rf ~/moor-vm/work ~/moor-vm/lock ~/moor-vm/deps-stamp'`。
- 删掉一个 worktree 后，可以手动删它对应的 `~/deepsea-vm/<slug>`（`<slug>` 见它最后一次 `pnpm test:vm` 打印的那行）。先 `ssh moor-dev 'ls ~/deepsea-vm'` 核对目录名（一定以 `-` 加 8 位十六进制结尾），再把完整的名字写进命令：`ssh moor-dev 'rm -rf ~/deepsea-vm/deepsea-xxx-0123abcd'`。不要用变量拼路径：变量为空时会删掉整个 `~/deepsea-vm`。
- 2026-12-25 改名（rename-to-deepsea）之前跑过 `test:vm` 的 worktree，目录在 `~/moor-vm/<slug>`，同样按上一条核对后手动删。
- 端到端测试的 `~/deepsea-e2e`（改名之前是 `~/moor-e2e`）和这些无关，不要删。

## 2. 建 VM

1. 下载 Ubuntu Server 24.04 LTS 的 ISO，并核对官方公布的 SHA256。
2. 在 Hyper-V 管理器里新建虚拟机：
   - 名称 `moor-dev`，第二代；
   - 内存 4096 MB，可以不开动态内存；
   - 网络连接选 Default Switch；
   - 新建 40 GB 虚拟硬盘，从 ISO 安装。
3. 安装前在虚拟机设置的"安全"里，把安全启动模板改成"Microsoft UEFI 证书颁发机构"，否则 Ubuntu 无法启动。
4. 安装 Ubuntu：
   - 主机名填 `moor-dev`；
   - 用户名填 `moor`，设一个密码（只用于 sudo，ssh 不允许密码登录）；
   - 勾选安装 OpenSSH server，不导入 GitHub 密钥；
   - 不选额外的 snap 软件包。
5. 装好后重启，用 Hyper-V 控制台以 `moor` 登录，先更新系统：

   ```bash
   sudo apt update && sudo apt full-upgrade -y
   sudo apt install -y curl ca-certificates xz-utils tar
   ```

## 3. 宿主机能用密钥 ssh 登录

1. 在宿主机（Git Bash 或 PowerShell）生成一把专用密钥：

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/moor-dev -C moor-dev
   ```

2. 在宿主机的 `~/.ssh/config` 末尾加上：

   ```
   Host moor-dev
       HostName moor-dev.mshome.net
       User moor
       IdentityFile ~/.ssh/moor-dev
       IdentitiesOnly yes
   ```

   Default Switch 会给 VM 注册 `<主机名>.mshome.net`。如果解析不到，用 VM 里 `ip -4 addr show eth0` 看到的 IP 代替（VM 重启后 IP 可能变）。

3. 第一次连接前先核对 VM 的主机密钥指纹。Default Switch 上的 `mshome.net` 名字可能被同一交换机上的其他 VM 抢注，第一次连接时 ssh 只会提示"无法确认主机"，不能盲目接受：
   - 在 Hyper-V 控制台里登录 VM，运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`，记下 `SHA256:` 开头的指纹；
   - 在宿主机第一次 ssh 时，提示里的 ED25519 指纹和它一致才输入 `yes`。之后指纹记在宿主机的 `~/.ssh/known_hosts` 里，`pnpm test:vm` 用 `BatchMode=yes` 连接，指纹对不上会直接失败，不会再提示。

   然后把公钥放进 VM。这时 VM 还允许密码登录：

   ```bash
   ssh-copy-id -i ~/.ssh/moor-dev.pub moor@moor-dev.mshome.net
   ```

   Windows 自带的 OpenSSH 没有 `ssh-copy-id`，可以在 Hyper-V 控制台里手动把 `moor-dev.pub` 的内容写进 VM 的 `/home/moor/.ssh/authorized_keys`（目录权限 700，文件权限 600）。

4. 确认用密钥能登录（`ssh moor-dev true` 不提示密码）后，在 VM 里关掉密码登录和 root 登录：

   ```bash
   sudo tee /etc/ssh/sshd_config.d/90-moor-dev.conf >/dev/null <<'EOF'
   PasswordAuthentication no
   KbdInteractiveAuthentication no
   PermitRootLogin no
   EOF
   sudo systemctl restart ssh
   ```

5. 验证：在宿主机运行 `ssh moor-dev 'whoami'` 输出 `moor`；`ssh -o PubkeyAuthentication=no moor-dev true` 应当被拒绝。

## 4. 装 Node、pnpm 和 claude

以下都在 VM 里以 `moor` 用户执行。

1. Node 24 LTS：从 nodejs.org 下载 Linux x64 的二进制包，核对 `SHASUMS256.txt` 后解压到 `/usr/local`：

   ```bash
   cd /tmp
   VER=<Node 24 LTS 的最新版本号，例如 v24.x.y>
   curl -fsSLO https://nodejs.org/dist/$VER/node-$VER-linux-x64.tar.xz
   curl -fsSLO https://nodejs.org/dist/$VER/SHASUMS256.txt
   grep " node-$VER-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum -c -
   sudo tar -xJf node-$VER-linux-x64.tar.xz -C /usr/local --strip-components=1
   node --version
   ```

2. 全局包装到用户目录，不用 sudo。PATH 要加在 `~/.bashrc` 的**开头**：Ubuntu 的 `.bashrc` 对非交互 shell 会提前返回，加在末尾的话，`ssh moor-dev <命令>` 找不到 pnpm 和 claude：

   ```bash
   mkdir -p ~/.npm-global
   npm config set prefix ~/.npm-global
   sed -i '1i export PATH="$HOME/.npm-global/bin:$PATH"' ~/.bashrc
   source ~/.bashrc
   ```

3. pnpm 和 claude CLI，版本精确指定：

   ```bash
   npm install -g pnpm@11.5.2 @anthropic-ai/claude-code@2.1.330
   pnpm --version     # 11.5.2
   claude --version   # 2.1.330 (Claude Code)
   ```

4. 关掉 claude 的自动更新，免得版本和 SDK 对不上。在 `~/.bashrc` 开头加上：

   ```bash
   export DISABLE_AUTOUPDATER=1
   ```

## 5. 登录 Claude 订阅

这一步用 VM 自己的登录，和宿主机上的 Claude 登录无关。录制和端到端测试都用这个登录，会消耗这个订阅的额度。

```bash
claude auth login --claudeai
```

CLI 会打印一条授权链接。在宿主机的浏览器里打开它，登录要给这台 VM 用的订阅账号并授权，再把页面上的 code 粘回 VM 的终端。凭据写在 VM 的 `~/.claude/` 下，不复制到宿主机，也不进仓库。

验证：`claude -p 'reply with the word ok'` 能输出回复。

## 6. 宿主机防火墙放行管理端端口

开发 VM 里的中转端要连宿主机上的管理端（端口 8443）。由用户在宿主机上以管理员身份运行 PowerShell 手动添加，测试代码不改防火墙。规则只对 Default Switch 这张网卡生效：

```powershell
New-NetFirewallRule -DisplayName "Moor dev manager (Default Switch)" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443 `
  -InterfaceAlias "vEthernet (Default Switch)"
```

不再需要时用 `Remove-NetFirewallRule -DisplayName "Moor dev manager (Default Switch)"` 删除。

## 7. VM 访问宿主机的地址

- 优先用 `<宿主机主机名>.mshome.net`，宿主机重启后不变。在 VM 里验证：`getent hosts <宿主机主机名>.mshome.net`。
- 解析不到时改用宿主机在 Default Switch 上的 IP（宿主机 `ipconfig` 里 `vEthernet (Default Switch)` 的 IPv4 地址）。这个 IP 可能在宿主机重启后变化，变了要重新运行 `scripts/dev-init.ts` 生成证书，因为管理端证书的主机名里要包含这个地址。

实测（2026-12-20）：VM 里 `getent hosts DESKTOP-T9076CI.mshome.net` 能解析到宿主机在 Default Switch 上的地址，用 `mshome.net` 这种。

## 8. 2026-12-20 实际搭建记录

经用户授权，第 2–4 节由主代理自动完成，和上面手动步骤的差异：

- 用 Ubuntu 24.04.5 服务器版 ISO（SHA256 已核对）加 autoinstall 无人值守安装。autoinstall 配置放在一张卷标为 `cidata` 的小 ISO 里（用 Windows 自带的 IMAPI2 生成），安装器询问 `Continue with autoinstall?` 时经 Hyper-V 的虚拟键盘输入 `yes`。安装文件和虚拟磁盘都在仓库的 `.dev/vm/` 下（已被忽略）。
- 选的是 `ubuntu-server-minimal`，另装了 curl、ca-certificates、xz-utils、tar、git、rsync。
- `moor` 的密码被锁定（`passwd -l`），改为免密码 sudo（`/etc/sudoers.d/90-moor`），这样可以无人值守地装软件。VM 只能用 `~/.ssh/moor-dev` 这把密钥登录。
- 宿主机的 ssh 密钥没有口令，`pnpm test:vm` 无人值守运行要用它。
- Node 用 v24.24.0。
- 2026-12-21 登录 Claude 订阅：主代理在 VM 里装了 tmux，在 tmux 会话里运行 `claude auth login --claudeai`，把打印的授权链接交给用户。用户在宿主机浏览器授权后，CLI 自己收到了回调、登录完成，没有用到粘贴 code 这一步。订阅类型是 max。
- 2026-12-21 防火墙规则：经用户授权由主代理添加，用 `Start-Process -Verb RunAs` 提权，用户在 UAC 里确认。用一个临时的 TCP 监听实测过，VM 能连到 `DESKTOP-T9076CI.mshome.net:8443`。

## 9. 完成后的检查

任务 2.2 的验收：

- [ ] 宿主机 `ssh moor-dev 'whoami'` 输出 `moor`，不提示密码；
- [ ] 密码登录被拒绝；
- [ ] VM 里 `node --version` 是 24 或更高，`pnpm --version` 是 11.5.2；
- [ ] VM 里 `claude --version` 输出 2.1.330；
- [ ] VM 里 `claude -p 'reply with the word ok'` 能得到回复；
- [ ] 宿主机的防火墙规则已添加；
- [ ] VM 里能解析或连通宿主机地址（`getent hosts <宿主机主机名>.mshome.net` 或 `ping -c1 <IP>`）。
