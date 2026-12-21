# SyncPad

[![CI](https://github.com/yashasl/SyncPad/actions/workflows/ci.yml/badge.svg)](https://github.com/yashasl/SyncPad/actions/workflows/ci.yml)

SyncPad is a real-time collaborative plain-text editor, like a minimal Google Docs. Everyone
who opens the same link edits the same document live, and edits made offline merge when the
connection comes back. Merging is done by a **CRDT written from scratch** (RGA), not a
library: every replica converges to the same text no matter in which order edits arrive.

- **TypeScript** monorepo: `packages/crdt` (pure CRDT), `apps/server` (Node, `ws`, `pg`,
  no framework), `apps/web` (Vite + React, a plain `<textarea>`).
- **Collaboration UX**: live cursors and selections with names, who-is-here chips, comment
  threads anchored to text, collaborative undo/redo (only your own edits), version history
  with restore, export/import (.txt/.md), word count, and for signed-in users a searchable
  "My documents" page, titles, sharing, ownership transfer, invitations and deletion.
- **Fast on big documents**: the CRDT keeps its order in cached blocks, so a keystroke on a
  100 000-character document costs about 0.2 ms (`npm run bench`; it was about 22 ms).
- **Postgres** stores every operation (so every past version can be rebuilt) plus a snapshot
  per document for fast loading; documents survive refreshes and restarts.
- **Hardened by default**: strict protocol validation, Origin checks, rate and size limits,
  security headers, non-root read-only containers. Every control has a test
  ([SECURITY.md](SECURITY.md)).

## Contents

- [How the CRDT works](#how-the-crdt-works)
- [Architecture](#architecture)
- [Project layout](#project-layout)
- [Run with Docker](#run-with-docker)
- [HTTPS with nginx (optional)](#https-with-nginx-optional)
- [Sign in with Google (optional, via Firebase)](#sign-in-with-google-optional-via-firebase)
- [Configuration](#configuration)
- [Development](#development)
- [Tests](#tests)
- [Security model](#security-model)
- [CI/CD](#cicd)
- [Known limitations](#known-limitations)
- [Roadmap](#roadmap)

## How the CRDT works

Each character is a node with a unique id `{c: clientId, n: counter}` (a Lamport timestamp)
and a pointer to the character it was typed after (its _parent_; the start of the
document is `ROOT`). The document is a tree:

- children of a node are sorted by id, **highest first** (compare `n`, then `c`);
- the text is a **pre-order walk** of the tree, skipping deleted characters;
- a delete only marks a character as a _tombstone_, so later inserts can still anchor to it.

Because the tree's shape depends only on _which_ operations exist, not on the order they
arrived in, applying the same set of operations anywhere gives the same text. Operations
that arrive before their parent wait in a bounded pending buffer.

**Worked example.** Alice (`a`) and Bob (`b`) both see `A` (id `a:1`). At the same time,
Alice types `B` after it and Bob types `C` after it:

```
Alice: ins B, id a:2, parent a:1        Bob: ins C, id b:2, parent a:1

           ROOT                 Both ids have n = 2, and "b" > "a",
             |                  so b:2 sorts first among a:1's children.
           A (a:1)
          /       \             Pre-order walk:  A, C, B
     C (b:2)    B (a:2)         Both replicas show "ACB".
```

The randomized test suite replays thousands of edits for 3 and 5 replicas with random
delivery order, duplicates and late messages, and checks that all replicas end identical.

The package's API and a usage example are in [packages/crdt/README.md](packages/crdt/README.md).

## Architecture

```
  Browser (React textarea)                  docker compose
  ┌──────────────────────┐   HTTP / WS   ┌─────────────────────────────┐
  │ SyncClient           │──────────────▶│ web: nginx (unprivileged)   │ :8080
  │  · RGA replica       │   same origin │  · static app, CSP headers  │
  │  · outbox + lastSeq  │               │  · /ws, /api, /health proxy │
  │  · caret restore     │               │  · limit_req / limit_conn   │
  └──────────────────────┘               └──────────────┬──────────────┘
                                                        │ frontend network
                                         ┌──────────────▼──────────────┐
                                         │ server: Node + ws + pg      │
                                         │  · validate, bind clientId  │
                                         │  · per-doc seq, broadcast   │
                                         │  · rate / size / conn caps  │
                                         └──────────────┬──────────────┘
                                                        │ backend network (internal)
                                         ┌──────────────▼──────────────┐
                                         │ postgres:16 (not published) │
                                         │  documents, operations      │
                                         └─────────────────────────────┘
```

Protocol (JSON over WebSocket, `/ws?doc=<uuid>`): the client sends
`{type:"hello", clientId, since}`, the server replies with the history after `since` in
pages of up to 2 000 ops, then every accepted op is broadcast as `{type:"op", seq, op}` to
everyone in the document, sender included. Sequence numbers are assigned per document
under a row lock, so a client that reconnects with the last `seq` it saw misses nothing.

## Project layout

```text
packages/crdt/        @syncpad/crdt: the RGA CRDT and the text diff (no dependencies)
apps/server/          @syncpad/server: WebSocket sync, auth API, Postgres store
  src/                  server.ts (WebSocket), api.ts (HTTP API), protocol.ts (validation)
  migrations/           numbered .sql files, applied on startup
apps/web/             @syncpad/web: Vite + React client
  src/sync.ts           SyncClient: replica, outbox, reconnects (no React)
  nginx/                nginx config for the web image
docker/postgres/      init script that creates the least-privilege app role
scripts/              smoke tests, CRDT benchmark, dev certificate, fake Firebase
```

## Run with Docker

Requires Docker with Compose v2.

```sh
git clone https://github.com/yashasl/SyncPad.git && cd SyncPad
cp .env.example .env
docker compose up --build
```

Open http://localhost:8080. A new document link is created for you; open the same link in a
second tab (or send it to someone) to edit together. Stop with `docker compose down`
(add `-v` to delete the data).

## HTTPS with nginx (optional)

The bundled nginx can terminate TLS itself. It serves the app on `https://`, redirects HTTP
to HTTPS, and runs WebSockets over `wss://`:

```sh
npm ci && npm run cert:dev      # certificate for localhost in docker/nginx/certs/
docker compose -f docker-compose.yml -f docker-compose.tls.yml up --build -d
```

Open https://localhost. `cert:dev` creates a throwaway local CA and a certificate for
`localhost`; the browser warns until you trust `docker/nginx/certs/ca.pem` (or click through
for a local test). For a real server, put your own `cert.pem` (full chain) and `key.pem` in
`docker/nginx/certs/`, and set `TLS_PUBLIC_URL` and `TLS_ALLOWED_ORIGINS` in `.env` to your
https origin. The folder is git-ignored.

- **TLS**: TLS 1.2 and 1.3 only, forward-secret ciphers, HTTP/2, no session tickets.
- **Redirects**: ports 80 and 8080 answer `301` to `https://`. HSTS (1 year) is sent for
  real host names but not for `localhost`, so `http://localhost:5173` keeps working.
- **Routing**: `/ws` (WebSocket upgrade), `/api/`, `/health` go to the server; everything
  else is the static app (`apps/web/nginx/`: `site.conf` is shared by both modes).
- **Rate limits** (per IP, a second layer in front of the server's own limits): `/api`
  10 r/s (burst 20), sign-in 6/min (burst 10), new `/ws` handshakes 5/s (burst 50), and at
  most 20 open `/ws` connections. Over the limit nginx answers `429`.

## Sign in with Google (optional, via Firebase)

Without Firebase settings SyncPad runs in link-only mode (v0.1). With them, users sign in with
Google through Firebase Authentication, create **private documents**, and share them by email
as **editor** or **viewer**, or open them to "anyone with the link" (view or edit).

1. In the [Firebase console](https://console.firebase.google.com/), open your project →
   **Build → Authentication → Sign-in method** and enable **Google**.
2. **Authentication → Settings → Authorized domains**: `localhost` is there by default; add your
   production domain when you deploy.
3. **Project settings → General → Your apps → Web app** shows a config like
   `const firebaseConfig = { apiKey, authDomain, projectId, ... }`. Copy three values into your
   local `.env` (they are public identifiers, not secrets; SyncPad does not use Analytics):

   ```sh
   PUBLIC_URL=http://localhost:8080
   FIREBASE_PROJECT_ID=<projectId>
   FIREBASE_API_KEY=<apiKey>
   FIREBASE_AUTH_DOMAIN=<authDomain>      # e.g. <projectId>.firebaseapp.com
   ```

4. `docker compose up -d --build`, open http://localhost:8080 and click **Sign in with Google**.

How it works: the browser loads the Firebase SDK only when you click sign-in, shows Google's
popup, and sends the resulting Firebase ID token once to `POST /api/auth/firebase`. The server
verifies it against Google's published certificates (RS256, issuer, audience = project id,
expiry, recent sign-in, verified email, Google provider) and sets SyncPad's own HttpOnly
session cookie; Firebase is then signed out in the browser. You can invite any email address:
if that person has no account yet, the invitation is applied the first time they sign in. In
production `PUBLIC_URL` must be your https origin.

## Configuration

The server reads its settings from the environment and refuses to start if a value is
invalid. Copy `.env.example` to `.env` for Docker; every variable is listed there with a
fake example value.

| Variable                                                          | Default                 | Purpose                                                             |
| ----------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------- |
| `DATABASE_URL`                                                    | required                | Postgres connection string (Docker Compose builds its own)          |
| `ALLOWED_ORIGINS`                                                 | required                | Comma-separated exact origins allowed to open `/ws` and call `/api` |
| `PORT`                                                            | `8080`                  | HTTP and WebSocket port                                             |
| `TRUST_PROXY`                                                     | `false`                 | Read the client IP from `X-Forwarded-For` (only behind nginx)       |
| `PUBLIC_URL`                                                      | `http://localhost:8080` | Public origin; `https://` makes session cookies `Secure`            |
| `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN` | empty                   | Enable Google sign-in; leave all three empty for link-only mode     |
| `MAX_LOGINS_PER_IP_PER_10_MIN`                                    | `20`                    | Sign-ins per IP per 10 minutes                                      |
| `MAX_CONNECTIONS_PER_IP` / `MAX_CONNECTIONS_PER_DOC`              | `20` / `50`             | Open WebSocket connections                                          |
| `OPS_PER_SECOND` / `OPS_BURST`                                    | `50` / `200`            | Per-socket token bucket for edits                                   |
| `MAX_OPS_PER_DOC`                                                 | `200000`                | Operations stored per document                                      |
| `MAX_NEW_DOCS_PER_IP_PER_HOUR`                                    | `30`                    | New documents per IP                                                |
| `DB_STATEMENT_TIMEOUT_MS`                                         | `5000`                  | Postgres `statement_timeout` for the server's pool                  |

HTTPS mode adds `HTTP_PORT`, `HTTPS_PORT`, `TLS_PUBLIC_URL` and `TLS_ALLOWED_ORIGINS` (see
[HTTPS with nginx](#https-with-nginx-optional)).

## Development

Requires Node 26 (see `.nvmrc`) and Docker for Postgres.

```sh
npm ci

# Postgres for development (local only)
docker run -d --name syncpad-dev-pg -e POSTGRES_PASSWORD=devonly -p 127.0.0.1:5432:5432 postgres:16

# Terminal 1: sync server on :8080 (tsx watch)
DATABASE_URL=postgres://postgres:devonly@127.0.0.1:5432/postgres \
ALLOWED_ORIGINS=http://localhost:5173 npm run dev -w @syncpad/server

# Terminal 2: web app on :5173 (proxies /ws and /api to :8080)
npm run dev -w @syncpad/web
```

Then open http://localhost:5173. See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks to run
and the pull-request workflow.

## Tests

| Command                                                | What it runs                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`                                             | Unit tests: CRDT (incl. seeded convergence), server config/protocol/limits, web sync client (fake WebSocket)                                                                                                                                                                                                              |
| `npm run test:integration`                             | Server against a real Postgres: sync, paging, reconnects, every adversarial case. Needs `TEST_DATABASE_URL` pointing at a role that can `CREATE DATABASE`, e.g. `postgres://postgres:devonly@127.0.0.1:5432/postgres`                                                                                                     |
| `npm run smoke`                                        | End-to-end checks through http://localhost:8080 against `docker compose up`                                                                                                                                                                                                                                               |
| `npm run smoke:auth`                                   | Firebase sign-in exchange, roles, CSRF and IDOR through the Docker stack using a fake Firebase certificate endpoint; start the stack with `docker compose -f docker-compose.yml -f docker-compose.auth-test.yml up --build -d --wait`                                                                                     |
| `npm run smoke:tls`                                    | HTTPS mode: certificate, TLS versions, HTTP/2, redirects, HSTS, `wss://`. Start with `npm run cert:dev` and `docker compose -f docker-compose.yml -f docker-compose.tls.yml up --build -d --wait`; run the other smoke tests over HTTPS with `SMOKE_BASE=https://localhost NODE_EXTRA_CA_CERTS=docker/nginx/certs/ca.pem` |
| `npm run lint` / `npm run typecheck` / `npm run build` | ESLint + Prettier, strict TypeScript, ordered build (crdt → server → web)                                                                                                                                                                                                                                                 |

Extra convergence seeds: `CRDT_SEEDS=7,8,9 npm test -w @syncpad/crdt`.

## Security model

Signed-in users get private documents with owner / editor / viewer roles. Sessions are
HttpOnly SameSite cookies whose tokens are stored only as hashes, and every state-changing
request is CSRF-checked. Anonymous (v0.1-style) documents follow "anyone with the link can
edit". Serve it over HTTPS in production. The full threat model and every control's test
are in [SECURITY.md](SECURITY.md); please report vulnerabilities privately as described there.

## CI/CD

- **CI** (`.github/workflows/ci.yml`, on pushes to `main` and pull requests): lint,
  typecheck, unit tests, build and `npm audit`; integration tests against a Postgres 16
  service; `docker compose up --build` + smoke test; CodeQL.
- **CD** (`.github/workflows/cd.yml`): after CI succeeds on `main`, builds both images and
  pushes them to GHCR as `ghcr.io/yashasl/syncpad-server` and `ghcr.io/yashasl/syncpad-web`
  (tags: commit SHA and `latest`). The deploy job is disabled until hosting exists.
- **Dependabot** keeps npm packages, base images and actions up to date.

## Known limitations

- A character is one Unicode code point, so emoji are never broken. Multi-code-point
  emoji (family/ZWJ sequences, flags, skin tones) are several characters: concurrent edits
  can separate them into their parts, though the text always stays valid.
- Every keystroke is an operation and tombstones are never removed, so document size grows
  with history (capped at 200 000 ops per document by default). Snapshots keep loading fast,
  but old history is never compacted.
- Rate limits are in memory and per server process; a single server instance is assumed.
- Collaborator cursors are drawn by an overlay that mirrors the textarea's layout; unusual
  fonts or browser zoom levels can offset them slightly.
- Anonymous documents can be read and edited by anyone with the link.
- An invitation for someone without an account waits until they sign in with that exact
  Google email; no invitation email is sent.
- Sign-in requires Google via Firebase; the strict CSP is widened only for Firebase
  (`apis.google.com`, the Identity Toolkit/Secure Token APIs, `*.firebaseapp.com`).
- HTTPS mode publishes ports 80 and 443 on the host. If they are taken, set `HTTP_PORT` and
  `HTTPS_PORT` in `.env` (and `TLS_PUBLIC_URL`/`TLS_ALLOWED_ORIGINS` to
  `https://localhost:<HTTPS_PORT>`); redirects follow `HTTPS_PORT`.

See [PROGRESS.md](PROGRESS.md) for the full build log, decisions and verification results.

## Roadmap

- Compacting very old history (snapshots already make loading fast; ops are kept for history).
- More identity providers through Firebase (GitHub, Microsoft) and enterprise SSO.
- Offline mode (keep editing without a connection, saved in the browser).
- Rich text.
- Horizontal scaling (shared pub/sub, e.g. Redis) and hosting with continuous deployment.
- Load testing.
