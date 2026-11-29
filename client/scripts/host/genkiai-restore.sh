#!/usr/bin/env bash
# genkiai-restore.sh —— T157 · 从数据卷上的快照把一台（新）租户机的本地盘恢复到快照时刻。
# 只用于同机形态；拆分形态的控制机槽位由 control/slot-restore.sh 还原（4-5，STORAGE.md「拆分形态」），工作机整卷从 EBS 快照恢复。
#
# 前提：这台机已挂上同一块数据卷（同名重开拿回同一块卷是 relay 的既有语义：按 genki:tenant 标签找回），且 Studio
# 已开通（studio.env 在位）。做的事：
#   1. 选快照：--snapshot <file> 或 latest（清单里最新一条 integrity=ok 的；清单缺失就按文件名最新）
#   2. 再跑一次 integrity_check —— 没有复核过的快照不往生产盘上放
#   3. 停 Studio（pm2，--no-service 跳过）→ 快照覆盖 studio.db（连带删 -wal/-shm）
#      → platform/backup/ 下的小目录 rsync 回本地盘 → 起 Studio。
#      停不下来（pm2 缺失 / stop 失败）⇒ **退 69 拒绝动盘**；停下来之后任何失败都由 EXIT trap 把服务拉回来。
# 环境同 genkiai-backup.sh（STUDIO_DATA_DIR / GENKIAI_TENANT_ROOT / GENKIAI_SNAPSHOTS_DIR / GENKIAI_BACKUP_DIR / GENKIAI_VAULT_BASE）。
# 2026-09-24 洞 4 · 平台保险库在（`<base>/vault.enabled`）⇒ 快照与镜像只从保险库取；动手前先跑一次
# `genkiai-backup.sh --migrate-only`，把老机器还没搬过来的卷内老落点（platform/snapshots 等）收进保险库。
# 保险库没挂上 ⇒ 退 74，不退回卷内 platform/。
# 用法：genkiai-restore.sh [--snapshot <file>|latest] [--env <studio.env>] [--no-service] [--pm2-name <name>]
# 输出：最后一行 JSON（snapshot/restoredDb/restoredItems/service）。
set -euo pipefail

SNAPSHOT="latest"; ENV_FILE="${GENKIAI_STUDIO_ENV:-}"; NO_SERVICE=0; PM2_NAME="${GENKIAI_PM2_NAME:-}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --snapshot) SNAPSHOT="$2"; shift 2;;
    --env) ENV_FILE="$2"; shift 2;;
    --no-service) NO_SERVICE=1; shift;;
    --pm2-name) PM2_NAME="$2"; shift 2;;
    *) echo "unknown flag: $1" >&2; exit 64;;
  esac
done
if [[ -z "$ENV_FILE" && -f /opt/genkiai-studio/studio.env ]]; then ENV_FILE=/opt/genkiai-studio/studio.env; fi
if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  while IFS='=' read -r k v; do
    [[ -z "$k" || "$k" == \#* ]] && continue
    case "$k" in STUDIO_DATA_DIR|GENKIAI_TENANT_ROOT|GENKIAI_SNAPSHOTS_DIR|GENKIAI_BACKUP_DIR|STUDIO_RELAY_TENANT|STUDIO_LIBRARY_ROOT|STUDIO_PROJECTS_ROOT|GENKIAI_LIBRARY_BACKUP_DIR|STUDIO_SHARED_ROOT|GENKIAI_SHARED_BACKUP_DIR|STUDIO_UID_ISOLATION)
      if [[ -z "${!k:-}" ]]; then export "$k=$v"; fi;;
    esac
  done < "$ENV_FILE"
fi
DATA_DIR="${STUDIO_DATA_DIR:?STUDIO_DATA_DIR unset}"
# 保险库判据与 genkiai-backup.sh / server/src/config.ts platformVaultRoot 同一条
VAULT_BASE="${GENKIAI_VAULT_BASE:-/var/lib/genkiai-platform}"
VAULT=""
[[ -e "$VAULT_BASE/vault.enabled" ]] && VAULT="$VAULT_BASE/vault"
if [[ -n "$VAULT" ]]; then
  [[ -f "$VAULT/.genkiai-platform-vault" ]] || { echo "platform vault not mounted: $VAULT (no .genkiai-platform-vault) — refusing to fall back to the tenant volume's platform/ dir" >&2; exit 74; }
  SNAP_DIR="$VAULT/snapshots"; BACKUP_DIR="$VAULT/backup"
else
  SNAP_DIR="${GENKIAI_SNAPSHOTS_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/snapshots}}"
  BACKUP_DIR="${GENKIAI_BACKUP_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/backup}}"
fi
[[ -n "$SNAP_DIR" && -n "$BACKUP_DIR" ]] || { echo "need GENKIAI_TENANT_ROOT or GENKIAI_SNAPSHOTS_DIR+GENKIAI_BACKUP_DIR" >&2; exit 64; }
# T166 · 公司知识库：判据与 genkiai-backup.sh 完全同一条（库根 + 兄弟落点）
LIB_DIR="${STUDIO_LIBRARY_ROOT:-}"
if [[ -z "$LIB_DIR" && -n "${STUDIO_PROJECTS_ROOT:-}" ]]; then LIB_DIR="$(dirname "$STUDIO_PROJECTS_ROOT")/library"; fi
LIB_BACKUP_DIR="${GENKIAI_LIBRARY_BACKUP_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/library-backup}}"
[[ -n "$VAULT" ]] && LIB_BACKUP_DIR="$VAULT/library-backup"
# 2026-09-17 · 共享域：判据与 genkiai-backup.sh 完全同一条（共享根 + 兄弟落点）
SHARED_DIR="${STUDIO_SHARED_ROOT:-}"
if [[ -z "$SHARED_DIR" && -n "${STUDIO_PROJECTS_ROOT:-}" ]]; then SHARED_DIR="$(dirname "$STUDIO_PROJECTS_ROOT")/shared"; fi
SHARED_BACKUP_DIR="${GENKIAI_SHARED_BACKUP_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/shared-backup}}"
[[ -n "$VAULT" ]] && SHARED_BACKUP_DIR="$VAULT/shared-backup"
SQLITE="${GENKIAI_SQLITE3:-sqlite3}"; RSYNC="${GENKIAI_RSYNC:-rsync}"
[[ -n "$PM2_NAME" ]] || PM2_NAME="genkiai-studio${STUDIO_RELAY_TENANT:+-$STUDIO_RELAY_TENANT}"

# 老落点先收进保险库（一次性；已搬过 / 没有老落点时是空操作）。失败不拦还原：保险库里已有的照样能用，拿不到快照下面会退 66
if [[ -n "$VAULT" ]]; then
  "$(dirname "$0")/genkiai-backup.sh" --migrate-only ${ENV_FILE:+--env "$ENV_FILE"} >&2 || echo "warn: legacy migration into the platform vault failed (continuing with what the vault has)" >&2
fi

if [[ "$SNAPSHOT" == "latest" ]]; then
  # 清单里的路径只认快照目录**里面**的（清单是可写文件：老布局下席位就改得了，别让它指到目录外一份自造的库）
  SNAPSHOT=$(python3 - "$SNAP_DIR/manifest.json" "$SNAP_DIR" <<'PY'
import json, sys, os
try:
    m = json.load(open(sys.argv[1], encoding="utf-8"))
    base = os.path.realpath(sys.argv[2])
    for e in m.get("snapshots", []):
        if not isinstance(e, dict):
            continue
        f = e.get("file")
        if e.get("integrity") == "ok" and isinstance(f, str) and f and os.path.dirname(os.path.realpath(f)) == base and os.path.isfile(f):
            print(f); break
except Exception:
    pass
PY
)
  if [[ -z "$SNAPSHOT" ]]; then SNAPSHOT=$(ls -1 "$SNAP_DIR"/studio-*.db 2>/dev/null | sort -r | head -n 1 || true); fi
fi
[[ -n "$SNAPSHOT" && -f "$SNAPSHOT" ]] || { echo "no restorable snapshot under $SNAP_DIR" >&2; exit 66; }

# `|| true`：坏快照上 sqlite3 自己就非 0 退出，set -e 会让脚本带着 sqlite 的退出码死在这里，
# 运维看到的是一句裸报错而不是"这份快照不能用"。判据必须由下面这行给出。
CHECK=$("$SQLITE" "$SNAPSHOT" "PRAGMA integrity_check" 2>&1 | head -c 200 || true)
[[ "$CHECK" == "ok" ]] || { echo "snapshot failed integrity_check: $CHECK" >&2; exit 65; }

# 停服务这一步是**闸不是尽力而为**：下面要删 -wal/-shm 并整个换掉 studio.db，
# 而 SQLite 的库在被打开时换掉 = 现役连接写进一个已经不存在的 inode、WAL 对不上 → 静默损坏。
# 所以 pm2 不在、或该进程存在却停不下来，一律拒绝动盘（真的没在跑就传 --no-service）。
SERVICE="skipped"
if [[ "$NO_SERVICE" == 0 ]]; then
  command -v pm2 >/dev/null 2>&1 || { echo "pm2 not found — refusing to replace a database that may still be open (pass --no-service if Studio is definitely not running)" >&2; exit 69; }
  if pm2 describe "$PM2_NAME" >/dev/null 2>&1; then
    pm2 stop "$PM2_NAME" >/dev/null 2>&1 || { echo "pm2 stop $PM2_NAME failed — refusing to replace a database that is still open" >&2; exit 69; }
    SERVICE="stopped"
  else
    # 新机挂回旧卷的正常形态：Studio 还没被 pm2 接管过，没有连接握着这个库
    SERVICE="not-running"
  fi
fi
# 停下来之后**任何**失败（rsync 炸、set -e 早退）都得把服务拉回来，不能把机器留在停机态
restart_if_stopped() {
  if [[ "$SERVICE" == "stopped" ]]; then
    pm2 start "$PM2_NAME" >/dev/null 2>&1 && SERVICE="restarted" || SERVICE="start-failed"
  fi
}
trap restart_if_stopped EXIT

mkdir -p "$DATA_DIR"
rm -f "$DATA_DIR/studio.db-wal" "$DATA_DIR/studio.db-shm"
cp -f "$SNAPSHOT" "$DATA_DIR/studio.db.restoring"
mv -f "$DATA_DIR/studio.db.restoring" "$DATA_DIR/studio.db"

RESTORED=()
if [[ -d "$BACKUP_DIR" ]]; then
  for entry in "$BACKUP_DIR"/* "$BACKUP_DIR"/.[!.]*; do
    [[ -e "$entry" ]] || continue
    name=$(basename "$entry")
    if [[ -d "$entry" ]]; then
      mkdir -p "$DATA_DIR/$name"
      "$RSYNC" -a --delete "$entry/" "$DATA_DIR/$name/"
    else
      "$RSYNC" -a "$entry" "$DATA_DIR/$name"
    fi
    RESTORED+=("$name")
  done
fi

# T166 · 公司知识库回灌：库不在 dataDir 下，上面的循环覆盖不到它 —— 漏了这步，
# 还原出的租户机就是一个丢了全部公司资料的失忆实例
if [[ -n "$LIB_DIR" && -n "$LIB_BACKUP_DIR" && -d "$LIB_BACKUP_DIR" ]]; then
  mkdir -p "$LIB_DIR"
  "$RSYNC" -a --delete "$LIB_BACKUP_DIR/" "$LIB_DIR/"
  RESTORED+=("library")
fi

# 2026-09-17 · 共享域回灌：与库同理，不在 dataDir 下 —— 漏了这步，成员项目的共用凭据 / 上下文 / 日志全没了。
# 放在库之后：set -e 下这一步失败也不会跳过库回灌。
if [[ -n "$SHARED_DIR" && -n "$SHARED_BACKUP_DIR" && -d "$SHARED_BACKUP_DIR" ]]; then
  mkdir -p "$SHARED_DIR"
  "$RSYNC" -a --delete "$SHARED_BACKUP_DIR/" "$SHARED_DIR/"
  RESTORED+=("shared")
fi

# 2026-09-25 · W7（决议 41 ⑤）· uid 隔离开着：rsync 回灌只还原内容，不还原「按登记表的属主」（projects/<id> 归 gk-p-<n> 0700、
# shared/<id> 归 gk-d-<n> 2770、uploads 分区 2750 …）—— 按保险库里的登记表镜像 uids.json 逐单元 / 逐域重跑根助手（幂等：顶层已对
# 一个 stat 就走；退役的单元跳过）。任一失败不中断：服务照样重启（启动时 allocateAll / reconcileDomains 是第二道自愈），
# 回执 ownership.failed 列出来、进程退 70 —— 调用方（备份面板 / 演练脚本）看得见「还原成了但属主没全纠回」。
OWN_UNITS=0; OWN_DOMAINS=0; OWN_FAILED=()
if [[ "${STUDIO_UID_ISOLATION:-off}" == on ]]; then
  UIDS_JSON="${VAULT:+$VAULT/uids.json}"
  UNIT_ADMIN="${GENKIAI_UNIT_ADMIN:-/usr/local/sbin/genkiai-unit-admin}"
  if [[ -z "$UIDS_JSON" || ! -f "$UIDS_JSON" ]]; then
    OWN_FAILED+=("uids.json missing: ${UIDS_JSON:-<no platform vault>}")
  elif [[ ! -x "$UNIT_ADMIN" ]]; then
    OWN_FAILED+=("unit admin helper missing: $UNIT_ADMIN")
  else
    # GENKIAI_SUDO 只给本机冒烟换掉 sudo（与 GENKIAI_RSYNC / GENKIAI_SQLITE3 同款）；生产上不设
    if [[ $EUID -eq 0 ]]; then ADMIN_RUN=("$UNIT_ADMIN"); else ADMIN_RUN=("${GENKIAI_SUDO:-sudo}" -n "$UNIT_ADMIN"); fi
    # 登记表 → 行（kind\tnum\tid）：producer 先整段跑完、退出码入账（审 #1 [2]：解析得开但 units 不是数组 / 行不是对象 /
    # python 缺席或自己炸了，都不许悄悄变成「没有单元可纠」的成功回执）；坏行以 "?" 开头进 failed，不拿垃圾去调助手
    PRODUCER_RC=0
    OWN_ROWS="$(python3 - "$UIDS_JSON" <<'PY'
import json, sys
try:
    doc = json.load(open(sys.argv[1], encoding="utf-8"))
    units = doc.get("units") if isinstance(doc, dict) else None
    if not isinstance(units, list):
        raise ValueError("units is not a list")
except Exception as err:
    print("?", "0", f"uids.json unreadable: {err}", sep="\t")
    sys.exit(0)
for u in units:
    row = json.dumps(u, ensure_ascii=False)[:120]
    if not isinstance(u, dict):
        print("?", "0", f"bad registry row: {row}", sep="\t")
        continue
    if u.get("deletedAt"):
        continue
    kind, num, uid_id = u.get("kind"), u.get("num"), u.get("id")
    if (kind not in ("p", "s", "d") or not isinstance(num, int) or isinstance(num, bool) or num < 1
            or not isinstance(uid_id, str) or not uid_id or any(c in uid_id for c in "\t\r\n")):
        print("?", "0", f"bad registry row: {row}", sep="\t")
        continue
    print(kind, num, uid_id, sep="\t")
PY
)" || PRODUCER_RC=$?
    [[ $PRODUCER_RC -eq 0 ]] || OWN_FAILED+=("registry producer failed: exit $PRODUCER_RC")
    while IFS=$'\t' read -r kind num id; do
      [[ -n "$kind" ]] || continue
      if [[ "$kind" == "?" ]]; then
        OWN_FAILED+=("$id")   # 登记表本身读不了 / 坏行：记进 failed
      elif [[ "$kind" == d ]]; then
        if "${ADMIN_RUN[@]}" domain create "$num" "$id" >/dev/null 2>&1; then OWN_DOMAINS=$((OWN_DOMAINS + 1)); else OWN_FAILED+=("domain $num $id"); fi
      else
        if "${ADMIN_RUN[@]}" unit create "$kind" "$num" "$id" >/dev/null 2>&1; then OWN_UNITS=$((OWN_UNITS + 1)); else OWN_FAILED+=("unit $kind $num $id"); fi
      fi
    done <<< "$OWN_ROWS"
  fi
fi

restart_if_stopped   # 正常路径也走同一个函数；走过之后 SERVICE 不再是 stopped，EXIT trap 便是空操作

OWN_FAILED_LINES=$(printf '%s\n' "${OWN_FAILED[@]:-}")
OWN_UNITS="$OWN_UNITS" OWN_DOMAINS="$OWN_DOMAINS" OWN_FAILED_LINES="$OWN_FAILED_LINES" OWN_ON="${STUDIO_UID_ISOLATION:-off}" \
  python3 - "$SNAPSHOT" "$DATA_DIR/studio.db" "$SERVICE" "${RESTORED[@]:-}" <<'PY'
import json, os, sys
snap, db, service, *items = sys.argv[1:]
out = {"snapshot": snap, "restoredDb": db, "restoredItems": [i for i in items if i], "service": service}
if os.environ.get("OWN_ON") == "on":
    failed = [l for l in os.environ.get("OWN_FAILED_LINES", "").split("\n") if l]
    out["ownership"] = {"units": int(os.environ["OWN_UNITS"]), "domains": int(os.environ["OWN_DOMAINS"]), "failed": failed}
print(json.dumps(out, ensure_ascii=False))
PY
[[ ${#OWN_FAILED[@]} -eq 0 ]] || exit 70
