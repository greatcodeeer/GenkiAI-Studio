#!/usr/bin/env bash
# verify-sqlite-addon.sh <client 目录> —— 装完依赖后核验 better-sqlite3 原生插件，脏了就地源码重建，仍脏才拒绝。
#
# 背景（T235 + 2026-09-06 自更新 update_failed）：node::ObjectWrap 是头文件类，Node 24.19+ 的头文件会把
# RemoveEnvironmentCleanupHook(Isolate*) 内联进 better_sqlite3.node ⇒ GC 里整进程 SIGABRT。仅换 Node 二进制不够，
# 插件必须用钉住的 24.18.1 头文件重编。**而 pnpm 的 side-effects 缓存会把供机时编出的脏插件硬链接进每一个新 release**
# （store 里同一 inode，links=7~11），于是 T235 加的「含符号即 exit 1」把每次自更新都挡在门外（两台 14:09–14:18Z 连续
# update_failed），而机器上跑着的 release 也照旧是脏的（pioneer 13:58Z 起又崩 5 次）。
# 所以核验的正确动作不是拒绝，而是**先重建再核验**：`pnpm rebuild`（pnpm 12 会顺手把 store 缓存换成干净版本，此后
# 每次 install 链接到的都是干净的）；pnpm 11 的 rebuild 不真正重编，退回 `npm rebuild --build-from-source`（在 server
# 包目录里跑，npm 顺着 node_modules/better-sqlite3 软链找到虚拟 store 里的包）。两招之后仍脏 ⇒ 这份 release 不许上线。
set -euo pipefail
CLIENT="${1:?client dir}"
SYMBOL="_ZN4node28RemoveEnvironmentCleanupHookEPN2v87IsolateE"
cd "$CLIENT"
find_addon() { find node_modules/.pnpm -path '*better-sqlite3*/build/Release/better_sqlite3.node' -print -quit 2>/dev/null || true; }
tainted() { [[ -n "$1" ]] && grep -a -q "$SYMBOL" "$1"; }

addon=$(find_addon)
if [[ -z "$addon" ]]; then echo "verify-sqlite-addon: no better_sqlite3.node under node_modules/.pnpm — nothing to verify"; exit 0; fi
if ! tainted "$addon"; then echo "verify-sqlite-addon: clean ($addon)"; exit 0; fi

echo "verify-sqlite-addon: addon built against node >=24.19 headers ($addon; node $(node -v)) — rebuilding from source" >&2
# 第一招：pnpm rebuild（12.x 真重编 + 刷新 side-effects 缓存）
npm_config_build_from_source=true pnpm rebuild better-sqlite3 >/dev/null 2>&1 || true
addon=$(find_addon)
if tainted "$addon"; then
  # 第二招：npm 源码重建（pnpm 11 的 rebuild 只会重放缓存）
  ( cd server && npm rebuild --build-from-source better-sqlite3 >/dev/null 2>&1 ) || true
  addon=$(find_addon)
fi
if tainted "$addon"; then
  echo "verify-sqlite-addon: STILL tainted after rebuild ($addon; node $(node -v)) — pin node 24.18.1 (apt-get install --allow-downgrades nodejs=24.18.1-1nodesource1 && apt-mark hold nodejs), make sure python3/make/g++ are present, then rebuild (npm rebuild --build-from-source)" >&2
  exit 1
fi
echo "verify-sqlite-addon: rebuilt clean ($addon)"
