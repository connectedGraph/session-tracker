#!/usr/bin/env bash
# 幂等安装与自检：检查 Node 版本并运行测试。
set -euo pipefail
cd "$(dirname "$0")"

node -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 24 && !(major === 22 && minor >= 5)) {
    console.error("需要 Node 22.5+（node:sqlite 需在 24+ 免 flag 使用）");
    process.exit(1);
  }
'

node --test
echo "session-tracker: ok"
