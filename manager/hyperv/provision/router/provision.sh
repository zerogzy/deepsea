#!/bin/bash
# 路由镜像的 provisioning（p3a-vm-infra design.md 决策 7「路由镜像的 provisioning」、决策 8）。
# 在构建 VM 里以 root 跑，seed 挂在 /mnt/deepsea-seed。进度和结果只经串口（/dev/ttyS0）带 `DEEPSEA-BUILD ` 前缀的行回报：
#   DEEPSEA-BUILD done            做完了，随后关机
#   DEEPSEA-BUILD failed <原因>   出错了，随后关机
# 不装 Node、claude 和中转端。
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

serial "provision router start"
export DEBIAN_FRONTEND=noninteractive

mkdir -p "$GUEST"
tar -xf "$SEED/guest.tar" -C "$GUEST" --no-same-owner

# dnsmasq 只在 vl* 上服务；路由 VM 的 seed 会再写一遍同样的文件。先放好再装包：
# 默认配置会监听所有网卡的 53 端口，和 systemd-resolved 冲突。装包时也不让服务启动（policy-rc.d）。
install -d -m 0755 /etc/dnsmasq.d /etc/deepsea-router
install -m 0644 "$SEED/dnsmasq.conf" /etc/dnsmasq.d/deepsea.conf
printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d
chmod 0755 /usr/sbin/policy-rc.d
apt-get update
apt-get install -y --no-install-recommends -o Dpkg::Options::=--force-confold nftables dnsmasq
rm -f /usr/sbin/policy-rc.d
serial "nftables and dnsmasq installed"

# 开机最早加载的"全部丢弃"规则集；seed 里的规则集由 deepsea-router.service 加载
install -m 0644 "$GUEST/nftables.conf" /etc/nftables.conf
install -m 0755 "$GUEST/deepsea-router-up" /usr/local/sbin/deepsea-router-up
install -m 0755 "$GUEST/deepsea-router-gateway" /usr/local/sbin/deepsea-router-gateway
install -m 0644 "$GUEST/deepsea-router.service" /etc/systemd/system/deepsea-router.service
install -m 0644 "$GUEST/deepsea-router-gateway.service" /etc/systemd/system/deepsea-router-gateway.service
install -m 0644 "$GUEST/deepsea-router-gateway.timer" /etc/systemd/system/deepsea-router-gateway.timer
install -d -m 0755 /etc/systemd/system/dnsmasq.service.d
install -m 0644 "$GUEST/dnsmasq-after-deepsea-router.conf" /etc/systemd/system/dnsmasq.service.d/deepsea.conf
install -d -m 0755 /etc/systemd/system/nftables.service.d
install -m 0644 "$GUEST/nftables-keep-rules.conf" /etc/systemd/system/nftables.service.d/deepsea.conf
install -m 0644 "$GUEST/99-deepsea-router.conf" /etc/sysctl.d/99-deepsea-router.conf
systemctl daemon-reload
systemctl enable nftables.service dnsmasq.service deepsea-router.service deepsea-router-gateway.timer

# 不能有 sshd
if command -v sshd >/dev/null 2>&1 || [[ -e /usr/sbin/sshd ]]; then
  on_error "$LINENO" "sshd is installed"
  exit 1
fi

# 清理：下次开机按新的 seed 当作新实例
rm -rf "$GUEST" /root/.cache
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
