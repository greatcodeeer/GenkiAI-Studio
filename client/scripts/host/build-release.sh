#!/usr/bin/env bash
# build-release.sh —— T157 · 把一份发布产物（publish-tenant-source.mjs 的 tar.gz 或已解包目录）
# 构建成一个可切换的 release 目录。cloud-init（新机）与自更新（存量机）走的是同一份脚本 ——
# 自更新跑的是**新产物里的这一份**（host-update-wiring.ts buildReleaseFromArtifact；配方跟产物走，2026-09-29 pluto01）。
# 2-7 起接入端包（client/agent）在产物里是**预构建**的（publish-tenant-source.mjs 把 dist/genkiai-agent.js 等捆好的文件塞进 tar，
# 源码不带）：没有 agent/src 且 dist/version.json 在 ⇒ 不再 `pnpm -C agent build`；agent/src 在（开发树、更老的产物）⇒ 一律现场构建。
#
#   build-release.sh <源 .tar.gz | 源目录> <release 目录>
#
# 在 `<release>.building` 里干活，全部成功才 mv 成 `<release>`：build 失败现网目录零改动
#（自更新据此上报 update_failed）。步骤：解包 → `pnpm install --frozen-lockfile`（只装
# shared/agent/server/web 四个 importer；mobile/relay 在 tar 里只留 package.json 撑住 workspace 形状）
# → 构建 shared/agent/server/web → **删源码只留 dist**（src/ 目录、tsconfig、server/scripts 冒烟）
# → 平台逻辑收权（server/dist、web/dist 750 —— 租户 AI 席位 ubuntu 读不到；bin/、shared/dist、
# node_modules 保持可读，因为 MCP server 与 skills 是 AI 席位要**执行**的）→ 必备件断言（缺则 exit 65）。
set -euo pipefail
# 调用方的 umask 不可依赖：自更新时本脚本由 Studio daemon 拉起，而租户机 provision 为护 studio.env
# `umask 077` 后直接 `pm2 start`，daemon 与它起的一切子进程都继承 077 —— pnpm 装出的 node_modules
# 整树 700，ubuntu 起的 ask-user MCP server 解析不到 @modelcontextprotocol/sdk ⇒ 席位对话里
# 「genkiai-ask-user not connected」（2026-09-03 olaf369 实机，release cbf9b194 有 2862 个 o 不可读项）。
# 这里钉 022；末尾的收权/放行 chmod 仍是最终口径（显式，不猜）。
umask 022
SRC="${1:?source tar.gz or dir}"; OUT="${2:?release dir}"
[[ -e "$SRC" ]] || { echo "source missing: $SRC" >&2; exit 66; }
BUILDING="$OUT.building"
rm -rf "$BUILDING"; mkdir -p "$BUILDING"
if [[ -d "$SRC" ]]; then
  ( cd "$SRC" && tar -cf - . ) | tar -xf - -C "$BUILDING"
else
  tar -xzf "$SRC" -C "$BUILDING"
fi
[[ -f "$BUILDING/version.json" ]] || echo '{"version":"unversioned","sha":"","publishedAt":null}' > "$BUILDING/version.json"
[[ -d "$BUILDING/client/server" && -d "$BUILDING/client/shared" && -d "$BUILDING/client/web" && -d "$BUILDING/client/agent" ]] || { echo "artifact lacks client/{server,shared,web,agent}" >&2; exit 65; }

(
  cd "$BUILDING/client"
  # 2026-09-06 · 关掉 pnpm side-effects 缓存：原生插件（better-sqlite3）每份 release 都用**这台机钉住的 Node 头文件**现编，
  # 不再从 store 里链接别的 Node 版本编出来的产物（供机时 24.20 头文件编的脏插件就是这么被链进每个新 release 的）。代价 ~2 min/次。
  # 2026-09-29 RealTenant · 接入端包（client/agent）随产物走：本机接入端与 unit-helper 从这里起（零第三方依赖，只装 shared）
  pnpm install --frozen-lockfile --filter ./shared --filter ./agent --filter ./server --filter ./web --config.side-effects-cache=false
  # T235 · 原生插件核验：node::ObjectWrap 是头文件类，24.19+ 头文件会把 RemoveEnvironmentCleanupHook(Isolate*) 内联进
  # better_sqlite3.node ⇒ GC 里整进程 SIGABRT（pioneer 2026-09-06 一天 10 次；只换 node 二进制不重建插件照崩）。
  # 2026-09-06 自更新 update_failed 补正：pnpm 的 side-effects 缓存会把供机时编出的脏插件硬链接进每个新 release，
  # 「含符号即 exit 1」等于把所有自更新挡在门外。改为**脏了就地源码重建、刷新缓存，仍脏才拒绝**（脚本随产物下发）。
  bash "$(dirname "${BASH_SOURCE[0]}")/verify-sqlite-addon.sh" "$PWD"
  pnpm -C shared build
  # 2-7 · 接入端包：跳过构建的判据是「这是一份预构建产物」—— 没有 agent/src（publish 不带源码）**且** dist/version.json 在（捆好的包才有）。
  # 不是「dist/genkiai-agent.js 在」：带着过期本地 dist 的开发树也满足那一条，会把旧本体原样发出去。agent/src 在 ⇒ 一律现场构建；
  # 两样都没有 ⇒ 照样去构建、在这里失败（包不全，不产出能切的 release）。
  if [[ ! -d agent/src && -f agent/dist/version.json ]]; then
    echo "agent package prebuilt ($(python3 -c 'import json,sys;v=json.load(open(sys.argv[1]));print(v.get("version"),v.get("sha"))' agent/dist/version.json 2>/dev/null || echo 'unreadable version.json')) — skipping pnpm -C agent build"
  else
    pnpm -C agent build
  fi
  pnpm -C server build
  pnpm -C web build
)

# 源码目录 build 完即删、只留 dist（item (6)）：编译期输入一律不留在机器上。
# **按形状扫，不点名**：点名清单的失效方向是「明天多一个包，它的 src 就静默留在机器上」。
find "$BUILDING/client" -mindepth 2 -maxdepth 2 -type d \( -name src -o -name scripts \) -prune -exec rm -rf {} +
find "$BUILDING/client" -mindepth 1 -maxdepth 2 \( -name "tsconfig*.json" -o -name "vite.config.*" -o -name "*.tsbuildinfo" \) -delete
rm -rf "$BUILDING/client/web/public" "$BUILDING/client/web/index.html"

# `client/scripts` 深度是 2（client/scripts/host），上面的 -mindepth 2 只扫 client/<pkg>/{src,scripts}，
# 所以 client/scripts/host 不受影响；下面这行是它必须还在的断言（少了它 cron 就没脚本可调）。
[[ -x "$BUILDING/client/scripts/host/genkiai-backup.sh" ]] || { echo "release lacks client/scripts/host/genkiai-backup.sh" >&2; exit 65; }

# 收权：平台逻辑只给 genkiai-svc；其余一律 AI 席位可读可执行。**整树放行、再收两个 dist** —— 不点名放行：
# 从前点名 bin / shared dist / scripts，靠 umask 兜其余，daemon 077 下 node_modules 整树 700；补上 node_modules
# 之后又撞 tar 解包出的 shared/package.json 600（ESM 子路径解析要读它）。点名清单的失效方向永远是「漏一个」。
# 与 server/src/config.ts 的 healReleaseModes 同一口径（启动期兜旧脚本构建出的那一代）。
chmod -R a+rX "$BUILDING"
# 控制机（4-1：每个 Space 一个无特权系统用户 gk-slot-<space> 跑同一棵发布树，机器上没有席位 uid 要防）要的是**全员可读**：
# release-switch.sh 传 GENKIAI_RELEASE_READABLE=all ⇒ 不收这两个 dist（收了 ⇒ 每个槽位读不到 dist/main.js、切换后逐个崩）。
# 租户机（席位用户 ubuntu 与平台同机）照旧收 o-rwx。规则只此一处；config.ts healReleaseModes 只在租户机形态跑
if [[ "${GENKIAI_RELEASE_READABLE:-}" != all ]]; then
  chmod -R o-rwx "$BUILDING/client/server/dist" "$BUILDING/client/web/dist"
fi
# client/agent/dist 故意**不**收权：接入端包可读不混淆（RealTenant E4），席位侧工具本来就要以单元身份执行
# client/agent 的文件模式以包清单为准（= git 里的模式；本体由 publisher --add-file 带 0755）—— 这里不许再改：4-4 真机实测，
# 从前一刀切 `chmod +x client/agent/bin/*` 把 internal-url.mjs / pty-relay.py 改成可执行，控制机拿这棵树打的包被工作机 install-agent 按清单拒（EIO）
chmod +x "$BUILDING"/client/scripts/host/*.sh "$BUILDING"/client/server/bin/* 2>/dev/null || true

# 2026-09-29 pluto01 · 可切换 release 的必备件断言：配方坏了（漏装 / 漏构建一个包、形状扫把它的源码删了）就在这里失败，
# 绝不产出一个能被切上去的残缺 release。与 server/src/host-update-wiring.ts 的 RELEASE_REQUIRED_FILES 同一张表（冒烟对拍）。
for f in client/server/dist/main.js client/agent/dist/genkiai-agent.js client/agent/bin/unit-helper.mjs; do
  [[ -f "$BUILDING/$f" ]] || { echo "release lacks $f — refusing to produce a switchable release" >&2; exit 65; }
done

rm -rf "$OUT"
mv "$BUILDING" "$OUT"
python3 -c 'import json,sys;v=json.load(open(sys.argv[1]));print(json.dumps({"release":sys.argv[2],"version":v.get("version"),"sha":v.get("sha")}))' "$OUT/version.json" "$OUT"
