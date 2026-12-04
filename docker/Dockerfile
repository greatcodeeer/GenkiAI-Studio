# GenkiAI Studio 自节点镜像（部署见 docker/README.md）。构建上下文 = 仓根，文件集由根 .dockerignore 白名单收口：
#
#   SHA=$(node docker/check-context.mjs) && docker buildx build -f docker/Dockerfile --platform linux/amd64,linux/arm64
#     --build-arg GIT_SHA=$SHA -t ghcr.io/<owner>/genkiai-studio:$SHA --push .     （一条命令，这里折行）
#（check-context.mjs 不过就退 1，&& 拦住构建；它核上下文 = HEAD、文件集 = Space 源码产物的边界，见 docker/README.md）
# 这里只推 :$SHA。两个镜像都核对过以后再挪 latest，先 memory 后 studio：步骤见 docker/README.md「Building and publishing the images」。
#
# 配方只有一份：build 阶段调 client/scripts/host/build-release.sh —— 与 Space 的 cloud-init、自更新、控制机换版
# 同一份脚本（装 shared/agent/server/web 四个 importer → 构建 → 删源码只留 dist → 必备件断言）。这里不另写构建步骤。
# 不用 BuildKit 专有语法（无 heredoc / --mount），经典构建器也能跑。
# 基础镜像一律「标签 + 多架构索引的 @sha256」：标签只给人看，拉的是摘要 —— 上游改写同名标签不会悄悄换进构建。
# 升级 = 标签与摘要一起换（摘要取 `docker buildx imagetools inspect <镜像>:<标签>` 的 Digest，要含 linux/amd64 与 linux/arm64）。

# ── go：只取 Go 工具链目录（client/assist/go.mod 要 go 1.27）──────────────────────────────
FROM golang:1.27-bookworm@sha256:d9b6a1beb9474adc2a1ce842573639b44b2a0dd49b6669f51d3821baf9ec37c9 AS go

# ── assist：远程协助二进制（genkiai-assist-<os>-<arch>[.exe] + .sha256），Studio 自己在 /dl/* 发（STUDIO_ASSIST_DIR）──
# 直接跑 client/assist/build.mjs（与 deploy-relay 出片同一份：CGO_ENABLED=0 -trimpath -ldflags "-s -w -X main.version=<sha>"）。
FROM node:24.18.1-bookworm@sha256:19cd848a0e073d34bd8cd5545a1b6b4d28489b3e3b607366621ced442bd5f6b4 AS assist
COPY --from=go /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH
WORKDIR /src/client/assist
COPY client/assist/ ./
ARG GIT_SHA=
RUN node build.mjs --out /assist --version "${GIT_SHA:-dev}"

# ── build：release 树（= Space 上 /opt/genkiai-studio/releases/<v> 的同一形状）────────────────────
# node 钉 24.18.1（T235：≥ 24.19 的头文件编出的 better-sqlite3 在 GC 里 SIGABRT；verify-sqlite-addon.sh 会就地重编并核验）。
# runtime 阶段是同一个 Node 版本、同一个 Debian（bookworm）⇒ 这里编出的原生插件原样可用。
FROM node:24.18.1-bookworm@sha256:19cd848a0e073d34bd8cd5545a1b6b4d28489b3e3b607366621ced442bd5f6b4 AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 build-essential git \
 && rm -rf /var/lib/apt/lists/*
# pnpm 版本 + sha512 只认 client/package.json 的 packageManager（与根 package.json、cloud-init 的 TENANT_PNPM_SPEC 同一串）：
# corepack 在 build-release.sh 第一次于 client/ 下调 pnpm 时按它取包并校验哈希，这里不另写版本号。
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /src
# 文件集 = docker/artifact-boundary.mjs 的 ARTIFACT_PATHSPEC（mobile/relay 只留 package.json 撑住 workspace 形状），
# 差别只有一处：接入端包带源码现场构建（Space 产物里它是预构建的；build-release.sh 见到 agent/src 就 `pnpm -C agent build`，与母舰开发树同路）。
COPY client/package.json client/pnpm-lock.yaml client/pnpm-workspace.yaml client/tsconfig.base.json client/
COPY client/shared client/shared
COPY client/agent client/agent
COPY client/server client/server
COPY client/web client/web
COPY client/mobile/package.json client/mobile/package.json
COPY client/relay/package.json client/relay/package.json
COPY client/scripts/host client/scripts/host
COPY skills skills
# version.json 与 publish-tenant-source.mjs 同形：{version: "<sha>-<YYYYMMDDHHmm UTC>", sha, publishedAt, reason}。
# 一个 commit 一个 tag：GIT_SHA = `git rev-parse --short=12 HEAD`（check-context.mjs 打印的就是它）。
ARG GIT_SHA=
ARG PUBLISHED_AT=
ARG RELEASE_REASON="docker image"
# GIT_SHA 只许十六进制（空 = 没有 sha）：接入端把它钉进 hello.agent.sha，Studio 按 AGENT_BUILD_SHA_RE（/^[0-9a-f]{0,40}$/）验 ——
# 一个带字母的「测试标签」会让接入端的 hello 整帧被丢（EBADFRAME: bad hello shape）、引擎永远锁着，而镜像本身照样构建成功（2026-10-30 EC2 实测）。
RUN node -e 'const [sha, at, reason] = process.argv.slice(1); if (!/^[0-9a-f]{0,40}$/.test(sha)) { console.error(`GIT_SHA must be 0-40 hex chars (git rev-parse --short=12 HEAD), got: ${sha}`); process.exit(65); } const publishedAt = at || new Date().toISOString(); const stamp = publishedAt.replace(/[-:T]/g, "").slice(0, 12); require("node:fs").writeFileSync("version.json", JSON.stringify({ version: `${sha || "docker"}-${stamp}`, sha, publishedAt, reason }));' "$GIT_SHA" "$PUBLISHED_AT" "$RELEASE_REASON" \
 && cat version.json
# 绝对路径调用：脚本在子 shell 里 cd 进 client/ 之后按 ${BASH_SOURCE[0]} 的目录找 verify-sqlite-addon.sh。
# GENKIAI_RELEASE_READABLE=all：release 树归 root、容器里跑的是 genkiai（uid 1000）—— 与控制机槽位同一个口径，不收 server/web dist 的 o 位。
# HOME 换成一个不会出现在产物里的路径：接入端打包守卫（agent scripts/lib/package-guard.mjs bundleProblems）拿 os.homedir() 做
# 子串匹配，root 的 /root 会撞上捆进去的 MCP 方法名 `notifications/roots/list_changed` 与 esbuild 的 `// src/root-grant.ts` 注释。
# corepack / pnpm store / npm cache 都跟着 HOME 走，只活在这一层。
# NPM_CONFIG_NODEDIR：better-sqlite3 的 node-gyp 用基础镜像自带的头文件（/usr/local/include/node，与这个 Node 同版本），不从 nodejs.org 下载。
# node-gyp 的下载没有超时，HOME 又是新的、每次都要下；2026-11 amd64 构建机在这一步卡死过 14 分钟。
# 必须大写：pnpm 跑生命周期脚本前会删小写的 npm_* 环境变量，node-gyp 认这个前缀时不分大小写（pnpm 11.5.0 + node-gyp 12.3.0 实测）。
RUN mkdir -p /genkiai-build-home \
 && HOME=/genkiai-build-home GENKIAI_RELEASE_READABLE=all NPM_CONFIG_NODEDIR=/usr/local bash /src/client/scripts/host/build-release.sh /src /release \
 && if [ -d /genkiai-build-home/.cache/node-gyp ]; then echo "WARNING: node-gyp downloaded the Node headers; NPM_CONFIG_NODEDIR did not take effect"; fi
# 2026-10-31 Ethan（镜像转公开，先瘦身）· 编译产物去注释 + 压缩空白与语法（标识符不改）、删 *.d.ts 与随包 *.md / pnpm-lock.yaml；
# 只提高阅读成本，不是保护。Space 的 release 树不做这一步（build-release.sh 不变）。esbuild 用 release 树里 client/agent 的那份。
COPY docker/slim-release.mjs /src/docker/slim-release.mjs
RUN node /src/docker/slim-release.mjs /release

# ── runtime ─────────────────────────────────────────────────────────────────────────────
FROM node:24.18.1-bookworm-slim@sha256:235600a8101ab264e117b1768e925532262668dc9b581ef1dd7d96ced463b8e7 AS runtime
# 2026-10-31 · 构建 sha 打成 OCI 标签：管理页左栏「版本」块（admin-api.ts releaseView）从仓库读它，与容器里 version.json 的 sha 比，判有没有新版本
ARG GIT_SHA=
LABEL org.opencontainers.image.revision="${GIT_SHA}"
# apt 清单抄 cloud-init（tenant-host-userdata.ts），去掉 build-essential / xfsprogs / aws CLI / pm2 / wrangler；
# 加 rsync（genkiai-backup.sh 的小目录镜像）、openssh-client（席位 git over ssh）、tini（PID 1：转发信号、收僵尸）。
RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates unzip python3 sqlite3 jq gh procps rsync openssh-client tini \
 && rm -rf /var/lib/apt/lists/*
# 引擎 CLI：cloud-init 装的是当天 latest（不钉）；镜像里钉版本（缺省 = 母舰 2026-11-18 在用、过了 72 h 冷静期的那一版；Codex 0.169.0 实跑过 `gpt-6.2-sol` 与 `gpt-6.2-astra`，更低的版本没有测过这两档），升级 = 换 build arg 重出镜像。
# 容器里不自更新：DISABLE_AUTOUPDATER 关 claude 的自更新（npm 全局目录归 root，genkiai 本来也写不了）。
ARG CLAUDE_CODE_VERSION=2.1.325
ARG CODEX_VERSION=0.169.0
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force
# agy（Antigravity CLI，Gemini 席位的引擎）不在 npm 上：取钉死版本目录下本架构（BuildKit 的 TARGETARCH，经典构建器没有它 ⇒ dpkg）的 tarball，
# 按这里钉死的 sha512 核过才解出包里唯一的文件 antigravity，装成 /usr/local/bin/agy（0755，归 root）。不跑 `agy install`（它改 shell rc 文件），
# 不把厂商脚本接进 shell。哈希取自同一版本的发布清单（manifests/linux_amd64.json、linux_arm64.json 的 sha512）。升级 = 版本目录与两个哈希一起换。
# 这里的二进制归 root，genkiai 写不了它；Studio 起的 agy 进程都带 AGY_CLI_DISABLE_AUTO_UPDATE=true，后台自更新是关的。最后的 `agy --version` 让架构 / libc 不合的二进制在构建期就失败。
ARG AGY_VERSION_DIR=1.5.23-4790387785728000
ARG AGY_SHA512_AMD64=cc4e39f1b45ea810ffebb0616d0d411202462429078fc95bd70ca944f6d9845c55b07c2a768107b19460aa8b7cdd83ec6894d050d43eba56dcee36414ca88397
ARG AGY_SHA512_ARM64=88cae256113f33260a6bff218c23e69724f07d2e62a50637b0195b5082abd73e7d2189fde58ed7ee8d6014b1720e71feab529f9a3579ddc26834c3c9eeeaa4e3
ARG TARGETARCH
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
 && case "$arch" in \
      amd64) asset=linux-x64/cli_linux_x64.tar.gz; sum="$AGY_SHA512_AMD64" ;; \
      arm64) asset=linux-arm/cli_linux_arm64.tar.gz; sum="$AGY_SHA512_ARM64" ;; \
      *) echo "no pinned Antigravity CLI build for $arch" >&2; exit 65 ;; \
    esac \
 && curl -fsSL --proto =https --proto-redir =https -o /tmp/agy.tar.gz "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_VERSION_DIR}/${asset}" \
 && echo "${sum}  /tmp/agy.tar.gz" | sha512sum -c - \
 && test "$(tar -tzf /tmp/agy.tar.gz)" = antigravity \
 && mkdir /tmp/agy \
 && tar -xzf /tmp/agy.tar.gz -C /tmp/agy --no-same-owner antigravity \
 && install -m 0755 /tmp/agy/antigravity /usr/local/bin/agy \
 && rm -rf /tmp/agy.tar.gz /tmp/agy \
 && AGY_CLI_DISABLE_AUTO_UPDATE=true /usr/local/bin/agy --version
# uv（内置 ElevenLabs MCP 经 uvx 起）：与 cloud-init 的 TENANT_UV_VERSION 同一版、同一个落点。不走 `curl … | sh`（构建期执行网上取来的脚本）：
# 直接取官方发布的二进制压缩包，按这里钉死的 sha256 核过才解 —— 哈希取自同一版的 `<包>.sha256`，已下载实算核对过。
# 升级 = 版本与两个哈希一起换。解包不留压缩包里的属主（--no-same-owner：root 解包缺省按包里的 uid 落盘）。
ARG UV_VERSION=0.11.17
ARG UV_SHA256_AMD64=0017ccecaeb4d431d7f93b583ebff0c5c38e00eb734fcf13d05f72ca419125fe
ARG UV_SHA256_ARM64=de008880a903ac2c5654647dc19a75c0d6652313c977a2bc5ce05e1e3a93429e
RUN case "$(dpkg --print-architecture)" in \
      amd64) target=x86_64-unknown-linux-gnu; sum="$UV_SHA256_AMD64" ;; \
      arm64) target=aarch64-unknown-linux-gnu; sum="$UV_SHA256_ARM64" ;; \
      *) echo "no pinned uv build for $(dpkg --print-architecture)" >&2; exit 65 ;; \
    esac \
 && curl -fsSL -o /tmp/uv.tar.gz "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${target}.tar.gz" \
 && echo "${sum}  /tmp/uv.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --no-same-owner --strip-components=1 "uv-${target}/uv" "uv-${target}/uvx" \
 && rm -f /tmp/uv.tar.gz \
 && test -x /usr/local/bin/uv && test -x /usr/local/bin/uvx
# 单一非 root 用户 genkiai（uid/gid 1000），无 sudo：uid 隔离关（不设 STUDIO_UID_ISOLATION），所有席位同一个 uid；
# agent 的 sudo 垫片没有助手时原样交给真 sudo —— 镜像里没有 sudo，就无从提权。官方 node 镜像自带的 node 用户占着 1000，先删。
# /app-seat-tmp：Studio 缺省的席位临时根（`<release 根>-seat-tmp`，engine/exec.ts ensureSeatTmpRoot），genkiai 在 / 下建不了，这里先建好。
RUN userdel -r node \
 && { groupdel node 2>/dev/null || true; } \
 && groupadd --gid 1000 genkiai \
 && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/genkiai --shell /bin/bash genkiai \
 && mkdir -p /data /mnt/genkiai-tenant /backups /app-seat-tmp \
 && chown genkiai:genkiai /data /mnt/genkiai-tenant /backups /app-seat-tmp \
 && chmod 700 /app-seat-tmp
# release 树归 root（容器里的平台代码不可改）；genkiai 只读、可执行（build-release.sh 的 chmod -R a+rX）
COPY --from=build /release /app
COPY --from=assist /assist /app/assist
# 2026-10-30 自节点 review · runtime 也要 pnpm：Studio 运行期自己调它（宿主 Verify 的 `pnpm run <脚本>`、网页预览按 pnpm-lock 起 dev server）。
# spec 与 build 阶段同一串（release 树里留着的 client/package.json 的 packageManager，带 sha512：corepack 下载时校验，这里不另写版本号）。
# 装进 root 所有、a+rX 的 COREPACK_HOME：genkiai 只读这份缓存就能跑 —— corepack 先读 v1/pnpm/<版本>/.corepack，有就直用；
# 项目外（没有 packageManager）按 lastKnownGood.json（install -g 写的就是这一版）。COREPACK_HOME 在席位 env 白名单里（agent seat.ts）。
# 代价：项目自己钉了别的 pnpm 版本 ⇒ corepack 要往这只读目录下载 ⇒ 报「Failed to create cache directory」（那条命令自己设 COREPACK_HOME=~/.cache/node/corepack）。
ENV COREPACK_HOME=/usr/local/share/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN spec="$(node -p 'require("/app/client/package.json").packageManager || ""')" \
 && case "$spec" in pnpm@*+sha512.*) ;; *) echo "client/package.json packageManager is not a hash-pinned pnpm spec: $spec" >&2; exit 65;; esac \
 && corepack enable pnpm \
 && corepack install -g "$spec" \
 && chmod -R a+rX "$COREPACK_HOME"
COPY docker/entrypoint.sh /app/docker/entrypoint.sh
RUN chmod 0755 /app/docker/entrypoint.sh
# 镜像里只放不随部署变的 env；部署相关的（公网地址、节点名、更新器 token……）全在 docker-compose.yml。
# 不设 NODE_ENV：它在席位 env 白名单里（agent seat.ts），production 会让席位里的 npm install 静默跳过 devDependencies。
ENV STUDIO_DATA_DIR=/data \
    DISABLE_AUTOUPDATER=1
USER genkiai
# 2026-10-30 自节点 review · 以 genkiai、断网口径（COREPACK_ENABLE_NETWORK=0）核一遍：项目内（钉住的那版）与项目外（lastKnownGood）都是同一版
RUN want="$(node -p 'require("/app/client/package.json").packageManager.replace(/^pnpm@/, "").replace(/\+.*/, "")')" \
 && in_project="$(cd /app/client && COREPACK_ENABLE_NETWORK=0 pnpm --version)" \
 && no_project="$(cd / && COREPACK_ENABLE_NETWORK=0 pnpm --version)" \
 && echo "pnpm as $(id -un): ${in_project} in /app/client, ${no_project} outside a project (want ${want})" \
 && [ "$in_project" = "$want" ] && [ "$no_project" = "$want" ]
WORKDIR /app
EXPOSE 9800
ENTRYPOINT ["/usr/bin/tini", "--", "/app/docker/entrypoint.sh"]
CMD ["node", "client/server/dist/main.js"]
