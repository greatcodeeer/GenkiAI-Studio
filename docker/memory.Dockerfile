# GenkiAI 记忆服务镜像（根仓 src/，部署见 docker/README.md）。构建上下文 = 仓根：
#
#   SHA=$(node docker/check-context.mjs) && docker buildx build -f docker/memory.Dockerfile --platform linux/amd64,linux/arm64
#     --build-arg GIT_SHA=$SHA -t ghcr.io/<owner>/genkiai-memory:$SHA --push .     （一条命令，这里折行；check-context.mjs 在私有树上退 1）
#
# 发布两个架构、先推 :$SHA，核对过再挪 latest（先 memory 后 studio）：完整步骤见 docker/README.md「Building and publishing the images」。
#
# 只编 src/**：直接调 tsc，不走根 `pnpm run build`（它的 prebuild 要查 skills/ 与 vendored skill 补丁，那些不进这个镜像）。
# 已知：@aws-sdk/client-s3 / ioredis / mysql2 仍在根 package.json 的 dependencies 里（src/ 里没有调用方），--prod 也会装上；精简要改依赖表。
# 基础镜像「标签 + @sha256」钉死，规则同 docker/Dockerfile 文件头；build 与 runtime 同一个 Node 版本。

FROM node:22.23.4-bookworm@sha256:18a6d90fd60542269850c80ca03b29b1d9b14d6b221ac7ee8e35b0d33ef904bd AS build
# pnpm 版本 + sha512 只认根 package.json 的 packageManager（corepack 取包并校验哈希）
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
RUN pnpm install --frozen-lockfile
COPY src ./src
RUN node_modules/.bin/tsc -p tsconfig.json
# 运行时只要生产依赖：同一份锁文件、同一个 store，离线重装一遍（devDependencies = tsc / tsx / @types 不进镜像）
RUN rm -rf node_modules \
 && pnpm install --frozen-lockfile --prod --offline

FROM node:22.23.4-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da AS runtime
# 与 Dockerfile 同款：构建 sha 打成 OCI 标签（两个镜像同一 commit 同一 tag 发布）
ARG GIT_SHA=
LABEL org.opencontainers.image.revision="${GIT_SHA}"
# GENKIAI_MEMORY_LISTEN：容器里绑 0.0.0.0（compose 内网之外不发布端口；/mcp 与 /tenant/* 照旧要本机秘密 / relay 秘密）。
# GENKIAI_LOG_DIR：logger 缺省写 dist/ 旁的 logs/，那是 root 的只读树 —— 改落数据卷。
ENV GENKIAI_MEMORY_LISTEN=0.0.0.0:9101 \
    GENKIAI_LOG_DIR=/app/data/logs
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# 缺省配置：向量化与四个模型角色都走 Vercel AI Gateway（openai 兼容口 + 网关模型 id），key 不写在这里 ——
# 来自 Studio 管理页落的 gateway.key（compose 把 Studio 数据卷只读挂进来，GENKIAI_GATEWAY_KEY_FILE）。要换配置：把自己的 config.json 只读挂到 /app/config.json。
# 2026-10-30 自节点 review#2 · base_url 指网关 ⇒ 模型角色只用网关 key（ai.openai.api_key 只给会议转写直连 OpenAI）；ai.vercel_gateway.unlimited ⇒ 语音不设用量额度。
COPY docker/memory.config.json ./config.json
# data/ = 记忆库（graph.db / lancedb / 本机通道秘密 memory-service.secret）。node 用户 uid 1000 = Studio 容器的 genkiai：
# Studio 只读挂载同一个卷读那份 0600 的秘密，两边必须同一个 uid。
RUN mkdir -p /app/data \
 && chown node:node /app/data
USER node
EXPOSE 9101
CMD ["node", "dist/src/index.js"]
