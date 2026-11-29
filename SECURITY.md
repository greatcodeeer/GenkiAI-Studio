# Security

## Report a vulnerability

Send the report to <dev@rsi.am>. Do not open a public issue for a vulnerability. Include the build sha (admin page, **Version**), the steps to reproduce it, and what an attacker gains.

## What a node isolates

A node is built for one team whose members trust each other.

- **The internet from the node.** Only the `edge` container publishes ports. Sign-in, invite links, reset links, sessions and WebSocket connections are authenticated; state-changing requests must come from the node's own origin.
- **Containers from the host.** Studio and the memory service run as uid 1000 with no sudo. Third-party images are pinned by digest.

## What a node does not isolate

- **Members from each other.** Every seat runs as the same user in the `studio` container. A seat can read the files of every project and assistant, and the `claude` / `codex` logins.
- **Seats from the node itself.** A seat has an unrestricted shell as the user that runs Studio. It can read and write Studio's data directory, which holds the account database. The owner and member roles therefore limit what people can do through the app, not what a member can do through a seat. Invite only people you would make an owner.
- **Seats from the content they read.** A seat that opens a hostile web page, repository or document can be instructed by it (prompt injection) and then acts with everything listed above. Treat a node as exposed to the content its seats process.
- **The node from its updater.** The `updater` container holds the Docker socket and pulls the image tag named in `.env`. Whoever can publish to that tag can run code on the node. Pin `GENKIAI_TAG` to a commit sha, or build your own images, if you do not want to extend that trust.

## Hardening

- Put the node on its own host or VM. Do not share the Docker host with unrelated services.
- Back up the volumes (see `docker/README.md`) and keep the archives encrypted: they contain credentials.
- Behind your own reverse proxy, send `X-Forwarded-For` and strip the `X-GenkiAI-Platform-Token` and `X-GenkiAI-Seat-Token` request headers, as `docker/Caddyfile` does.
