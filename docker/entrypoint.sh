#!/usr/bin/env bash
# docker/entrypoint.sh —— Studio 镜像的入口（tini 之后、node 之前）。两种用法：
#   entrypoint.sh --init-volumes   compose 的一次性 init 服务（root）：命名卷第一次挂上时归 root，把顶层不归 1000:1000 的卷整卷 chown 过去
#   entrypoint.sh <cmd…>           Studio 容器（genkiai）：补齐卷里的目录骨架、提示首启 setup token 在哪，然后 exec <cmd…>
# version.json 不在这里写：它在构建时随镜像烤进 /app（build arg GIT_SHA），/app 归 root、genkiai 写不了。
set -euo pipefail

if [[ "${1:-}" == "--init-volumes" ]]; then
  [[ "$(id -u)" == 0 ]] || { echo "entrypoint: --init-volumes must run as root (compose service init: user \"0:0\")" >&2; exit 64; }
  # 只看顶层属主：已经是 1000:1000 的卷不再逐文件扫（项目卷里可能有几十万个 node_modules 文件，每次 up 都 chown -R 太慢）
  for d in /data /mnt/genkiai-tenant /home/genkiai /backups /memory-data; do
    [[ -d "$d" ]] || continue
    if [[ "$(stat -c %u:%g "$d")" != "1000:1000" ]]; then
      echo "entrypoint: chown -R 1000:1000 $d"
      chown -R 1000:1000 "$d"
    fi
  done
  exit 0
fi

# 目录骨架（与 STUDIO_PROJECTS_ROOT / STUDIO_STAFF_ROOT / STUDIO_SKILLS_ROOT、library / shared 从 projects 同级推导、备份落点一致）
DATA="${STUDIO_DATA_DIR:-/data}"
TENANT="${GENKIAI_TENANT_ROOT:-/mnt/genkiai-tenant}"
mkdir -p "$DATA" "$TENANT/projects" "$TENANT/staff" "$TENANT/skills" "$TENANT/library" "$TENANT/shared"
for d in "${GENKIAI_SNAPSHOTS_DIR:-}" "${GENKIAI_BACKUP_DIR:-}"; do
  if [[ -n "$d" ]]; then mkdir -p "$d"; fi
done

# 首启：还没有任何账号时 Studio 启动会把一次性 setup token 写到 <dataDir>/setup-token（0600），首个账号建好后删掉
if [[ ! -f "$DATA/studio.db" || -f "$DATA/setup-token" ]]; then
  echo "entrypoint: first-boot setup — once Studio is up, read the one-time setup token with: docker compose exec studio cat $DATA/setup-token"
fi

exec "$@"
