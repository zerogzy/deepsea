#!/bin/bash
# 把一个中转端包装到它自己的版本目录（p3b-vm-access design.md 决策 9「VM 里的布局」）。构建镜像（provision.sh）和升级
# （deepsea-agent-upgrade）都调它，两处不会走样。镜像里在 /usr/local/lib/deepsea/install-agent.sh，属 root。
#
#   install-agent.sh <tar> <版本>
#
# - 版本必须是 16 个小写十六进制字符，tar 必须是普通文件，否则以 2 退出，什么都不建；
# - 装到 $DEEPSEA_UPGRADE_ROOT/opt/deepsea/agent-<版本>/（DEEPSEA_UPGRADE_ROOT 只给测试用，默认空）。目录已在时先删掉重装：
#   调用方保证它不是当前版本；
# - 写 VERSION，跑 pnpm 装 Linux 版的生产依赖；以 root 跑时属主改成 root；去掉组和其他用户的写权限；
# - 任何一步失败都以非 0 退出（目录留给调用方处理）。
set -euo pipefail

ROOT="${DEEPSEA_UPGRADE_ROOT:-}"

if [[ $# -ne 2 ]]; then
  echo "usage: install-agent.sh <tar> <version>" >&2
  exit 2
fi
tar_file="$1"
version="$2"
if [[ ! "$version" =~ ^[0-9a-f]{16}$ ]]; then
  echo "install-agent: the version must be 16 lowercase hex characters" >&2
  exit 2
fi
if [[ ! -f "$tar_file" ]]; then
  echo "install-agent: the package is not a regular file" >&2
  exit 2
fi

# 路径只由固定前缀和校验过的版本拼出
dir="$ROOT/opt/deepsea/agent-$version"
if [[ -e "$dir" || -L "$dir" ]]; then
  rm -rf -- "$dir"
fi
install -d -m 0755 "$dir"
tar -xf "$tar_file" -C "$dir" --no-same-owner
printf '%s\n' "$version" > "$dir/VERSION"
(cd "$dir" && CI=true pnpm install --prod --frozen-lockfile --filter "@deepsea/agent...")
if [[ "$(id -u)" == 0 ]]; then
  chown -R root:root "$dir"
fi
chmod -R go-w "$dir"
