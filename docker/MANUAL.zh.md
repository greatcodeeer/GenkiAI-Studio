# GenkiAI 自节点 · 部署与测试手册

版本：2026-11-30。对应镜像 `ghcr.io/greatcodeeer/genkiai-studio` 与 `ghcr.io/greatcodeeer/genkiai-memory`，标签 `latest`（瘦身版：编译产物去注释压缩，不带 `*.d.ts` 与随包文档。它指向哪个提交，看管理页的 Version 块），amd64 与 arm64 都有。两个镜像都是公开的，拉取不需要登录。

一台机器只需要三样东西：Docker、一个域名、仓库 `docker/` 目录里的三个文件。

---

## 1. 准备一台机器

- 系统：Linux x86_64 或 arm64。Docker Engine 25 或更新，带 Compose v2 插件。检查：`docker --version`、`docker compose version`。
- 配置：4 vCPU / 8 GB 内存 / 40 GB 磁盘够一个小团队用。4 GB 内存的机器把 `.env` 里的 `CLOAK_MEM_LIMIT` 改成 `1g`。
- 网络：一个域名（下文叫 `NODE_HOST`），A 或 AAAA 记录指到这台机器；80 和 443 端口对外开着。Caddy 要用这两个端口自动签 HTTPS 证书。
- 如果机器前面已经有自己的反向代理，不用 `edge`：`studio` 本身不对宿主发布端口，服务名 `studio:9800` 只在 compose 网络里能解析，所以要给代理一条路，并让 `edge` 以后都不再启动。在 `docker-compose.yml` 旁边放一个 `docker-compose.override.yml`：

  ```yaml
  services:
    edge:
      profiles: ["edge"]                    # 进了 profile 之后，不带 --profile edge 的 up / pull 都不会再碰它
    studio:
      ports: ["127.0.0.1:9800:9800"]        # 宿主上的代理连 127.0.0.1:9800
      environment:
        STUDIO_TRUSTED_PROXIES: 172.30.0.1  # 代理的来源地址（宿主经 docker 网桥进来就是网关 172.30.0.1；代理容器接进 genkiai_default 网络就填它的地址）
  ```

  之后本手册里所有 `docker compose` 命令照常用，不用再列服务名。代理要转发 WebSocket、带 `X-Forwarded-For` / `X-Forwarded-Proto`，并像 `Caddyfile` 那样剥掉请求头 `X-GenkiAI-Platform-Token` 和 `X-GenkiAI-Seat-Token`。`STUDIO_TRUSTED_PROXIES` 填对了，密码登录的限流才按真实来源记。

## 2. 拿到文件

克隆仓库后进 `docker/` 目录；或者只把 `docker-compose.yml`、`Caddyfile`、`env.example` 这三个文件放进任意一个目录（例如 `~/genkiai-self-node`）。rsi.am 首页部署卡片里的那份部署文档带着同样的三个文件。目录里有：

| 文件 | 作用 |
|---|---|
| `docker-compose.yml` | 六个服务：`init`（一次性，把数据卷交给 uid 1000）、`studio`、`memory`、`cloak`（云浏览器）、`edge`（Caddy，HTTPS）、`updater`（watchtower） |
| `Caddyfile` | `edge` 的配置：自动证书、反代到 `studio:9800`、剥凭据头 |
| `env.example` | 变量模板，复制成 `.env` 后填 |
| `README.md` | 英文原版说明，含备份 / 恢复的完整命令 |
| `Dockerfile`、`memory.Dockerfile`、`check-context.mjs`、`entrypoint.sh`、`memory.config.json` | 构建镜像用，部署时不用碰 |

之后所有 `docker compose` 命令都在这个目录里执行。

## 3. 填 `.env`

```sh
cp env.example .env
```

打开 `.env`，逐项填：

| 变量 | 必填 | 填什么 |
|---|---|---|
| `NODE_HOST` | 是 | 这台机器的域名，例如 `node.example.com`。Studio 的公开地址就是 `https://<NODE_HOST>` |
| `ACME_EMAIL` | 是 | 你的邮箱，用作证书账号（ACME）的联系邮箱，也是 Web Push 的联系地址 |
| `UPDATER_TOKEN` | 是 | 一串随机值：`openssl rand -hex 32`。管理页调更新器时用 |
| `NODE_NAME` | 否 | 节点名，推送标题和 App 节点列表里显示。默认 `genkiai-node` |
| `PUSH_RELAY_URL` | 否 | 成员会用 GenkiAI 的 iPhone App 收通知时填 `https://rsi.am`：iOS 推送经 rsi.am 的中心 relay 转发，节点首启自动注册。留空只影响 iOS 推送，浏览器通知（Web Push）照常 |
| `GENKIAI_IMAGE` / `GENKIAI_MEMORY_IMAGE` / `GENKIAI_TAG` | 否 | 默认值就是 ghcr 上那两个镜像和 `latest`，不用改 |
| `CLOAK_MEM_LIMIT` | 否 | 云浏览器的内存上限，默认 `2g` |
| `UPDATER_DOCKER_API_VERSION` | 否 | 默认 `1.44`，Docker Engine ≥ 25 用；更老的引擎填 `docker version --format '{{.Server.APIVersion}}'` 的输出 |

注释只能独占一行，不要写在值后面。

## 4. 启动

```sh
docker compose pull
docker compose up -d
docker compose ps -a
```

要带 `-a`：`init` 是一次性容器，跑完就退出，不带 `-a` 看不到它。正常状态：`init` 显示 Exited (0)，其余五个 Up；`studio` 和 `memory` 在一两分钟内变成 `healthy`。证书要等 DNS 生效后才签得出，`docker compose logs edge` 能看到签发过程。

看日志：

```sh
docker compose logs -f studio      # Studio
docker compose logs memory         # 记忆服务
docker compose logs edge           # Caddy / 证书
```

## 5. 首次建号

Studio 第一次启动时写一枚一次性的 setup token：

```sh
docker compose exec studio cat /data/setup-token
```

浏览器打开 `https://<NODE_HOST>`，粘贴 token，起一个用户名（2–32 位小写字母、数字、`.` `_` `-`；填邮箱也行）和密码，建出 owner 账号。owner 建好后这个文件会被删掉，第二次再用会被拒绝。节点上没有邮箱这回事：登录名就是用户名。

owner 登录后直接进管理页，点右上角「Enter Studio」进 Studio（地址是 `https://<NODE_HOST>/studio`）。其他成员登录后直接进 Studio。

新成员的默认语言在管理页 Members 分区右上角设置。没设过时跟 owner 自己的语言，已有成员不受影响。

再邀请别人：进管理页（`https://<NODE_HOST>/admin`）点「Create invite link」，得到一条 7 天有效、用一次即废的链接，发给对方。对方打开链接自己起用户名和密码，就进了那个团队。不用填对方的邮箱。发错了在待认领那一行点「Revoke」撤掉。

忘记密码：owner 在管理页成员表里点「Reset password」，得到一条一次性重置链接（24 小时有效，用一次即废），发给本人，本人打开链接自己设新密码。owner 不替任何人定密码，也看不到任何人的密码。owner 自己忘了、又没有第二个 owner 能发链接，就在服务器上跑：

```sh
docker compose exec studio node client/server/dist/node-reset-link.js
```

它打出一条 15 分钟有效的重置链接。节点有多个 owner 时在命令后面加上账号的登录名（用户名或邮箱）指明是谁。打开链接设好新密码后，这个账号原来的登录全部失效。这条命令不是网络入口：能在服务器上跑它的人，本来就能读写数据卷。

## 6. 让 AI 能干活

AI 的计费二选一，选一种席位就能起：

1. **API KEY 模式**：在管理页粘贴一把 Vercel AI Gateway key。Studio 做两件事：把它写到 `/data/gateway.key` 给记忆服务做向量化和抽取；同时把节点的计费段切成「自有 key」，之后 `claude` / `codex` 引擎的模型调用都经网关用这把 key 计费，不需要再登录订阅账号。清掉这把 key 就切回订阅模式。
2. **订阅模式**：不填 key，在 Studio 的账号页里登录 `claude` / `codex` / Gemini 订阅账号（Gemini 走 Antigravity CLI，命令 `agy`），流程在容器里完成，登录态落在 `genkiai-home` 卷。Gemini 席位不走网关计费，API KEY 模式下也要在账号页登录 Google 账号。这种模式下记忆服务没有网关 key，向量化和抽取不工作，开机日志里每条通告会有一行 WARN `translation gateway key is not configured`。

两种都想要也可以：填了 key 走 API KEY 模式，账号页的订阅登录仍可做。可选 key（会议转写的 OpenAI、火山 ASR、Jev、ElevenLabs）这一版还没进管理页。

## 7. 更新

- 管理页左栏底部的「Version」块写两行：Current 是正在跑的构建 sha，Latest 是镜像仓库里 `latest`（或你钉的 tag）的构建 sha。Studio 用匿名拉取令牌读镜像的 `org.opencontainers.image.revision` 标签，每 30 分钟查一次。两者不同时 **Update** 键才变成绿色主键。用的是私有镜像仓库，或镜像是没打标签的老版本，这里显示 Unknown（鼠标悬停看原因），键是普通样式。
- 管理页 **Update** 键会让更新器拉新的 `latest`，重建 `studio` 和 `memory` 两个容器，其他容器不动。更新器不会自己轮询。
- 手动更新：`docker compose pull && docker compose up -d`。
- 自动更新：Update 键下面的 **Auto-update** 勾选，默认开着，只有 owner 能改。开着时 Studio 每 10 分钟看一次版本块（镜像仓库的结果缓存 30 分钟，所以新镜像最晚约 40 分钟后被发现）。发现新版本且节点空闲（没有在跑的对话轮、没有 Auto-Run、Teams 参会机器人不在会里、没有正在转写或归纳的会议录音）时，它自己走 Update 键那条路：先备份，再打更新器，重启前给 owner 推一条通知。没有备份卷的节点不自动更新，用 Update 键手动更新。没起成的话 6 小时后再试。镜像私有期间版本查不到，开了也不会动。
- 想冻结版本：`.env` 里 `GENKIAI_TAG` 改成某个 12 位提交 sha（例如 `7a13739f1fc9`，Version 块 Current 显示的就是这种），再执行 `docker compose up -d`。之后不改它就不升级。

## 8. 备份与恢复

Studio 自己每 12 小时做一次备份到 `backups` 卷（卷名 `genkiai_backups`）：`studio.db` 的完整性校验快照（保留 14 份 = 7 天）+ 数据目录、公司库、共享区的 rsync 镜像。把这个卷定期拷出机器：

```sh
B="$HOME/genkiai-archives" D=$(date +%F)
mkdir -p "$B" && chmod 700 "$B"
docker run --rm -v genkiai_backups:/b:ro -v "$B":/out debian:bookworm-slim \
  sh -c "umask 077 && tar czf /out/genkiai-backups-$D.tgz -C /b . && chown $(id -u):$(id -g) /out/genkiai-backups-$D.tgz"
```

项目、席位工作区、CLI 登录态、记忆库不在这份备份里，它们在另外三个卷（`genkiai_tenant`、`genkiai_genkiai-home`、`genkiai_memory-data`）。用主机的磁盘快照，或者停掉 `studio` 和 `memory` 后 tar 出来。恢复命令见 `README.md`「Backups and restore」节。所有归档都含凭据，保持 0600、放加密的地方。

## 9. 测试清单

建议按这个顺序过一遍，每一条都应该成立：

1. `docker compose ps -a`：`init` Exited (0)，其余 Up，`studio` / `memory` healthy。
2. `https://<NODE_HOST>` 证书有效，页面能打开。
3. setup token 建 owner 成功；再拿同一个 token 建一次被拒绝。
4. 登出再登录；输错密码 10 次后被限流（429），等一分钟恢复。
5. 改密码：填错当前密码被拒（403）。
6. 管理页生成邀请链接，用另一个浏览器打开链接注册第二个账号，它进了团队；非 owner 的账号不能生成邀请链接。
7. 管理页填 Vercel key（或账号页登录 claude / codex / Gemini），建一个项目，发一句话，席位能回。
8. Live View 能打开云浏览器画面（`cloak` 容器）。
9. 浏览器通知：允许通知后，一条项目消息能收到 Web Push。
10. 管理页：状态、成员、Vercel key、备份（点一次，`backups` 卷里出现文件）。
11. `docker compose restart studio` 之后，账号、项目、设置都还在。
12. 管理页的 Version 块读得到 Latest；有新版本时点 Update，确认拉到并重建（没有新版本时用第 7 节的手动命令走一遍）。

iPhone App 连节点：登录页右下角点 ⓘ（Self-hosted nodes），填 `https://<NODE_HOST>`，点 Connect，再用用户名和密码登录。

## 10. 常见问题

- **镜像拉不到**：镜像是公开的，不需要登录。检查 `.env` 里的 `GENKIAI_IMAGE`、`GENKIAI_MEMORY_IMAGE`、`GENKIAI_TAG` 有没有改错，以及这台机器能不能访问 `ghcr.io`。
- **证书签不出 / 打不开 HTTPS**：DNS 没指到这台机器，或 80 / 443 没开。看 `docker compose logs edge`。
- **studio 一直 unhealthy**：看 `docker compose logs studio`，重点找 `[ERROR]` 和 `agent` 相关行。
- **有人忘了密码**：成员由 owner 在管理页发重置链接；owner 自己忘了，用第 5 节末尾的 `node-reset-link.js` 命令。
- **codex 席位报 sandbox 错误**：codex 的沙箱要 Linux 命名空间，Docker 默认的 seccomp / AppArmor 多半拒绝。要么给 `studio` 服务加 `security_opt: ["seccomp=unconfined", "apparmor=unconfined"]`（削弱容器隔离），要么让 codex 不开自己的沙箱，由容器做边界。
- **同一个 uid**：容器里所有项目和席位都以 `genkiai`（uid 1000）运行，互相读得到文件和 CLI 凭据。一个节点给一个互信的团队用。
- **远程协助**：Windows / Linux / macOS 的 `genkiai-assist` 二进制由节点自己提供，在 `https://<NODE_HOST>/dl/`。
- **引擎 CLI 版本**：钉在镜像里，不自动升级；新镜像带新版本。Antigravity CLI（`agy`）是 `/usr/local/bin/agy`，归 root，`genkiai` 用户改不了它；Studio 起的每个 `agy` 进程都带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，它的后台自更新是关的。
- **主机上还有别的 watchtower**：另一个不带 `--scope` 的 watchtower 启动时会停掉本节点的更新器，给它加 `--scope none`。同一台主机跑两个节点要改 compose 里四处 `genkiai` scope。

## 11. 镜像里有什么

镜像里只有编译产物：构建时删掉全部 `src/`，再由 `docker/slim-release.mjs` 去掉编译后 JavaScript 的注释与空白（标识符不改）、删掉类型声明 `*.d.ts` 和随包的 `*.md`、`pnpm-lock.yaml`，不输出 source map。`skills/` 下的 SKILL.md 运行时要读，保留。这只是提高阅读成本，JavaScript 终究可读，不是保护。

镜像是从开源仓库的源码构建的，构建命令在 `README.md` 的「Building and publishing the images」一节。想用自己构建的镜像，把 `.env` 里的 `GENKIAI_IMAGE`、`GENKIAI_MEMORY_IMAGE` 指到自己的镜像仓库；用私有仓库时每台节点都要先 `docker login`，管理页的 Update 键也拉不到（更新器容器里没有登录态），改用第 7 节的手动命令。
