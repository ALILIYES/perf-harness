#!/usr/bin/env bash
# Perf Harness setup: 下载 Perfetto UI 预构建包（示例 trace 已随仓库生成在 traces/）
set -euo pipefail
cd "$(dirname "$0")"

VERSION="v57.2"
ZIP="perfetto-ui.zip"
URL="https://github.com/google/perfetto/releases/download/${VERSION}/perfetto-ui.zip"

if [ -d "perfetto-ui" ] && [ -f "perfetto-ui/index.html" ]; then
  echo "perfetto-ui/ 已存在，跳过下载（删除该目录可重新下载）"
else
  echo "下载 Perfetto UI ${VERSION} ..."
  curl -fSL --retry 3 -o "$ZIP" "$URL"
  unzip -q -o "$ZIP" -d perfetto-ui
  echo "解压完成 -> perfetto-ui/"
fi

if [ ! -f "traces/example.json" ]; then
  echo "提示: traces/ 为空，请放入任意 trace（.pftrace/.json 等），或用仓库自带示例"
fi

echo "完成。启动: node server.mjs  然后打开 http://127.0.0.1:8033/"
