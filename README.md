# GenkiAI

GenkiAI Studio is a self-hosted workspace where a team runs AI coding agents (`claude`, `codex`) on shared projects: a web app, project and assistant seats, a memory service, a cloud browser for Live View, and remote access to team members' own machines.

This repository holds the node: everything that `docker compose up -d` runs on your own server. Accounts are local (username and password). A node needs no GenkiAI account and no central service; the optional iOS push relay is the only one it can use.

## Run a node

Follow [docker/README.md](docker/README.md) (Chinese: [docker/MANUAL.zh.md](docker/MANUAL.zh.md)). It covers requirements, deployment, updates, backups and restore.

## Layout

| Path | Contents |
|---|---|
| `client/server` | Studio server (HTTP and WebSocket), seat orchestration |
| `client/web` | Web app (React, Vite) |
| `client/shared` | Protocol and types shared by server, web and agent |
| `client/agent` | Machine agent that runs the seat CLIs |
| `client/assist` | `genkiai-assist`, the Remote Instance program (Go) |
| `src` | Memory service |
| `skills` | Built-in skills seeded into every node; each skill carries its own licence |
| `docker` | Dockerfiles, compose file, build checks |

## Build the images

See "Building and publishing the images" in [docker/README.md](docker/README.md). `node docker/check-context.mjs` checks the build context before a build.

## Not in this repository

- The hosted GenkiAI Spaces service (portal, billing, provisioning) and its operations tooling.
- The iOS app.
- The test suites and recorded fixtures. They depend on the hosted service's build output and are not published yet.
- Four document skills (`docx`, `pdf`, `pptx`, `xlsx`) whose licence does not allow redistribution. `docker/artifact-boundary.mjs` and `.dockerignore` still list them; a build from this repository does not contain them.

## Security

Read [SECURITY.md](SECURITY.md) before you run a node for other people. It describes what a node does and does not isolate, and how to report a vulnerability.

## Licence

Copyright (C) 2026 Meng

GenkiAI is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License, version 3, as published by the Free Software Foundation ([LICENSE](LICENSE)). It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the licence for details.

If you run a modified version for other people over a network, the licence requires you to offer them the source of your version.

The skills under `skills/` are separate works. A skill directory that carries its own `LICENSE` file is under that licence, not under the AGPL.
