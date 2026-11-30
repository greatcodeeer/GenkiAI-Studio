#!/usr/bin/env bash
# genkiai-backup.sh —— T157 · 租户机的一班快照（随发布产物下发，cron 以 genkiai-svc 跑，Studio 的
# 「立即备份」与自更新切换前的回退快照也调它 —— 班次、清单、入口三者**同一份脚本**）。
# 只用于同机形态（租户机 / 旧形态 Space）。拆分形态（4-5）：控制机槽位由 control/slot-backup.sh 备（STORAGE.md「拆分形态」），
# 工作机上没有 studio.db、没有保险库、不跑本脚本 —— 租户真身照旧靠数据卷的 EBS 日快照。
#
# 一班 = VACUUM INTO 临时名 → integrity_check → 合格才改成正式名并登记清单 → 小目录 rsync →
#        只裁剪 integrity 合格的正式快照（最多留 14 份 = 12h 两班 × 7 天）。
# 坏的绝不顶掉好的：integrity 非 ok / VACUUM 失败 ⇒ 临时文件删除、既有快照一个字节不动、
# 清单记一条 failed、「最近一次成功时间」不变、退出码 2。
#
# 用法：genkiai-backup.sh [--trigger cron|manual|pre-update] [--env <studio.env>] [--migrate-only]
# 环境（缺省从 studio.env 取；全部可用 env 覆盖，本机 mkdtemp 布局就能真跑）：
#   STUDIO_DATA_DIR        studio.db 所在（本地盘）
#   GENKIAI_TENANT_ROOT      数据卷挂载点；老布局下快照落 <root>/platform/snapshots，小目录落 <root>/platform/backup
#   GENKIAI_SNAPSHOTS_DIR / GENKIAI_BACKUP_DIR   老布局下直接指定落点（覆盖上面推导）
#   GENKIAI_VAULT_BASE       平台保险库的根（缺省 /var/lib/genkiai-platform；只给本机冒烟换根）。
#                          2026-09-24 洞 4：`<base>/vault.enabled` 在（root 侧 genkiai-host-migrate 挂好保险库后才落；
#                          保险库 = 卷内 .platform 的 bind 挂载）⇒ 快照 / 小目录 / 库 / 共享域的备份
#                          **全部**落 `<base>/vault/`，上面的落点变量一概不认 —— 卷内 platform/ 席位读得到也改得了（平台 DB
#                          全量副本 + 数据目录里的凭据）。保险库挂载掉了（挂载内的 .genkiai-platform-vault 不在）就**拒绝写**，
#                          绝不退回 platform/。头一回进保险库模式时把老落点的快照搬进来（一次性，清单路径跟着改写）；老镜像等保险库里
#                          同一份镜像头一回同步成功后删掉。`--migrate-only` 只搬快照 + 在保险库还没有镜像时拷一份老镜像
#                         （genkiai-restore.sh 在新机上先调它），不跑班次。
#   GENKIAI_BACKUP_KEEP      保留份数（缺省 14）
#   GENKIAI_BACKUP_EXCLUDE   额外排除的 rsync 模式（空格分隔）。**备份是「默认全带、按名排除」**：
#                          白名单那种写法（只备点名的几个目录）会把没人想起来的东西静默漏掉 ——
#                          实测 data/ 里就躺着遗留 mcp-config.json、APNs 私钥 AuthKey_*.p8、
#                          genkiai-space-deploy 私钥，一个都不在任何人写下的名单里。缺省排除只有
#                          studio.db 三件套（快照那一半已经备了）、日志、朗读缓存 speech-cache/（能重新合成）、socket、锁与临时文件。
#   GENKIAI_SQLITE3 / GENKIAI_RSYNC   二进制路径（缺省 PATH 里的）
# 输出：最后一行是一段 JSON（id/at/file/bytes/integrity/trigger/durationMs/error），供调用方解析。
set -uo pipefail

TRIGGER="cron"
ENV_FILE="${GENKIAI_STUDIO_ENV:-}"
MIGRATE_ONLY=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --trigger) TRIGGER="$2"; shift 2;;
    --env) ENV_FILE="$2"; shift 2;;
    --migrate-only) MIGRATE_ONLY=1; shift;;
    *) echo "unknown flag: $1" >&2; exit 64;;
  esac
done
case "$TRIGGER" in cron|manual|pre-update) ;; *) echo "bad --trigger: $TRIGGER" >&2; exit 64;; esac

# studio.env 只补缺：显式 env 永远优先（本机冒烟靠这一条注入临时布局）
if [[ -z "$ENV_FILE" && -f /opt/genkiai-studio/studio.env ]]; then ENV_FILE=/opt/genkiai-studio/studio.env; fi
if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  while IFS='=' read -r k v; do
    [[ -z "$k" || "$k" == \#* ]] && continue
    case "$k" in STUDIO_DATA_DIR|GENKIAI_TENANT_ROOT|GENKIAI_SNAPSHOTS_DIR|GENKIAI_BACKUP_DIR|GENKIAI_BACKUP_KEEP|STUDIO_LIBRARY_ROOT|STUDIO_PROJECTS_ROOT|GENKIAI_LIBRARY_BACKUP_DIR|STUDIO_SHARED_ROOT|GENKIAI_SHARED_BACKUP_DIR)
      if [[ -z "${!k:-}" ]]; then export "$k=$v"; fi;;
    esac
  done < "$ENV_FILE"
fi

DATA_DIR="${STUDIO_DATA_DIR:-}"
[[ -n "$DATA_DIR" ]] || { echo "STUDIO_DATA_DIR unset" >&2; exit 64; }
# T166 · 公司知识库（library）：dataDir 之外的第二个覆盖面 —— 它在 repo 外又不在 data/ 下，
# 漏掉则还原出的租户机丢失全部公司资料。根的判据与 Studio config 同一条：
# STUDIO_LIBRARY_ROOT 显式 > dirname(STUDIO_PROJECTS_ROOT)/library；两者都没有 ⇒ 无库层，跳过。
LIB_DIR="${STUDIO_LIBRARY_ROOT:-}"
if [[ -z "$LIB_DIR" && -n "${STUDIO_PROJECTS_ROOT:-}" ]]; then LIB_DIR="$(dirname "$STUDIO_PROJECTS_ROOT")/library"; fi
# 2026-09-17 · 共享域（shared/）：第三个覆盖面，判据与 Studio config 同一条两步规则：
# STUDIO_SHARED_ROOT 显式 > dirname(STUDIO_PROJECTS_ROOT)/shared；两者都没有 ⇒ 无共享层，跳过。
SHARED_DIR="${STUDIO_SHARED_ROOT:-}"
if [[ -z "$SHARED_DIR" && -n "${STUDIO_PROJECTS_ROOT:-}" ]]; then SHARED_DIR="$(dirname "$STUDIO_PROJECTS_ROOT")/shared"; fi
# 落点：库与共享域的备份都是 backup 的**兄弟**目录，绝不能放进 $BACKUP_DIR —— 还原把 $BACKUP_DIR/ 整个灌回
# dataDir，混进去就会被错误地还原到 data/ 下。
# 2026-09-24 洞 4 · 保险库判据与 server/src/config.ts platformVaultRoot 同一条（`vault.enabled` 由 root 落，席位碰不到）。
VAULT_BASE="${GENKIAI_VAULT_BASE:-/var/lib/genkiai-platform}"
VAULT=""
[[ -e "$VAULT_BASE/vault.enabled" ]] && VAULT="$VAULT_BASE/vault"
LEGACY_SNAP=""; LEGACY_BACKUP=""; LEGACY_LIB_BACKUP=""; LEGACY_SHARED_BACKUP=""
if [[ -n "$VAULT" ]]; then
  SNAP_DIR="$VAULT/snapshots"; BACKUP_DIR="$VAULT/backup"
  LIB_BACKUP_DIR="$VAULT/library-backup"; SHARED_BACKUP_DIR="$VAULT/shared-backup"
  # 老落点只按租户根推，**不认**显式落点变量：Studio 的 BackupService 把它自己算好的（= 保险库）目录经
  # GENKIAI_SNAPSHOTS_DIR 传进来，认了就把保险库当成了老落点
  if [[ -n "${GENKIAI_TENANT_ROOT:-}" ]]; then
    LEGACY_SNAP="$GENKIAI_TENANT_ROOT/platform/snapshots"; LEGACY_BACKUP="$GENKIAI_TENANT_ROOT/platform/backup"
    LEGACY_LIB_BACKUP="$GENKIAI_TENANT_ROOT/platform/library-backup"; LEGACY_SHARED_BACKUP="$GENKIAI_TENANT_ROOT/platform/shared-backup"
  fi
  if [[ ! -f "$VAULT/.genkiai-platform-vault" ]]; then
    echo "{\"integrity\":\"failed\",\"error\":\"platform vault not mounted: $VAULT (no .genkiai-platform-vault) — refusing to fall back to the tenant volume's platform/ dir\"}"
    exit 74
  fi
else
  SNAP_DIR="${GENKIAI_SNAPSHOTS_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/snapshots}}"
  BACKUP_DIR="${GENKIAI_BACKUP_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/backup}}"
  LIB_BACKUP_DIR="${GENKIAI_LIBRARY_BACKUP_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/library-backup}}"
  SHARED_BACKUP_DIR="${GENKIAI_SHARED_BACKUP_DIR:-${GENKIAI_TENANT_ROOT:+$GENKIAI_TENANT_ROOT/platform/shared-backup}}"
fi
[[ -n "$SNAP_DIR" && -n "$BACKUP_DIR" ]] || { echo "need GENKIAI_TENANT_ROOT or GENKIAI_SNAPSHOTS_DIR+GENKIAI_BACKUP_DIR" >&2; exit 64; }
KEEP="${GENKIAI_BACKUP_KEEP:-14}"
# 默认排除只有三类，其余**一律带上**：
#  ① studio.db 三件套 —— 快照那一半已经备了，再 rsync 一份会和快照互相打架；
#  ② 日志 / socket / 锁 / 临时文件 —— 噪音；
#  ③ **全平台共用的凭据**。这一条是安全判据不是洁癖：备份落点在租户的数据卷上（bind 进保险库的
#     卷内目录，纵深仍在）。凡是
#     「泄漏一次伤及所有租户」的
#     东西都不许写进去：保险库清单里的 secrets 文件（vault.ts）装的是**全体租户共用**的 Google client secret 与
#     翻译网关 key，AuthKey_*.p8 是 APNs 私钥。它们也不需要备 —— 开通脚本每次建机都从
#     relay 侧的开通输入重写一份，还原后照样在位。租户**自己**的绑定凭据（GitHub deploy key、
#     云凭据、CLI 登录态）住在租户自己的目录里，不在这条排除线上，照备不误。
#     （2026-09-24 洞 4 起有保险库的机器落点改进保险库，席位够不着；这条线仍留着 —— 纵深。）
# 全平台共用密钥文件的名字只在 server/src/vault.ts（4-5 唯一清单）—— 这里经 node 读发布树里的 dist，不另写一份字面量（smoke:slot-backup-restore V 守）
VAULT_SECRETS="$(node -e 'import(require("node:url").pathToFileURL(process.argv[1]).href).then((m) => process.stdout.write(m.VAULT_FILES.secrets))' "$(dirname "${BASH_SOURCE[0]}")/../../server/dist/vault.js")" || { echo "cannot read the vault list (client/server/dist/vault.js next to this script)" >&2; exit 70; }
EXCLUDE_DEFAULT="studio.db studio.db-wal studio.db-shm *.log logs/ speech-cache/ *.sock .backup.lock *.part *.tmp restart-after-boot.marker $VAULT_SECRETS AuthKey_*.p8 genkiai-space-deploy genkiai-space-deploy.pub"
EXCLUDE="$EXCLUDE_DEFAULT ${GENKIAI_BACKUP_EXCLUDE:-}"
SQLITE="${GENKIAI_SQLITE3:-sqlite3}"
RSYNC="${GENKIAI_RSYNC:-rsync}"
# 镜像一律不带属主 / 属组：镜像只由 genkiai-svc 读写，属主属组没有保留的意义；落点若强制属主属组（chgrp EPERM ⇒
# rsync 退出 23），带了反而会把整班镜像记成失败
MIRROR_OPTS=(-a --no-owner --no-group)
DB="$DATA_DIR/studio.db"
MANIFEST="$SNAP_DIR/manifest.json"

mkdir -p "$SNAP_DIR" "$BACKUP_DIR"

# 互斥：两班撞上（cron 与「立即备份」同时）只跑一班；锁目录超过 2h 视为陈尸
LOCK="$SNAP_DIR/.backup.lock"
if ! mkdir "$LOCK" 2>/dev/null; then
  if [[ -n "$(find "$LOCK" -maxdepth 0 -mmin +120 2>/dev/null)" ]]; then rm -rf "$LOCK"; mkdir "$LOCK" || exit 75;
  else echo '{"integrity":"failed","error":"another backup run holds the lock"}'; exit 75; fi
fi
trap 'rm -rf "$LOCK"' EXIT

# ── 2026-09-24 洞 4 · 老落点（卷内 platform/）→ 保险库。只在保险库模式、且保险库里还没记 .legacy-migrated 时动 ──────
# 快照：头一回把老目录的正式快照拷进来、清单合并（路径改写到保险库、条目逐字段消毒）、老文件删掉，然后落
#   .legacy-snapshots-imported —— 此后**再也不读**老目录：席位随时能往那里放一份自造的 sqlite，反复导入就等于让它
#   往保险库里塞「最新快照」。老目录的锁还新鲜（< 2h：切换那一刻老一代脚本可能正跑着一班）⇒ 这一轮先不搬。
# 镜像（backup / library-backup / shared-backup）：班次模式下保险库里那份镜像**从源**同步成功之后才删老镜像（源在就不从老镜像拷：
#   那份席位改得了）。源不在了才从老镜像拷（不带符号链接）：--migrate-only（新机还原）拷完老镜像留着；班次里库 / 共享域源已被删
#   （adopt_orphan_mirror）拷完才删。保险库那份镜像完整同步过一次（从源或从老镜像）才在镜像目录旁落 .<名>.complete，
#   没这个记号就不认它是完整的：半截失败的拷贝下一班续拷，老镜像只在有记号之后删。都处理完落 .legacy-migrated，此后整段跳过。
# 老目录席位可写：导入与删除一律按目录 fd 逐级 O_NOFOLLOW 打开（vault_py），席位把 platform/ 换成符号链接也引不到别处去。
MIGRATION_NOTE=""
note() { MIGRATION_NOTE="${MIGRATION_NOTE:+$MIGRATION_NOTE; }$1"; }
vault_py() {
  python3 - "$@" <<'PY'
import calendar, json, os, re, stat, sys, tempfile, time

def open_under(root, rel):
    """root/rel 的目录 fd；root 之下每一级都 O_NOFOLLOW（是符号链接就 ELOOP 抛出）。不存在 ⇒ None。"""
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in rel.split("/"):
            nfd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nfd
        return fd
    except FileNotFoundError:
        os.close(fd)
        return None
    except BaseException:
        os.close(fd)
        raise

def rmtree_at(parent, name):
    try:
        st = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            for n in os.listdir(fd):
                rmtree_at(fd, n)
        finally:
            os.close(fd)
        os.rmdir(name, dir_fd=parent)
    else:
        os.unlink(name, dir_fd=parent)

def read_json_at(dirfd, name, cap=4 << 20):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dirfd)
    except OSError:
        return {}
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > cap:
            return {}
        with os.fdopen(os.dup(fd), "rb") as f:
            m = json.loads(f.read().decode("utf-8"))
        return m if isinstance(m, dict) else {}
    except Exception:
        return {}
    finally:
        os.close(fd)

def import_snapshots(root, vault_snap, vault_backup, marker):
    name_re = re.compile(r"^studio-(\d{8})-(\d{6})\.db$")
    id_re = re.compile(r"^studio-\d{8}-\d{6}$")
    now = time.time()
    now_ms = int(now * 1000)
    os.makedirs(vault_snap, exist_ok=True)
    src = open_under(root, "platform/snapshots")
    imported, skipped, legacy_m = [], [], {}
    if src is not None:
        try:
            for n in sorted(os.listdir(src)):
                m = name_re.match(n)
                if not m:
                    continue
                # 名字形状对、日期却不存在（studio-20261399-…）⇒ 只跳过这一份：一个坏名字不许卡死整次搬迁
                try:
                    ts = calendar.timegm(time.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S"))
                except (ValueError, OverflowError):
                    skipped.append(n)
                    continue
                # 晚于此刻的「快照」只可能是造的（本班新快照在导入之后才起名）：导进来会在按名裁剪里把本班真快照挤掉
                if ts > now:
                    skipped.append(n)
                    continue
                try:
                    ifd = os.open(n, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=src)
                except OSError:
                    skipped.append(n)
                    continue
                try:
                    if not stat.S_ISREG(os.fstat(ifd).st_mode):
                        skipped.append(n)
                        continue
                    dest = os.path.join(vault_snap, n)
                    if not os.path.exists(dest):
                        tmp = os.path.join(vault_snap, "." + n + ".import")
                        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600), "wb") as out:
                            while True:
                                b = os.read(ifd, 1 << 20)
                                if not b:
                                    break
                                out.write(b)
                            out.flush()
                            os.fsync(out.fileno())
                        os.replace(tmp, dest)
                    imported.append(n)
                finally:
                    os.close(ifd)
            legacy_m = read_json_at(src, "manifest.json")
        except BaseException:
            os.close(src)
            raise
    got = set(imported)
    cleaned = []
    for e in legacy_m.get("snapshots", []) if isinstance(legacy_m.get("snapshots"), list) else []:
        if not isinstance(e, dict) or not isinstance(e.get("id"), str) or not id_re.match(e["id"]):
            continue
        at = e.get("at")
        if not isinstance(at, int) or isinstance(at, bool) or at < 0 or at > now_ms:
            continue
        integ = e.get("integrity") if e.get("integrity") in ("ok", "failed") else "failed"
        fname = e["id"] + ".db"
        c = {
            "id": e["id"], "at": at,
            "file": os.path.join(vault_snap, fname) if integ == "ok" and fname in got else "",
            "bytes": e["bytes"] if isinstance(e.get("bytes"), int) and not isinstance(e.get("bytes"), bool) else 0,
            "integrity": integ,
            "trigger": e["trigger"] if e.get("trigger") in ("cron", "manual", "pre-update") else "cron",
            "durationMs": e["durationMs"] if isinstance(e.get("durationMs"), int) and not isinstance(e.get("durationMs"), bool) else 0,
            "legacy": True,
        }
        if isinstance(e.get("error"), str) and e["error"]:
            c["error"] = e["error"][:300]
        if integ == "ok" and not c["file"]:
            c["pruned"] = True
        cleaned.append(c)
    mpath = os.path.join(vault_snap, "manifest.json")
    try:
        with open(mpath, encoding="utf-8") as f:
            vm = json.load(f)
        if not isinstance(vm, dict):
            vm = {}
    except Exception:
        vm = {}
    existing = [x for x in vm.get("snapshots", []) if isinstance(x, dict)] if isinstance(vm.get("snapshots"), list) else []
    ids = {x.get("id") for x in existing}
    merged = existing + [c for c in cleaned if c["id"] not in ids]
    merged.sort(key=lambda x: x["at"] if isinstance(x.get("at"), int) else 0, reverse=True)
    # lastSuccessAt 不信老清单里的那个数（席位改得了）：取保险库自己的，和真导进来的合格快照里最新的
    lasts = [vm["lastSuccessAt"]] if isinstance(vm.get("lastSuccessAt"), int) else []
    lasts += [c["at"] for c in cleaned if c["integrity"] == "ok" and c["file"]]
    out = dict(vm)
    out["snapshots"] = merged[:60]
    out["lastSuccessAt"] = max(lasts) if lasts else None
    out["location"] = {"ap": vault_snap, "backupDir": vault_backup}
    fd, tmp = tempfile.mkstemp(prefix=".manifest.", dir=vault_snap)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    os.replace(tmp, mpath)
    # 记账先于删除：标记落下之后再也不读老目录 —— 删到一半失败、席位趁机往里放一份，下一班也不会把它导进来
    with open(marker, "w", encoding="utf-8") as f:
        json.dump({"at": now_ms, "imported": imported, "skipped": skipped}, f)
    msg = f"legacy snapshots imported: {len(imported)}" + (f" (skipped {len(skipped)})" if skipped else "")
    # 然后整个老快照目录连根拔掉（正式快照、老清单、没收尾的 .part —— 半份 DB 也是 DB —— 以及席位往里放的、上面跳过的
    # 东西；这个目录从此退役）。fd 逐级走、不跟符号链接；删不掉只记一笔，之后的班次接着删（drop_legacy_mirror）
    if src is not None:
        os.close(src)
        try:
            pfd = open_under(root, "platform")
            if pfd is not None:
                try:
                    rmtree_at(pfd, "snapshots")
                finally:
                    os.close(pfd)
        except OSError as err:
            msg += f"; legacy platform/snapshots not removed: {type(err).__name__}: {err}"
    print(msg)

def main(mode, *args):
    if mode == "import-snapshots":
        import_snapshots(*args[:4])
    elif mode == "rmtree":
        parent, name = os.path.split(args[1])
        pfd = open_under(args[0], parent)
        if pfd is not None:
            try:
                rmtree_at(pfd, name)
            finally:
                os.close(pfd)
    else:
        raise ValueError(f"unknown mode {mode}")

try:
    main(*sys.argv[1:])
except Exception as err:  # 一行就够（进清单 / 日志）：符号链接一律是 ELOOP / ENOTDIR
    sys.exit(f"{type(err).__name__}: {err}")
PY
}
legacy_pending() { [[ -n "$VAULT" && -n "$LEGACY_SNAP" && ! -e "$VAULT/.legacy-migrated" ]]; }
import_legacy_snapshots() {
  legacy_pending || return 0
  if [[ -e "$VAULT/.legacy-snapshots-imported" ]]; then
    # 导入过了、老目录却还在（上次删到一半）⇒ 只删，不再读
    drop_legacy_mirror platform/snapshots "$LEGACY_SNAP"; return 0
  fi
  if [[ -d "$LEGACY_SNAP/.backup.lock" && -z "$(find "$LEGACY_SNAP/.backup.lock" -maxdepth 0 -mmin +120 2>/dev/null)" ]]; then
    note "legacy snapshots deferred: old-layout lock is held"; return 0
  fi
  local out
  if out=$(vault_py import-snapshots "$GENKIAI_TENANT_ROOT" "$SNAP_DIR" "$BACKUP_DIR" "$VAULT/.legacy-snapshots-imported" 2>&1); then
    note "$out"
  else
    note "legacy snapshot import failed: ${out:0:300}"
  fi
}
# 保险库里这份镜像「至少完整同步过一次」的记号：放在镜像目录旁边（放里面会被下一次 rsync --delete 删掉）
mirror_mark() { printf '%s/.%s.complete' "$(dirname "$1")" "$(basename "$1")"; }
# 从源同步成功：落记号，再删老镜像
mirror_synced() {
  local rel="$1" legacy="$2" to="$3"
  legacy_pending || return 0
  : > "$(mirror_mark "$to")"
  drop_legacy_mirror "$rel" "$legacy"
}
# 老镜像 → 保险库（不带符号链接）。已有记号 ⇒ 不拷。拷成功才落记号；半截失败不落，下一班照拷
# （-u：保险库里更新的文件不被老的盖掉，拷到一半的接着补齐）。返回 0 = 保险库那份已完整，调用方这时才准删老镜像
copy_legacy_mirror() {
  local legacy="$1" to="$2" what="$3" mark R
  mark=$(mirror_mark "$to")
  [[ -e "$mark" ]] && return 0
  mkdir -p "$to"
  if ! R=$("$RSYNC" "${MIRROR_OPTS[@]}" -u --no-links "$legacy/" "$to/" 2>&1); then note "$what failed: ${R:0:200}"; return 1; fi
  : > "$mark"; note "$what copied"
}
# 老镜像删除（调用方保证保险库里那份已完整：刚从源同步成功，或 copy_legacy_mirror 返回 0）
drop_legacy_mirror() {
  local rel="$1" legacy="$2" out
  legacy_pending || return 0
  [[ -e "$legacy" || -L "$legacy" ]] || return 0
  if out=$(vault_py rmtree "$GENKIAI_TENANT_ROOT" "$rel" 2>&1); then note "legacy $rel removed"; else note "legacy $rel not removed: ${out:0:200}"; fi
}
# 源目录已经不在了（库 / 共享域被删）⇒ 没有「从源同步成功」这一刻，老镜像却是那份数据仅存的副本：
# 先收进保险库（copy_legacy_mirror），保险库那份确认完整了才从卷内老落点删；拷失败就留着，下一班再来。
# 老镜像本身是符号链接 / 不是目录 ⇒ 里面没有数据可收，直接删（fd 逐级、不跟随）；platform/ 被换成符号链接 ⇒ 不拷也不删
adopt_orphan_mirror() {
  local rel="$1" legacy="$2" to="$3"
  legacy_pending || return 0
  [[ -n "$to" && ( -e "$legacy" || -L "$legacy" ) ]] || return 0
  [[ -L "$GENKIAI_TENANT_ROOT/platform" ]] && return 0
  if [[ -d "$legacy" && ! -L "$legacy" ]]; then
    copy_legacy_mirror "$legacy" "$to" "adopt legacy $rel (source gone)" || return 0
  fi
  drop_legacy_mirror "$rel" "$legacy"
}
import_legacy_snapshots

if [[ $MIGRATE_ONLY == 1 ]]; then
  if [[ -z "$VAULT" ]]; then echo '{"migrated":false,"reason":"no platform vault on this host"}'; exit 0; fi
  if legacy_pending && [[ ! -L "$GENKIAI_TENANT_ROOT/platform" ]]; then
    for pair in "$LEGACY_BACKUP:$BACKUP_DIR" "$LEGACY_LIB_BACKUP:$LIB_BACKUP_DIR" "$LEGACY_SHARED_BACKUP:$SHARED_BACKUP_DIR"; do
      from="${pair%%:*}"; to="${pair#*:}"
      # 保险库里这份镜像完整同步过（有记号）就不叠老的上去；没记号（从没同步过 / 上回拷到一半）就拷、续拷。老镜像留着
      [[ -d "$from" && ! -L "$from" ]] || continue
      copy_legacy_mirror "$from" "$to" "legacy $(basename "$from")" || true
    done
  fi
  python3 -c 'import json,sys;print(json.dumps({"migrated":True,"vault":sys.argv[1],"note":sys.argv[2]},ensure_ascii=False))' "$VAULT" "$MIGRATION_NOTE"
  exit 0
fi

now_ms() { python3 -c 'import time;print(int(time.time()*1000))'; }
T0=$(now_ms)
TS=$(date -u +%Y%m%d-%H%M%S)
# 快照名精确到秒：同一秒里刚出过一份（上一班刚跑完、这一班紧接着起）就等到下一秒再取名，后一份不盖前一份。锁在手里，没有并发的另一班
while [[ -e "$SNAP_DIR/studio-$TS.db" ]]; do sleep 1; TS=$(date -u +%Y%m%d-%H%M%S); done
ID="studio-$TS"
PART="$SNAP_DIR/.$ID.db.part"
FINAL="$SNAP_DIR/$ID.db"
INTEGRITY="failed"; ERROR=""; BYTES=0

if [[ ! -f "$DB" ]]; then
  ERROR="studio.db missing: $DB"
else
  rm -f "$PART"
  if OUT=$("$SQLITE" "$DB" "VACUUM INTO '$PART'" 2>&1); then
    CHECK=$("$SQLITE" "$PART" "PRAGMA integrity_check" 2>&1 | head -c 400)
    if [[ "$CHECK" == "ok" ]]; then
      # 先同步到盘再改名：改名是「登记成正式快照」的那一刻，之前它对裁剪/清单都不可见
      mv -f "$PART" "$FINAL"
      BYTES=$(python3 -c 'import os,sys;print(os.path.getsize(sys.argv[1]))' "$FINAL")
      INTEGRITY="ok"
    else
      ERROR="integrity_check: ${CHECK:-<empty>}"
      rm -f "$PART"
    fi
  else
    ERROR="VACUUM INTO failed: ${OUT:0:300}"
    rm -f "$PART"
  fi
fi

# 本地盘同班增量同步（与快照独立记账：快照坏了它照样同步，反之亦然）。
# **默认全带、按名排除** —— 一次 rsync 镜像整个 dataDir，明天多出来的任何文件/目录自动在内，
# 不需要谁记得回来改名单。--delete 让源侧删掉的凭据不会在备份里复活。
RSYNC_OK=1; RSYNC_DETAIL=""
if command -v "$RSYNC" >/dev/null 2>&1; then
  EX_ARGS=()
  # `set -f`：不加它，未加引号的 $EXCLUDE 在分词时**还会对调用方的 cwd 做 glob 展开** ——
  # cron 的 cwd 里只要有任意 .log，`*.log` 就当场变成那些真实文件名，排除模式静默失效。
  set -f
  for pat in $EXCLUDE; do EX_ARGS+=("--exclude=$pat"); done
  set +f
  if ! R=$("$RSYNC" "${MIRROR_OPTS[@]}" --delete "${EX_ARGS[@]}" "$DATA_DIR/" "$BACKUP_DIR/" 2>&1); then RSYNC_OK=0; RSYNC_DETAIL="${R:0:400}"; else mirror_synced platform/backup "$LEGACY_BACKUP" "$BACKUP_DIR"; fi
  # T166 · 公司知识库与 dataDir 同班镜像（独立目标目录；失败并入同一份 rsync 记账）
  if [[ -n "$LIB_DIR" && -d "$LIB_DIR" && -n "$LIB_BACKUP_DIR" ]]; then
    mkdir -p "$LIB_BACKUP_DIR"
    if ! RL=$("$RSYNC" "${MIRROR_OPTS[@]}" --delete "$LIB_DIR/" "$LIB_BACKUP_DIR/" 2>&1); then RSYNC_OK=0; RSYNC_DETAIL="${RSYNC_DETAIL:+$RSYNC_DETAIL; }library: ${RL:0:200}"; else mirror_synced platform/library-backup "$LEGACY_LIB_BACKUP" "$LIB_BACKUP_DIR"; fi
  elif [[ -n "$VAULT" ]]; then
    adopt_orphan_mirror platform/library-backup "$LEGACY_LIB_BACKUP" "$LIB_BACKUP_DIR"
  fi
  # 2026-09-17 · 共享域与库同班镜像（含各域 KEYS.md —— 备份面本就是凭据面；独立目标目录，失败并入同一份记账）
  if [[ -n "$SHARED_DIR" && -d "$SHARED_DIR" && -n "$SHARED_BACKUP_DIR" ]]; then
    mkdir -p "$SHARED_BACKUP_DIR"
    if ! RS=$("$RSYNC" "${MIRROR_OPTS[@]}" --delete "$SHARED_DIR/" "$SHARED_BACKUP_DIR/" 2>&1); then RSYNC_OK=0; RSYNC_DETAIL="${RSYNC_DETAIL:+$RSYNC_DETAIL; }shared: ${RS:0:200}"; else mirror_synced platform/shared-backup "$LEGACY_SHARED_BACKUP" "$SHARED_BACKUP_DIR"; fi
  elif [[ -n "$VAULT" ]]; then
    adopt_orphan_mirror platform/shared-backup "$LEGACY_SHARED_BACKUP" "$SHARED_BACKUP_DIR"
  fi
else
  RSYNC_OK=0; RSYNC_DETAIL="rsync not found"
fi

# 裁剪：只看正式快照（.part 永远不在名单里），按名字倒序 = 按时间倒序，留 KEEP 份
PRUNED=0
if [[ "$INTEGRITY" == "ok" ]]; then
  while IFS= read -r old; do
    [[ -n "$old" ]] || continue
    rm -f "$old" && PRUNED=$((PRUNED + 1))
  done < <(ls -1 "$SNAP_DIR"/studio-*.db 2>/dev/null | sort -r | tail -n +$((KEEP + 1)))
fi

# 老落点都收干净了（快照已导入、老快照目录与三份老镜像都不在了）⇒ 落 .legacy-migrated，此后整段跳过
if legacy_pending && [[ -e "$VAULT/.legacy-snapshots-imported" && ! -e "$LEGACY_SNAP" && ! -L "$LEGACY_SNAP" ]] \
   && [[ ! -e "$LEGACY_BACKUP" && ! -L "$LEGACY_BACKUP" && ! -e "$LEGACY_LIB_BACKUP" && ! -L "$LEGACY_LIB_BACKUP" ]] \
   && [[ ! -e "$LEGACY_SHARED_BACKUP" && ! -L "$LEGACY_SHARED_BACKUP" ]]; then
  date -u +%FT%TZ > "$VAULT/.legacy-migrated"; note "legacy layout fully migrated"
fi

T1=$(now_ms)
DURATION=$((T1 - T0))
AT=$T1

# 清单登记（原子写）：entries 按时间倒序、最多 60 条；lastSuccessAt 只在 ok 时前进
python3 - "$MANIFEST" "$ID" "$AT" "$FINAL" "$BYTES" "$INTEGRITY" "$TRIGGER" "$DURATION" "$ERROR" "$SNAP_DIR" "$BACKUP_DIR" "$RSYNC_OK" "$RSYNC_DETAIL" "$PRUNED" "$MIGRATION_NOTE" <<'PY'
import json, os, sys, tempfile
(path, sid, at, final, nbytes, integrity, trigger, duration, error, snap_dir, backup_dir, rsync_ok, rsync_detail, pruned, migration) = sys.argv[1:16]
at = int(at); nbytes = int(nbytes); duration = int(duration)
try:
    with open(path, encoding="utf-8") as f: m = json.load(f)
    if not isinstance(m, dict): m = {}
except Exception:
    m = {}
entries = [e for e in m.get("snapshots", []) if isinstance(e, dict)]
entry = {"id": sid, "at": at, "file": final if integrity == "ok" else "", "bytes": nbytes, "integrity": integrity, "trigger": trigger, "durationMs": duration}
if error: entry["error"] = error
# 洞 4 · 这一班顺手做了老落点搬迁就记一笔（清单 / 调用方都看得到）
if migration: entry["migration"] = migration[:600]
entries.insert(0, entry)
# 被裁剪掉的条目不再指向不存在的文件：file 留空、标 pruned
for e in entries[1:]:
    if e.get("integrity") == "ok" and e.get("file") and not os.path.exists(e["file"]):
        e["file"] = ""; e["pruned"] = True
entries = entries[:60]
last = m.get("lastSuccessAt")
if integrity == "ok": last = at
out = {
    "snapshots": entries,
    "lastSuccessAt": last,
    "location": {"ap": snap_dir, "backupDir": backup_dir},
    "rsync": {"at": at, "ok": rsync_ok == "1", **({"detail": rsync_detail} if rsync_detail else {})},
    "lastRun": {"at": at, "trigger": trigger, "integrity": integrity, "pruned": int(pruned)},
}
fd, tmp = tempfile.mkstemp(prefix=".manifest.", dir=os.path.dirname(path))
with os.fdopen(fd, "w", encoding="utf-8") as f: json.dump(out, f, ensure_ascii=False, indent=1)
os.replace(tmp, path)
print(json.dumps(entry, ensure_ascii=False))
PY
RC=$?
if [[ $RC -ne 0 ]]; then echo "{\"integrity\":\"$INTEGRITY\",\"error\":\"manifest write failed\"}"; exit 3; fi
[[ "$INTEGRITY" == "ok" ]] && exit 0 || exit 2
