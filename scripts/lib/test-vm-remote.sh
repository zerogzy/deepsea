#!/usr/bin/env bash
# pnpm test:vm 在开发 VM 里执行的部分（design.md 决策 3）。
# 标准输入是宿主机打包的工作区 tar（已跟踪的和新增未忽略的文件）。
# 由 scripts/test-vm.ts 整体编码后作为 ssh 的远程命令发过去。本文件不拼接任何外部输入；发送方只在前面加一行
# export DEEPSEA_VM_ROOT="$HOME/deepsea-vm/<slug>"，<slug> 拼进去之前先按 ^[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{8}$ 检查
# （scripts/lib/vm-sync.ts 的 vmScript）；端到端测试的 syncToVm 加的是固定的一行（packages/test-kit/src/vm.ts）。
#
#   1. 加锁，同一个 DEEPSEA_VM_ROOT 同一时间只跑一次（拿不到锁以 75 退出）；
#   2. 删掉上次同步的文件（保留 node_modules），解出这次的文件，宿主机删掉的文件在 VM 里也就没了；
#   3. 依赖清单（package.json、锁文件、工作区配置）变了或没装过依赖，才 pnpm install；设 ELECTRON_SKIP_BINARY_DOWNLOAD=1，
#      VM 上不跑界面测试，不下载 Electron（p1c design.md 决策 2）；
#   4. 跑 Linux 专有测试，退出码原样返回。
#
# DEEPSEA_VM_ROOT 指定目录，必须给出：test:vm 用 ~/deepsea-vm/<slug>（每个 worktree 一个，p1b-followups design.md 决策 4），
# 端到端测试用 ~/deepsea-e2e，本脚本自己的测试用临时目录。没有默认目录：未设置或为空时报错，以 2 退出，不创建任何目录，
# 免得漏传的调用方悄悄用回几个 worktree 共用的目录。
# DEEPSEA_VM_SYNC_ONLY=1 时只做 1–3，不跑测试（端到端测试同步代码用，见 packages/test-kit/src/vm.ts）。
set -euo pipefail

root="${DEEPSEA_VM_ROOT:-}"
if [ -z "$root" ]; then
  echo "test:vm: 没有设置 DEEPSEA_VM_ROOT（VM 目录），不知道往哪里同步；由 scripts/test-vm.ts 或端到端测试的 syncToVm 设置" >&2
  exit 2
fi
work="$root/work"
mkdir -p "$work"

# 锁由本脚本的 bash 持有到结束。下面启动的命令都关掉 fd 9（9>&-）：测试里漏下的后台子进程
# 如果继承了它，会一直占着锁，之后每次 test:vm 都拿不到。
exec 9>"$root/lock"
if ! flock -n 9; then
  echo "test:vm: 另一次 test:vm 正在使用 $root，等它结束再跑" >&2
  exit 75
fi

# 只删文件和链接，不进 node_modules；留下的空目录不影响测试。
find "$work" -mindepth 1 -name node_modules -prune -o ! -type d -print0 | xargs -0 -r rm -f --
tar -x -f - -C "$work" --no-same-owner --warning=no-unknown-keyword

cd "$work"
stamp="$(find . -name node_modules -prune -o \( -name package.json -o -name pnpm-lock.yaml -o -name pnpm-workspace.yaml \) -type f -print0 \
  | sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1)"
stamp_file="$root/deps-stamp"
if [ ! -d node_modules ] || [ ! -f "$stamp_file" ] || [ "$(cat "$stamp_file")" != "$stamp" ]; then
  rm -f "$stamp_file"
  ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install --frozen-lockfile 9>&-
  printf '%s\n' "$stamp" > "$stamp_file"
fi

if [ "${DEEPSEA_VM_SYNC_ONLY:-}" = 1 ]; then
  exit 0
fi
pnpm test:linux 9>&-
