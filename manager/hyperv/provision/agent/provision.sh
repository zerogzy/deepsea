#!/bin/bash
# agent 镜像的 provisioning（p3a-vm-infra design.md 决策 7「agent 镜像的 provisioning」、决策 9）。
# 在构建 VM 里以 root 跑，seed 挂在 /mnt/deepsea-seed。进度和结果只经串口（/dev/ttyS0）带 `DEEPSEA-BUILD ` 前缀的行回报：
#   DEEPSEA-BUILD manifest {"claudeVersion":...,"nodeVersion":...,"autoUpdatesChannel":"stable"}
#   DEEPSEA-BUILD done            做完了，随后关机
#   DEEPSEA-BUILD failed <原因>   出错了，随后关机
set -euo pipefail

SEED=/mnt/deepsea-seed
GUEST=/tmp/deepsea-guest

# Hyper-V 的串口转命名管道在连续写长行时会丢字节（review.md 第 49 条）：经 /run/deepsea-build-serial 每次写 8 字节、
# tcdrain 等发完再写下一块。/run 是 tmpfs，不进镜像；它挂载带 noexec，所以用 python3 运行。小脚本失败时退回直接 echo。
# 每条标记前先写一个换行（R3-I-1）：上一行的行尾丢了、或小脚本写到一半失败由退路重写时，标记仍从新行开始。
# tcdrain 没有期限，套 timeout 20，发不出去时也走退路（R3-I-2）。
serial() { timeout 20 python3 /run/deepsea-build-serial "$*" || printf "\nDEEPSEA-BUILD %s\n" "$*" > /dev/ttyS0 || true; }
on_error() {
  serial "failed line $1: $2"
  systemctl poweroff --no-block || true
}
trap 'on_error "$LINENO" "$BASH_COMMAND"' ERR

cat > /run/deepsea-build-serial <<'PY'
import os, sys, termios, time
data = ("\nDEEPSEA-BUILD " + " ".join(sys.argv[1:]) + "\n").encode()
fd = os.open("/dev/ttyS0", os.O_WRONLY | os.O_NOCTTY)
try:
    for i in range(0, len(data), 8):
        chunk = data[i:i + 8]
        while chunk:
            chunk = chunk[os.write(fd, chunk):]
        termios.tcdrain(fd)
        time.sleep(0.002)
finally:
    os.close(fd)
PY

serial "provision agent start"
# shellcheck source=/dev/null
. "$SEED/build.env" # NODE_TARBALL、NODE_VERSION、PNPM_VERSION
export DEBIAN_FRONTEND=noninteractive

mkdir -p "$GUEST"
tar -xf "$SEED/guest.tar" -C "$GUEST" --no-same-owner

# Node：解到 /usr/local（bin、include、lib、share）
tar -xJf "$SEED/$NODE_TARBALL" -C /usr/local --strip-components=1 --no-same-owner \
  --exclude='*/CHANGELOG.md' --exclude='*/LICENSE' --exclude='*/README.md'
test "$(/usr/local/bin/node --version)" = "$NODE_VERSION"
serial "node $NODE_VERSION installed"

/usr/local/bin/npm install -g "pnpm@$PNPM_VERSION"

# 中转端（p3b-vm-access design.md 决策 9）：装到 /opt/deepsea/agent-<版本>/，/opt/deepsea/agent 是指向它的符号链接。
# 版本是中转端包（agent.tar，管理端的 buildTar(agentPackageEntries())）的 SHA-256 前 16 位。装包脚本和升级脚本放进镜像，
# 升级时用同一个装包脚本；升级用的暂存目录 deepsea 可写，安装目录和脚本属 root、deepsea 不可写
install -d -o root -g root -m 0755 /usr/local/lib/deepsea /opt/deepsea
install -o root -g root -m 0755 "$GUEST/install-agent.sh" /usr/local/lib/deepsea/install-agent.sh
install -o root -g root -m 0755 "$GUEST/deepsea-agent-upgrade" /usr/local/sbin/deepsea-agent-upgrade
agent_version="$(sha256sum "$SEED/agent.tar" | cut -c1-16)"
PATH="/usr/local/bin:$PATH" bash /usr/local/lib/deepsea/install-agent.sh "$SEED/agent.tar" "$agent_version"
ln -sfn "agent-$agent_version" /opt/deepsea/agent
test "$(cat /opt/deepsea/agent/VERSION)" = "$agent_version"
install -d -o root -g root -m 0755 /var/lib/deepsea
install -d -o deepsea -g deepsea -m 0755 /var/lib/deepsea/upgrade
serial "agent $agent_version installed"

# claude：以 deepsea 跑官方原生安装脚本，装到 /home/deepsea/.local/bin/claude。走 stable 通道（p3b-vm-access design.md 决策 10）：
# 安装脚本自己把 ~/.claude/settings.json 写成 {"autoUpdatesChannel":"stable"}，每天的 claude update 就留在 stable。
# 装完断言这一项在，claude 以后改了行为能马上发现
sudo -u deepsea -H bash -c 'cd ~ && curl -fsSL https://claude.ai/install.sh | bash -s stable'
test -x /home/deepsea/.local/bin/claude
auto_updates_channel="$(python3 -c 'import json, sys; v = json.load(open(sys.argv[1])).get("autoUpdatesChannel"); print(v if isinstance(v, str) else "")' /home/deepsea/.claude/settings.json)"
if [[ "$auto_updates_channel" != "stable" ]]; then
  on_error "$LINENO" "claude autoUpdatesChannel is not stable"
  exit 1
fi
serial "claude installed"

# 自动装安全补丁，不自动重启（决策 10）；needrestart 不重启中转端
apt-get update
apt-get install -y --no-install-recommends unattended-upgrades
install -m 0644 "$GUEST/20auto-upgrades" /etc/apt/apt.conf.d/20auto-upgrades
install -m 0644 "$GUEST/52deepsea-unattended-upgrades" /etc/apt/apt.conf.d/52deepsea-unattended-upgrades
install -d -m 0755 /etc/needrestart/conf.d
install -m 0644 "$GUEST/needrestart-deepsea.conf" /etc/needrestart/conf.d/deepsea.conf
systemctl enable apt-daily.timer apt-daily-upgrade.timer
serial "unattended-upgrades configured"

# 服务和登录 shell 的 PATH
install -m 0644 "$GUEST/deepsea-agent.service" /etc/systemd/system/deepsea-agent.service
install -m 0644 "$GUEST/deepsea-claude-update.service" /etc/systemd/system/deepsea-claude-update.service
install -m 0644 "$GUEST/deepsea-claude-update.timer" /etc/systemd/system/deepsea-claude-update.timer
install -m 0644 "$GUEST/deepsea.sh" /etc/profile.d/deepsea.sh
install -d -o root -g root -m 0755 /etc/deepsea
systemctl daemon-reload
systemctl enable deepsea-agent.service deepsea-claude-update.timer

# DNS 不经 resolved 的 stub，glibc 直接问网关（review.md 第 51 条）。nsswitch 里有 resolve 的话 glibc 仍会经 resolved，构建失败
install -d -m 0755 /etc/systemd/resolved.conf.d
install -m 0644 "$GUEST/resolved-no-stub.conf" /etc/systemd/resolved.conf.d/deepsea.conf
ln -sfn ../run/systemd/resolve/resolv.conf /etc/resolv.conf
if grep -Eq '^hosts:.*\bresolve\b' /etc/nsswitch.conf; then
  on_error "$LINENO" "nsswitch hosts uses resolve"
  exit 1
fi

# 不能有 sshd
if command -v sshd >/dev/null 2>&1 || [[ -e /usr/sbin/sshd ]]; then
  on_error "$LINENO" "sshd is installed"
  exit 1
fi

# 清单
claude_version="$(sudo -u deepsea -H bash -lc 'claude --version' | head -n 1)"
node_version="$(bash -lc 'node --version')"
serial "manifest $(python3 -c 'import json, sys; print(json.dumps({"claudeVersion": sys.argv[1], "nodeVersion": sys.argv[2], "autoUpdatesChannel": sys.argv[3]}, separators=(",", ":")))' "$claude_version" "$node_version" "$auto_updates_channel")"

# 清理：下次开机按新的 seed 当作新实例
rm -rf "$GUEST" /root/.cache /root/.npm /root/.local/share/pnpm /home/deepsea/.cache/claude-cli-nodejs
apt-get clean
rm -rf /var/lib/apt/lists/*
rm -f /etc/netplan/50-cloud-init.yaml
rm -f /root/.bash_history /home/deepsea/.bash_history
journalctl --rotate || true
journalctl --vacuum-time=1s || true

# 这个脚本在 cloud-final.service 的 runcmd 里跑。这时就 cloud-init clean，cloud-final 结束时还会写状态，
# 可能把 /var/lib/cloud/instance 建成真目录，正式 VM 起不来。所以 clean、写 done、关机交给一个排在
# cloud-final.service 之后的临时单元：cloud-final 的启动任务做完它才开始。
finish='s() { timeout 20 python3 /run/deepsea-build-serial "$*" || printf "\nDEEPSEA-BUILD %s\n" "$*" > /dev/ttyS0; }; if cloud-init clean --logs --machine-id; then s done; else s failed cloud-init clean; fi; systemctl poweroff --no-block'
systemd-run --no-block --unit=deepsea-build-finish --property=Type=oneshot --property=After=cloud-final.service /bin/bash -c "$finish"
