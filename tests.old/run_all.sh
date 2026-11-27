#!/bin/sh
# 兼容入口：真正的跑测逻辑在 run_all.mjs（按目录发现 + 真实退出码 + 超时 + 依赖缺失即失败）。
# 保留本文件是为了不打断既有习惯/文档里的 `sh tests/run_all.sh` 调用。
#
# 这台机器的 /tmp 是一个映射异常的 tmpfs：node 用 copyFileSync 生成的 .mjs
# 再 appendFileSync 会 EACCES（root 也一样），导致一批「复制 bot.mjs 到 /tmp 再改」的
# 测试假失败。所以测试进程放进私有 mount namespace，把 /tmp 换成 ext4 目录，
# 系统其它进程看到的 /tmp 不受影响。
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(dirname "$DIR")
TMPROOT=${TEST_TMPROOT:-$ROOT/.test-tmp}

if command -v unshare >/dev/null 2>&1 && unshare -m true 2>/dev/null; then
  mkdir -p "$TMPROOT"
  exec unshare -m sh -c 'mount --bind "$1" /tmp && shift && exec "$@"' sh "$TMPROOT" node "$DIR/run_all.mjs" "$@"
fi
exec node "$DIR/run_all.mjs" "$@"
