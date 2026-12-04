# GenkiAI self-node (Docker)

One `docker compose up -d` runs a complete GenkiAI node on your own server: Studio (web app + project/assistant seats), the memory service, a cloud browser for Live View, automatic HTTPS, and a one-click updater. Accounts are local (a username or e-mail address, and a password); there is no Cloudflare, AWS or GenkiAI portal dependency. The only central service a node may use is the optional iOS push relay.

| Service | Image | Role | Published ports |
|---|---|---|---|
| `studio` | `${GENKIAI_IMAGE}:${GENKIAI_TAG}` (built from `docker/Dockerfile`) | Studio server + web UI; runs the machine agent and every seat CLI (`claude`, `codex`, `agy` for Gemini, `uvx`) in the same container | none (behind `edge`) |
| `memory` | `${GENKIAI_MEMORY_IMAGE}:${GENKIAI_TAG}` (built from `docker/memory.Dockerfile`) | memory service (graph + vectors); embeddings and extraction via Vercel AI Gateway | none |
| `cloak` | `cloakhq/cloakbrowser:0.6.4@sha256:9e08a8f3…` | cloud browser (CDP on `cloak:9222`) | none |
| `edge` | `caddy:2.11.7@sha256:36c24ad9…` | HTTPS for `NODE_HOST` (ACME), reverse proxy to `studio:9800` | 80, 443/tcp, 443/udp |
| `updater` | `containrrr/watchtower:1.7.1@sha256:6dd50763…` | pulls new `studio`/`memory` images when Studio asks (the owner presses **Update**, or **Auto-update** finds a newer image while the node is idle); read-only root filesystem, `no-new-privileges`, all capabilities dropped | none |
| `init` | the Studio image, as root, once per `up` | gives the named volumes to uid 1000 | none |

## Requirements

- Linux x86_64 or arm64 with Docker Engine 25 or newer and the Compose v2 plugin (`docker compose version`).
- A DNS name for the node (A/AAAA record to this host) with ports 80 and 443 reachable from the internet; Caddy needs both to obtain the certificate. To run behind your own reverse proxy instead, add a `docker-compose.override.yml` next to `docker-compose.yml` that (a) moves `edge` into a profile so no `docker compose up -d` / `pull` ever starts it again, (b) publishes Studio to the proxy — `studio` publishes no host port and its service name resolves only inside the Compose network — and (c) tells Studio which address the proxy connects from:

  ```yaml
  services:
    edge:
      profiles: ["edge"]                  # never started unless --profile edge is given
    studio:
      ports: ["127.0.0.1:9800:9800"]      # a proxy on the host connects to 127.0.0.1:9800
      environment:
        STUDIO_TRUSTED_PROXIES: 172.30.0.1  # the bridge gateway = a proxy on the host; a proxy container joined to genkiai_default uses its own address
  ```

  Then every command in this README stays unchanged. Forward WebSockets, send `X-Forwarded-For` / `X-Forwarded-Proto`, and strip the `X-GenkiAI-Platform-Token` and `X-GenkiAI-Seat-Token` request headers as `Caddyfile` does.
- Sizing: 4 vCPU / 8 GB RAM / 40 GB disk is comfortable for a small team. Each running seat is a CLI process (roughly 0.3–0.5 GB), the cloud browser is capped by `CLOAK_MEM_LIMIT` (default 2 GB), memory takes about 0.5–1 GB. On a 4 GB host set `CLOAK_MEM_LIMIT=1g`.

## Deploy

1. Get the `docker/` directory of this repository onto the server (clone the repo, or copy only `docker/`; compose needs `docker-compose.yml`, `Caddyfile` and the `.env` you create from `env.example`).
2. `cd docker && cp env.example .env`
3. Edit `.env`: set `NODE_HOST`, `ACME_EMAIL`, `UPDATER_TOKEN` (`openssl rand -hex 32`), `NODE_NAME`; set `PUSH_RELAY_URL=https://rsi.am` if members will use the GenkiAI iOS app with notifications.
4. `docker compose up -d`
5. Create the first account. On first boot Studio writes a one-time setup token: `docker compose logs studio | grep setup-token` shows where, `docker compose exec studio cat /data/setup-token` prints it. Open `https://<NODE_HOST>`, enter the token, and create the owner account with a username (2-32 lowercase letters, digits, `.` `_` `-`; an e-mail address works too) and a password. The token file is deleted once the owner exists. An owner lands on the admin page after sign-in and reaches Studio with **Enter Studio** (`/studio`). Other members land on Studio. The admin page's **Members** section also sets the default language for new members. Until an owner sets it, new members get the owner's language. Existing members keep their own. Invite everyone else from the admin page: **Create invite link** gives a one-time link (valid 7 days); the new member opens it and chooses their own username and password. No e-mail addresses are involved. A pending invite can be revoked from the same table.
6. Forgotten passwords. An owner opens the admin page's member list and clicks **Reset password**: Studio prints a one-time reset link (valid 24 hours, works once) that the owner hands to the member, who opens it and sets a new password. Owners never set or see anyone's password. If the only owner is locked out, run `docker compose exec studio node client/server/dist/node-reset-link.js` on the server: it prints a 15-minute reset link for the owner (add the account's login name, a username or e-mail address, when the node has several owners). Using a reset link signs out every existing session of that account.

Then sign in to the engine CLIs once (Studio's account page runs the `claude` / `codex` logins and the Gemini login (Antigravity CLI, `agy`) inside the container; credentials live in the `genkiai-home` volume), and paste a Vercel AI Gateway key on the admin page — Studio writes it to `/data/gateway.key`, which the memory service reads for embeddings and extraction.

## Update

- The admin page's left panel ends with a **Version** block: the running build sha and the newest sha the registry holds for `${GENKIAI_IMAGE}:${GENKIAI_TAG}` (compose passes it as `STUDIO_IMAGE_REF`; Studio reads the `org.opencontainers.image.revision` label through the anonymous OCI pull token and caches the answer for 30 minutes). **Update** turns into the green primary button only when the two differ. With a private registry, or for an image built before the label existed, the block shows *Unknown* (hover for the reason) and the button stays plain.
- Admin page → **Update**: Studio calls the updater (`STUDIO_UPDATER_URL`, Bearer `UPDATER_TOKEN`), which pulls the current `${GENKIAI_TAG}` of the `studio` and `memory` images, recreates those two containers and removes the replaced images. It never polls on its own.
- **Auto-update** (checkbox under the Update button, on by default, only the owner can change it): every 10 minutes Studio reads the Version block (the registry answer is cached for 30 minutes, so a new image shows up within about 40 minutes). When a newer image exists and the node is idle (no running turn, no Auto-Run, no Teams meeting bot in a meeting, no meeting recording being transcribed or summarized), it runs the same path as the Update button by itself: pre-update backup, then the updater. A node without a backup volume does not update by itself; use the Update button there. The owner gets a push before the containers restart. An attempt that did not start is retried after 6 hours. With a private registry the version is unknown, so nothing happens.
- The updater runs with `--scope genkiai`: it only touches containers labelled both `com.centurylinklabs.watchtower.scope=genkiai` and `com.centurylinklabs.watchtower.enable=true` (`studio` and `memory`), so other containers on the host are never updated, even ones labelled for another watchtower. The scope label is on the `updater` container too, as watchtower requires. An unscoped watchtower elsewhere on the same host stops every other watchtower instance when it starts, this one included; run that one with `--scope none`. Two nodes on one host need two different scopes (change `genkiai` in all four places in `docker-compose.yml`).
- Manually: `docker compose pull && docker compose up -d`.
- A moving tag (`latest`) is what makes one-click updates find new versions. Pinning `GENKIAI_TAG` to a commit sha (the 12-character sha the Version block shows) and running `docker compose up -d` freezes the node until you edit `.env` again.
- The cloud browser image is pinned by digest and changes only with a new `docker-compose.yml` (GenkiAI Spaces use the same pin; both move together).

## Backups and restore

Studio runs `genkiai-backup.sh` every 12 hours inside the container (the same script Spaces use): an integrity-checked SQLite snapshot of `studio.db` into `/backups/snapshots` (14 kept = 7 days), plus `rsync` mirrors of the data directory (`/backups/data`), the company library (`/backups/library`) and the shared area (`/backups/shared`). Everything lands in the `backups` volume (`genkiai_backups`); copy it off the host regularly.

Every archive below contains credentials: the data directory holds the Vercel AI Gateway key, the password hashes and Studio's other key files; the volumes hold the CLI logins and `memory-service.secret`. The commands therefore write into a directory only you can open (mode 0700), create the archive with `umask 077` (mode 0600) inside the helper container, and then give it to your user (`tar` runs as root there, so the file would otherwise belong to root). Keep the archives at 0600 wherever you copy them, and prefer an encrypted destination.

```sh
B="$HOME/genkiai-archives" D=$(date +%F)
mkdir -p "$B" && chmod 700 "$B"
docker run --rm -v genkiai_backups:/b:ro -v "$B":/out debian:bookworm-slim \
  sh -c "umask 077 && tar czf /out/genkiai-backups-$D.tgz -C /b . && chown $(id -u):$(id -g) /out/genkiai-backups-$D.tgz"
```

Projects, staff workspaces, CLI logins and the memory store are **not** in that backup set, and `/backups` (Studio's snapshots and mirrors) never contains them. They live in three more volumes:

| Volume | Contents |
|---|---|
| `genkiai_tenant` | projects, staff workspaces, installed skills, the company library and shared area |
| `genkiai_genkiai-home` | the `genkiai` user's home: `claude` / `codex` / Gemini (`agy`) logins, caches |
| `genkiai_memory-data` | the memory service's `/app/data`: `graph.db`, the `lancedb` vector tables, `memory-service.secret` (the key Studio uses to call it) |

Back them up together, with your host's disk/volume snapshots or as tarballs while their writers are stopped (stopping `memory` is what makes the `graph.db` / `lancedb` copy consistent):

```sh
B="$HOME/genkiai-archives" D=$(date +%F)
mkdir -p "$B" && chmod 700 "$B"
docker compose stop studio memory
for v in tenant genkiai-home memory-data; do
  docker run --rm -v genkiai_${v}:/v:ro -v "$B":/out debian:bookworm-slim \
    sh -c "umask 077 && tar czf /out/genkiai-$v-$D.tgz -C /v . && chown $(id -u):$(id -g) /out/genkiai-$v-$D.tgz"
done
docker compose start memory studio
```

Run the `docker compose` commands from the `docker/` directory (where `docker-compose.yml` and `.env` are); the archives go to `$HOME/genkiai-archives`, not into that directory.

To back up only the memory store, stop and start just `memory` around its `tar` (Studio keeps running; memory lookups fail until it is back).

Restore the database (latest snapshot, or `--snapshot <file>` from `/backups/snapshots`):

```sh
docker compose stop studio
docker compose run --rm --no-deps --entrypoint /app/client/scripts/host/genkiai-restore.sh studio --no-service
docker compose start studio
```

`--no-service` is required: the container has no pm2; stopping the `studio` service first is what guarantees nothing holds the database open.

Restore the volumes from tarballs (take the ones from the same day as the database snapshot, so projects, memories and accounts match; this replaces everything in each volume):

```sh
B="$HOME/genkiai-archives" D=2026-10-30   # the archive directory and the date in the tarball names
docker compose stop studio memory
for v in tenant genkiai-home memory-data; do
  docker run --rm -v genkiai_${v}:/v -v "$B":/in:ro debian:bookworm-slim \
    sh -c "umask 077 && find /v -mindepth 1 -delete && tar xzf /in/genkiai-$v-$D.tgz -C /v"
done
docker compose start memory studio
```

`tar` runs as root in the helper container, so owners (uid 1000) and modes (`memory-service.secret` is 0600) come back as archived; `umask 077` only covers anything tar has to create without a recorded mode. The helper reads the archives in place from the 0700 directory; leave them at 0600 there (copies brought back from elsewhere: `chmod 600 "$B"/genkiai-*.tgz`). Restoring the database and the volumes together: stop both services once, run the volume loop and the `genkiai-restore.sh` command, then start `memory` and `studio`.

## Not included

- iOS push without `PUSH_RELAY_URL` (the APNs key belongs to the GenkiAI app's Apple team, so iOS notifications go through the central relay; the relay only sees opaque handles). Web Push works locally without it.
- Member mailboxes, the GenkiAI portal / Spaces switcher, AWS or Cloudflare integration, per-project OS user isolation.

## Things to know

- **Password reset is link-only.** There is no "forgot password" endpoint and no e-mail. Reset links come from an owner on the admin page, or from the `node-reset-link.js` command run on the server (Deploy step 6). That command is not a network entry point: whoever can run it already has the data volume.
- **Single uid.** Everything in the `studio` container runs as `genkiai` (uid 1000) with no sudo; user isolation (`STUDIO_UID_ISOLATION`) is off. All projects and assistant seats can read each other's files and the CLI credentials. Run a node for one team you trust.
- **Live View licence.** The `cloak` image ships CloakBrowser's free binary (no download at first start; only a Pro `CLOAKBROWSER_LICENSE_KEY` fetches newer builds). Its licence allows personal, commercial and internal use. Bundling, embedding or exposing the browser to third parties through an API — giving outside customers technical access to or control of it (hosted, browser-as-a-service) — needs a separate OEM / SaaS licence from CloakHQ. Using it for your own team on your own node is within the free terms. The Spaces that GenkiAI hosts on rsi.am carry the same terms for each Space's team: the Live View browser is for that team's internal use and must not be resold or exposed to outside parties.
- **Codex sandbox.** `codex exec --sandbox` (reviewer / bug-finder seats) relies on Linux namespaces that Docker's default seccomp and AppArmor profiles usually refuse. If codex seats fail with sandbox errors, either relax the `studio` service (`security_opt: ["seccomp=unconfined", "apparmor=unconfined"]` — weakens container isolation) or run codex without its own sandbox; the container is then the boundary.
- **Host kernel.** The containers share the host's kernel, so kernel flaws are the host's to patch. CVE-2026-98432 (a remote, unauthenticated use-after-free in the IPv4 TCP handshake) is fixed only by a kernel update and a reboot; the reported root exploit needs an MPTCP listener. The MPTCP switch is per network namespace and every new namespace starts with it on, so the host's setting does not reach the containers: `docker-compose.yml` sets `net.mptcp.enabled: 0` on every service that has its own network (`x-kernel-hardening`). After you take a compose file with that line, run `docker compose up -d` so the containers are recreated, then check each one from the host with `sudo nsenter -t "$(docker inspect -f '{{.State.Pid}}' <container>)" -n cat /proc/sys/net/mptcp/enabled` (expect `0`; some images, such as watchtower, have no shell or `cat`, so read it from the host). Set it on the host as well (for example `net.mptcp.enabled=0` in `/etc/sysctl.d/99-genkiai.conf`) unless you use MPTCP.
- **Remote Assist** binaries (`genkiai-assist` for Windows, Linux and macOS) are built into the image and served by the node itself at `https://<NODE_HOST>/dl/`.
- **Engine CLI versions** are pinned in the image (`CLAUDE_CODE_VERSION`, `CODEX_VERSION`, `AGY_VERSION_DIR` build args); a new image brings new versions. `claude` and `codex` do not self-update. The Antigravity CLI (`agy`) is `/usr/local/bin/agy`, owned by root, which the `genkiai` user cannot overwrite, and every `agy` process Studio starts runs with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, so its background self-update is off.
- **pnpm** is preinstalled through Corepack at the version pinned in `client/package.json` (`packageManager`, hash-checked at build time) into a read-only `COREPACK_HOME=/usr/local/share/corepack`, so Studio's verification runs and web previews work offline. A project whose `packageManager` pins a different pnpm version cannot download it there; run that project's commands with `COREPACK_HOME=$HOME/.cache/node/corepack`.
- **Docker API version.** watchtower 1.7.1 defaults to Docker API 1.25, which Docker Engine 29+ rejects; compose sets `DOCKER_API_VERSION=1.44` (`UPDATER_DOCKER_API_VERSION` in `.env`). On an engine older than 25 set it to the value of `docker version --format '{{.Server.APIVersion}}'`.

## What the images contain

Compiled output only. The build stage deletes every `src/` directory after compiling (`build-release.sh`), and `docker/slim-release.mjs` then strips comments and whitespace from the compiled JavaScript under `client/{server,shared,agent}/dist` and `client/scripts/host` (identifiers are kept, so log lines and class names read as before), deletes all `*.d.ts` declarations and every `*.md` under `client/` plus `client/pnpm-lock.yaml`. No source maps are emitted. `skills/` keeps its SKILL.md files because Studio reads them at run time. This raises the cost of reading the platform code; it is not protection, JavaScript stays readable.

## Building and publishing the images (maintainers)

Build from the repository root on a clean checkout; one commit gives one tag. `check-context.mjs` verifies that the build context matches HEAD and the release boundary in `docker/artifact-boundary.mjs` (the file set and the skills allowlist that Spaces use too), that no file named like a secret (the list in `client/server/src/control-paths.ts`: `KEYS.md`, `.env*`, private keys, `.ssh`, `.aws` …) enters the context, and prints the 12-character sha:

```sh
SHA=$(node docker/check-context.mjs) && \
docker buildx build -f docker/memory.Dockerfile --platform linux/amd64,linux/arm64 --build-arg GIT_SHA=$SHA \
  -t ghcr.io/greatcodeeer/genkiai-memory:$SHA --push . && \
docker buildx build -f docker/Dockerfile --platform linux/amd64,linux/arm64 \
  --build-arg GIT_SHA=$SHA --build-arg PUBLISHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ) \
  -t ghcr.io/greatcodeeer/genkiai-studio:$SHA --push .
```

Then test both `:$SHA` images. Move `latest` only after both pass, memory first:

```sh
docker buildx imagetools create -t ghcr.io/greatcodeeer/genkiai-memory:latest ghcr.io/greatcodeeer/genkiai-memory:$SHA && \
docker buildx imagetools create -t ghcr.io/greatcodeeer/genkiai-studio:latest ghcr.io/greatcodeeer/genkiai-studio:$SHA
```

Auto-update compares only the Studio image's revision. If `studio:latest` moves before `memory:latest`, a node that updates in between keeps the old memory image until the next release. A failed build moves no `latest` tag. Before you promote, write down the current digests (`docker buildx imagetools inspect …:latest`). If the Studio promotion fails, run it again. If it keeps failing, point `memory:latest` back to the old digest, so new installs do not mix two releases. A node that updated in that window runs the new memory image with the old Studio image, and its Version block still shows it as current. Press **Update** on that node again after both `latest` tags point to one release.

The registry packages must be public (or every node must `docker login` and mount its credentials into the updater). Cross-architecture builds under QEMU work but are slow (native addons compile under emulation); building each architecture on a native builder is faster.

Optional build args of the Studio image: `CLAUDE_CODE_VERSION` (default 2.1.325), `CODEX_VERSION` (0.169.0), `AGY_VERSION_DIR` (1.5.23-4790387785728000) with `AGY_SHA512_AMD64` / `AGY_SHA512_ARM64` (the Antigravity CLI tarball is checked against these before it is unpacked; take them from the release manifests `linux_amd64.json` / `linux_arm64.json` and change all three together), `UV_VERSION` (0.11.17, same as Spaces) with `UV_SHA256_AMD64` / `UV_SHA256_ARM64` (the release tarball is checked against these before it is unpacked; change all three together), `RELEASE_REASON`. Base images and third-party images are pinned by tag and multi-arch digest; to upgrade one, change the tag and the digest together. The Studio image is built by `client/scripts/host/build-release.sh`, the same recipe Spaces use, on Node 24.18.1 (Node ≥ 24.19 headers make better-sqlite3 abort; do not bump the base images).

The memory image compiles only `src/` with `tsc`. `@aws-sdk/client-s3`, `ioredis` and `mysql2` are still in the root `dependencies` (no caller in `src/`), so they are installed into the image until the dependency table is trimmed. Its default `config.json` is `docker/memory.config.json`; mount your own at `/app/config.json` to change models. What the default sets:

- `embedding.provider: "gateway"` and the four model roles on `openai` with `ai.openai.base_url` = `https://ai-gateway.vercel.sh/v1`: embeddings and extraction use the node's gateway key (`GENKIAI_GATEWAY_KEY`, else the `GENKIAI_GATEWAY_KEY_FILE` the admin page writes, else `ai.vercel_gateway.api_key`).
- Two separate credentials. While `ai.openai.base_url` points anywhere other than `api.openai.com` (the gateway here), the model roles use only the gateway key; an `ai.openai.api_key` is never sent there. `ai.openai.api_key` is the direct OpenAI key for meeting transcription, which always calls `api.openai.com`; set it only if you want meeting transcription. With `base_url` unset or on `api.openai.com`, the model roles use `ai.openai.api_key` as well.
- `ai.vercel_gateway.unlimited: true`: no voice usage quotas (dictation dollars per day, call and meeting minutes per week), because a self-node has no plan tiers. The anti-abuse limits stay: call-secret issue rate (30 per hour, 100 per 24 hours per member), at most 3 calls that have not reported usage yet, at most 2 dictations transcribing at once. The memory service logs `voice quotas: unlimited (self-node)` at startup.
