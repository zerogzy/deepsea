#!/usr/bin/env bash
# pnpm test:vm 在开发 VM 里执行的部分（design.md 决策 3）。
# 标准输入是宿主机打包的工作区 tar（已跟踪的和新增未忽略的文件）。
# 由 scripts/test-vm.ts 整体编码后作为 ssh 的远程命令发过去，不拼接任何外部输入。
#
#   1. 加锁，同一时间只跑一次 test:vm；
#   2. 删掉上次同步的文件（保留 node_modules），解出这次的文件，宿主机删掉的文件在 VM 里也就没了；
#   3. 依赖清单（package.json、锁文件、工作区配置）变了或没装过依赖，才 pnpm install；
#   4. 跑 Linux 专有测试，退出码原样返回。
#
# MOOR_VM_ROOT 指定目录，默认 ~/moor-vm（本脚本自己的测试用临时目录；端到端测试用 ~/moor-e2e，和 test:vm 分开）。
# MOOR_VM_SYNC_ONLY=1 时只做 1–3，不跑测试（端到端测试同步代码用，见 packages/test-kit/src/vm.ts）。
set -euo pipefail

root="${MOOR_VM_ROOT:-$HOME/moor-vm}"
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
  pnpm install --frozen-lockfile 9>&-
  printf '%s\n' "$stamp" > "$stamp_file"
fi

if [ "${MOOR_VM_SYNC_ONLY:-}" = 1 ]; then
  exit 0
fi
pnpm test:linux 9>&-
