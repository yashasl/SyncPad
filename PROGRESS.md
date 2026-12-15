# SyncPad — Progress Log

Each entry records the phase, the commands actually run, their real results, decisions and
known limitations.

## P0 — Base scaffold (2026-12-06)

**Environment checks (real output)**

- `node -v` → initially `v22.23.2`. The official schedule
  (`nodejs/Release/schedule.json`) shows v26 "Lithium": LTS 2026-10-28, maintenance
  2027-10-20, and v24 entered maintenance 2026-10-20, so **Node 26 is the Active LTS**.
  Installed with `winget install OpenJS.NodeJS.LTS` → `v26.14.0`, npm `11.21.3`.
  `.nvmrc` = `26`.
- `docker --version` → `Docker version 29.6.2`; `docker compose version` → `v5.3.1`. The Docker
  daemon was **not running** at the time (needed from P3).
- `gh` was not on PATH; `gh version 2.106.1` is installed at `C:\Program Files\GitHub CLI` and is
  not logged in yet (needed in P8).
- `git ls-remote https://github.com/yashasl/SyncPad.git` → empty repo, reachable.
- The parent folder (`C:/Users/yasha`) is itself a git repo. SyncPad was initialised as its own
  repo (`git init -b main` inside `SyncPad/`) so nothing is committed to the parent repo.

**Dependency verification** (`npm view <pkg> version`, 2026-12-06)

| Package                | Version          | Notes                                                                                                      |
| ---------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| typescript             | 6.0.3            | `latest` is 7.0.2, but typescript-eslint 8.74.0 peer range is `>=4.8.4 <6.1.0`; pinned to the newest 6.0.x |
| typescript-eslint      | 8.74.0           | peer `eslint ^8.57.0 \|\| ^9.0.0 \|\| ^10.0.0`                                                             |
| eslint / @eslint/js    | 10.16.0 / 10.0.1 | engines `^20.19.0 \|\| ^22.13.0 \|\| >=24`                                                                 |
| eslint-config-prettier | 10.1.9           | turns off rules that clash with Prettier                                                                   |
| globals                | 17.15.0          | node/browser globals for ESLint                                                                            |
| prettier               | 3.10.2           |                                                                                                            |
| vitest                 | 5.1.2            | engines include `>=26.0.0`                                                                                 |
| @types/node            | 26.6.11          | matches Node 26                                                                                            |

Checked in `node_modules`: `eslint/config` exports `defineConfig` and `globalIgnores`;
`typescript-eslint` exports `configs.recommendedTypeChecked` and `configs.disableTypeChecked`.
`tsx` (4.23.15) is verified to exist but not installed yet; it is added with the server in P4.

**Decisions**

- Workspace packages export TS sources under a custom condition `@syncpad/source`
  (`customConditions` in `tsconfig.base.json`), so typecheck/tests/dev need no prior build.
  The server's production build (`tsconfig.build.json`) clears that condition and typechecks
  against `@syncpad/crdt/dist`, which is why root `build` runs crdt → server → web.
- Type-aware ESLint (`recommendedTypeChecked` + `projectService`), Prettier enforced by
  `npm run lint` (`eslint . && prettier --check .`).
- Workspaces get a `test` script only once they have tests (root uses `--if-present`), instead
  of `--passWithNoTests`, so a package with tests can never silently pass with zero tests.
- `apps/web` is TypeScript only for now; Vite/React are added in P6 (rule 6).
- CLAUDE.md keeps sections 1, 3, 4 and 4.5 verbatim inside a `text` fence; Prettier's Markdown
  formatter otherwise re-indented the 4.5 sub-headings under the previous bullet.

**Gate** (clean `rm -rf node_modules` first, Node v26.14.0)

- `npm ci` → `found 0 vulnerabilities`, exit 0
- `npm run lint` → `All matched files use Prettier code style!`, exit 0
- `npm run typecheck` → crdt, server, web: exit 0
- extra: `npm test` → exit 0 (no test scripts yet); `npm run build` → exit 0, produced
  `packages/crdt/dist` and `apps/server/dist`

**Known limitations**

- Docker daemon and `gh auth` still need to be set up by the user before P3 and P8.
- SECURITY.md is a stub; private vulnerability reporting must be enabled in the GitHub repo
  settings for the reporting link to work.

## P1 — CRDT core (2026-12-06)

**What was built**: `packages/crdt/src/rga.ts` — `Id`, `Op`, `ROOT`, `MAX_N` (2^31 - 1),
`MAX_PENDING` (10 000), `key`, `opKey`, `compare`, typed `CrdtError` (`INVALID_OP`,
`N_OUT_OF_RANGE`, `PENDING_FULL`, `UNKNOWN_ID`), and class `Rga` with `apply`,
`localInsert`, `localDelete`, `text`, `visibleIds`, `visibleCountThrough`, `has`, `clock`,
`pendingCount`. No Node or browser APIs.

**Decisions**

- Pending ops are indexed by the key of the node they wait for. When a node is inserted, its
  waiters are applied and any node they insert is processed the same way (a worklist that
  runs until no progress). This gives the same result as "retry every buffered op until no
  progress" but costs O(ops that became ready) instead of O(pending²) per apply.
- `apply()` also rejects `ins` with `id.n <= parent.n`: an honest replica always has
  `clock >= parent.n` before inserting, so this never rejects a real op, and it gives the
  server a cheap sanity check.
- `apply()` returns `'applied' | 'duplicate' | 'pending'` so the client and server can tell
  what happened without inspecting state.
- `ch.length === 1` is enforced; lone surrogates are allowed in the CRDT because a typed emoji
  becomes two single-code-unit inserts (documented limitation from the fixed decisions).

**Gate**

- `npm test -w @syncpad/crdt` → `Test Files 1 passed (1)`, `Tests 18 passed (18)`
  (worked example, duplicates, child-before-parent, delete-before-insert, tombstones, Lamport,
  MAX_N/0/2^53 rejection, malformed ops, pending cap, 50 000-deep chain without recursion).
- `npm run lint` → clean; `npm run typecheck` → exit 0; `npm run build` → exit 0 (tests are
  excluded from `dist`).

**Known limitations**

- `text()`, `visibleIds()` and `localInsert/Delete` are O(document size including tombstones)
  per call. Fine for the 200 000-op document cap; an indexed structure is future work.

## P2 — Convergence suite, caret helper and limit tests (2026-12-06)

**What was built**

- `caret.test.ts` — `visibleCountThrough` for ROOT, visible ids and tombstones, unknown id,
  and caret/selection restore when remote inserts land before/after/at the caret and when the
  anchor character is deleted.
- `convergence.test.ts` — seeded mulberry32 PRNG; 3 and 5 replicas, 600 rounds each. Every
  round each replica may insert/delete (broadcast to the other inboxes); random messages are
  then delivered from random inboxes in random order (so children often arrive before
  parents), 10% of deliveries are duplicates, and whatever is left is drained in random
  order at the end. Asserts identical `text()`, `pendingCount === 0`, and that the run
  really produced duplicates and buffered ops. Seeds are overridable with `CRDT_SEEDS`; the
  seed is logged on failure.
- MAX_N (0, 2^31, 2^53) and MAX_PENDING tests are in `rga.test.ts` (P1).
- crdt typecheck now runs two configs: `tsconfig.json` (with tests, Node types) and
  `tsconfig.build.json` (library only, `types: []`). Verified with a temporary probe file
  that a `process` reference in library code fails with TS2591.

**Gate**

- `npx vitest run --root packages/crdt` → `Test Files 3 passed (3)`, `Tests 38 passed (38)`
  (default seeds 1, 42, 1337, 20261206, 987654321 × 3 and 5 replicas).
- `CRDT_SEEDS=1701756692,1052444838,739628373,1743789050,2099693949` (5 random seeds) →
  `Tests 11 passed (11)`. 0 divergences in 20 randomized runs.
- Mutation check: replacing the sorted sibling insert with `children.push(node)` made all 10
  convergence tests fail with `convergence failure: replicas=… seed=…`; file restored with
  `git checkout`.
- `npm run lint`, `npm run typecheck`, `npm run build` → exit 0.

**Known limitations**

- The simulation delivers every op to every replica eventually (no permanent loss); message
  loss is the sync layer's job (outbox + `since`) and is tested in P5/P6.

## P3 — Migrations and runner (2026-12-06)

**Environment**: Docker Desktop started (`docker info` → `29.6.2 linux`). `docker pull
postgres:16` → `PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1)`. Local test container
`syncpad-pg-test` bound to `127.0.0.1:55432` (dev only; compose will not publish Postgres).

**Dependencies** (verified with `npm view`, pinned exactly)

- `pg` 8.23.1 (spec: server DB driver). ESM entry exports `Pool` and `escapeIdentifier`.
- `@types/pg` 8.23.1 (dev): types for `pg`.
- `tsx` 4.23.15 (dev): spec's dev runner, used now for `npm run migrate`.
- npm 11 reported `esbuild@0.28.2 (postinstall)` as not covered by `allowScripts`. Left
  unapproved: tsx works without it (`tsx ok v26.14.0`) because the binary ships in the
  platform optional dependency.

**What was built**

- `apps/server/migrations/001_init.sql` — `documents` and `operations` exactly as specified.
- `apps/server/src/migrate.ts` — numeric-ordered files (duplicate numbers rejected),
  `schema_migrations(version, applied_at)`, session `pg_advisory_lock` held for the whole run,
  each file + its version row in one transaction, client destroyed (not pooled) on failure.
- `apps/server/src/migrate-cli.ts` (`npm run migrate -w @syncpad/server`).
- Integration tests (`npm run test:integration`, needs `TEST_DATABASE_URL`, fails loudly if
  missing). Each test creates its own database; names are random hex quoted with
  `escapeIdentifier` (identifiers cannot be bind parameters).

**Gate**

- `npm run test:integration` → `Tests 5 passed (5)`: clean apply + exact columns +
  unique `(doc_id, op_key)` + cascade; re-run leaves columns, constraints and
  `schema_migrations.applied_at` identical; two pools migrating the same fresh DB at once,
  5 times, apply each file exactly once; a failing migration rolls back fully and the lock
  is released; duplicate numbers are rejected.
- Mutation check: replacing the advisory lock with a no-op made the race test fail with
  `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`; restored.
- Manual CLI on a clean DB: run 1 → `migrations: 1 applied (001_init.sql), 0 already
applied`; run 2 → `migrations: 0 applied (none), 1 already applied`.
- `npm run lint`, `npm run typecheck`, `npm run build`, `npm test` → all pass.

**Known limitations**

- No checksum of applied files: editing an already-applied migration is not detected. Rule:
  never edit an applied migration; add a new numbered file.
- In this local test the tables are owned by `postgres`; the non-superuser app role is
  created by the Docker init script in P7.

## P4 — HTTP + WebSocket sync server (2026-12-06)

**Dependencies** (verified with `npm view`, pinned exactly): `ws` 8.23.1 (spec: WebSocket
server; ESM wrapper exports `WebSocketServer`), `@types/ws` 8.18.2 (dev). Option names
checked in `@types/ws` (`noServer`, `maxPayload`, `handleUpgrade`) and `@types/pg`
(`statement_timeout`, `query_timeout`, `connectionTimeoutMillis`).

**What was built** (`apps/server/src`)

- `config.ts` — env validation, fails fast with `ConfigError` (`invalid configuration: …`).
  `ALLOWED_ORIGINS` entries must be exact origins.
- `protocol.ts` — strict parsing: exact keys, types, UUID clientId, `1 <= n <= MAX_N`,
  client id 1–64 chars, `ch` exactly one UTF-16 code unit, `id.n > parent.n`.
- `store.ts` — history pages (`seq > since ORDER BY seq LIMIT 2000`); append transaction per
  spec (row-locked `UPDATE … RETURNING last_seq`, `INSERT … ON CONFLICT DO NOTHING
RETURNING seq`, ROLLBACK on duplicate); dependency check against stored `op_key`s;
  document row created on the first accepted op; op cap via `op_count < MAX_OPS_PER_DOC`.
  All SQL parameterized.
- `server.ts` — `/health` (`SELECT 1` → 200/503), `/ws` upgrade with Origin check (403),
  per-IP and per-doc connection caps (429 before upgrade), non-UUID doc → error + 1008,
  hello within 5 s, clientId binding + forged-insert rejection, per-socket token bucket,
  new-documents-per-IP-per-hour window, `maxPayload` 16 KB, 30 s ping/pong heartbeat,
  per-document op queue (ops stored and broadcast in order), broadcast to every socket
  including the sender, and graceful `close()` (stop accepting, drain op queues, close
  sockets with 1001).
- `index.ts` — config, pool, migrations on startup, SIGTERM/SIGINT shutdown,
  `uncaughtException`/`unhandledRejection` handlers that log and exit.
- `limits.ts` — `TokenBucket`, `SlidingWindowCounter`, `ConnectionCounter`.

**Decisions**

- Broadcasts that arrive while a socket's history is still loading are queued and flushed
  after the last page (only `seq > last history seq`). The socket joins the room _before_
  the history query, so a client never sees seq N before an older op and can safely
  reconnect with `since = last seq received`.
- Connection-limit rejections are HTTP 429 before the upgrade (no socket is held). Protocol
  violations are `{type:"error"}` + close 1008. Server/DB failures close with 1011 so the
  client retries instead of giving up.
- Lone surrogates are accepted in `ch` (an emoji typed in a textarea becomes two inserts).
- `X-Forwarded-For` is read only when `TRUST_PROXY=true`, using the right-most entry (the one
  added by the trusted nginx).
- Logs never contain op characters, document text or document ids (the id is the share
  capability).
- Postgres `jsonb` reorders object keys, so history ops come back as
  `{"t","ch","id","parent"}`; clients match ops by `t` + id key, not by JSON text.
- Vitest resolves workspace sources via `ssr.resolve.conditions` (custom condition + Vite's
  default server conditions); dev uses `tsx --conditions=@syncpad/source`.

**Gate** (server started with `tsx` against Postgres 16.16, port 18080)

- Startup log: `migrations done … ["001_init.sql"]`, `listening … 18080`.
- `GET /health` → `200 {"status":"ok"}`.
- Manual ws script: `history {ops:[],done:true}`, then `op seq 1` echoed back identical to
  the sent op; a second client's history contained it.
- Bad Origin (`https://evil.example`) → `HTTP 403`.
- Bug found and fixed during the gate: with Postgres paused (`docker pause`), `/health` hung
  for 12 s (curl `000`) because `statement_timeout` is enforced by the paused server. Added
  pool `query_timeout` and `connectionTimeoutMillis`; re-test → `503 {"status":"unavailable"}`
  after 6.0 s, then `200` after unpause.
- `npm test` → crdt 38 passed, server 46 passed (config, protocol, limits);
  `npm run test:integration` → 5 passed; lint, typecheck, build → exit 0.

**Known limitations**

- Rate-limit and new-document counters are in memory (reset on restart, per process).
  Single server process only (no Redis, out of scope).
- Graceful shutdown on SIGTERM is not exercised on Windows (no POSIX signals); it is
  verified in Docker in P7.
- The adversarial behaviours are implemented here and get their real-Postgres tests in P5.

## P5 — Server integration tests (2026-12-06)

**What was built**: `apps/server/src/server.int.test.ts` (29 tests) and the helper
`test-server.ts` (real server on a random port, `ws` protocol client; excluded from the
build). One throwaway database per test file, a fresh random doc id per test, real
Postgres 16.16.

- Sync: two clients converge (and a replica rebuilt from Postgres history matches);
  broadcast to every client including the sender in seq order; paged history
  (page size 5 → pages `[5,false] [5,false] [2,true]`, and `since=9` → `10,11,12`);
  duplicate op stored and broadcast once (`op_count` 2); reconnect with the exact `since`
  under two concurrent writers (300 ops, the reader reconnects > 3 times, receives every
  seq 1..300 exactly once, strictly increasing per connection, matching the DB order);
  unknown doc → empty history and no row; anyone may delete; graceful shutdown → 1001.
- Every adversarial test in 4.5 plus hello-required/timeout, heartbeat termination
  (`autoPong: false` → 1006 while a healthy client stays open), per-doc and per-IP
  connection caps, `X-Forwarded-For` trust rules, and "a rejected socket never stores".
- SECURITY.md now has the threat model and a control → test table.

**Problem found**: the first run failed `two clients … converge` with `dlrowhello`; the
test typed every letter at index 0 (correct reversed output). Fixed the test to type
left to right; the replicas had converged either way.

**Gate**

- `npm run test:integration` three times in a row → `Tests 34 passed (34)` each time.
- Mutation checks: removing the forged-id check → `forged` test fails; removing the Origin
  check → `Origin` test fails. Both restored with `git checkout`.
- `npm run lint`, `npm run typecheck`, `npm run build` → exit 0; no test files in `dist`.

**Known limitations**

- Rate limiting is per process and in memory; the tests run one server per test.

## P6 — Web app and sync client (2026-12-06)

**Dependencies** (verified with `npm view`, pinned exactly; peers checked):
`react`/`react-dom` 19.3.1, `vite` 8.4.1 (same version Vitest already uses),
`@vitejs/plugin-react` 6.3.1 (peer `vite ^8`, other peers optional), `@types/react` 19.3.3,
`@types/react-dom` 19.3.0. Vite's proxy `ws` option and plugin-react's default export were
checked in their `.d.ts` files.

**What was built** (`apps/web`)

- `src/sync.ts` — `SyncClient` (no React): RGA replica, `lastSeq`, outbox; prefix/suffix
  diff → deletes then inserts; IME: input ignored while composing, remote ops held and
  applied after `compositionend`; outbox entries removed when the same op (`t` + key) comes
  back; hello with `since = lastSeq` then outbox resend; capped exponential backoff with
  jitter, reset after a complete history; 1008 → `error` status with the server's message,
  no reconnect; caret/selection restored with `visibleCountThrough`.
- `src/App.tsx` — textarea (text only ever set as `.value`), status, pending count, copy
  share link, `?doc` generated with `history.replaceState` when missing/invalid, fresh
  `crypto.randomUUID()` client id per load, same-origin `ws(s)://<host>/ws`.
- `vite.config.mjs` — `/ws` (WebSocket) and `/api` proxied to `SYNCPAD_SERVER` (default
  `http://localhost:8080`); source condition for workspace packages.
- Built `index.html` has no inline script or style (compatible with the P7 CSP).

**Problems found and fixed**

- `WebSocket` was not assignable to the hand-written `SocketLike` (handler parameter
  types). `SocketLike` now uses the DOM `Event`/`MessageEvent`/`CloseEvent` types and the
  fake socket dispatches real events (Node 26 provides these globals; checked).
- `import './styles.css'` needed `vite/client` types (`src/vite-env.d.ts`).
- One selection test failed (`'1245'` vs `'245'`) because the fake `getSelection` ignored
  the selection the client had just applied; a real textarea keeps it, so the fake now does.
- ESLint `no-useless-assignment` in a test; fixed the test.

**Gate**

- `npm test` → crdt 38, server 46, web 20 passed (diff cases, hello/since, deletes-then-
  inserts, outbox confirm, offline queue + ordered resend, backoff
  `[75,150,300,600,750,750]` and jitter bounds, backoff reset, 1008 handling, stop(),
  caret and selection restore, history pages, IME hold/apply).
- `npm run build` (crdt → server → web) → exit 0, `dist/assets/index-*.js 228.81 kB`;
  `npm run lint` and `npm run typecheck` → exit 0.
- Dev stack (`npm run dev -w @syncpad/server` on 8080 + `npm run dev -w @syncpad/web` on
  5173): `GET /` via Vite → 200; a script ran two real `SyncClient`s through the Vite `/ws`
  proxy: concurrent edits converged (`"dlrohello w"` on both), then A's socket was killed,
  A edited offline (`pending 1`, `offline`), B edited, A reconnected →
  `">dlrohello w!"` on both, `lastSeq 13/13`, pending buffers `0/0`.

**Known limitations**

- The prefix/suffix diff cannot tell which of two equal adjacent characters was typed, so
  the new character may be anchored to the other one; the text is identical locally and
  only the merge position relative to concurrent edits can differ.
- No browser (DOM) tests; the React layer is thin and the logic lives in `SyncClient`.
- Emoji are two UTF-16 code units; concurrent edits between the halves can garble them.

## P7 — Docker images and compose (2026-12-06)

**Images verified** (Docker Hub tag list, then `docker pull` and `docker run`):
`node:26.14-alpine` (`node -v` → `v26.14.0`, same as `.nvmrc`),
`nginxinc/nginx-unprivileged:1.30-alpine` (stable; `id` → `uid=101(nginx)`,
`nginx/1.30.6`, listens on 8080, pid and temp paths in `/tmp`), `postgres:16` (16.16).

**What was built**

- `apps/server/Dockerfile` — multi-stage, repo-root context; runtime stage runs
  `npm ci --omit=dev -w @syncpad/server`, copies only `dist/` + migrations, `USER node`,
  healthcheck via `fetch('/health')`.
- `apps/web/Dockerfile` — builds crdt + web, serves `dist` from nginx-unprivileged with
  `apps/web/nginx.conf` (static files, `/ws` with upgrade headers, `/api` and `/health`
  proxied, security headers, `limit_req`/`limit_conn`, `server_tokens off`,
  `client_max_body_size 16k`, `X-Forwarded-For` overwritten with `$remote_addr`).
- `docker/postgres/init/01-app-role.sh` — creates `syncpad_app` (no superuser/createdb/
  createrole) with its own `syncpad` schema and `search_path`; `CREATE` on `public` revoked.
- `docker-compose.yml` — postgres (healthcheck, named volume, not published, internal
  `backend` network), server (`TRUST_PROXY=true`, app-role URL only), web (host port
  8080); server and web are `read_only` with tmpfs `/tmp`, `cap_drop: [ALL]`,
  `no-new-privileges`.
- `scripts/smoke.mjs` (`npm run smoke`) — 19 checks through http://localhost:8080.

**Problem found and fixed**: the first smoke run failed
`Postgres port 5432 is not reachable from the host`. The listener was a native Windows
PostgreSQL service (pid 7972) unrelated to SyncPad; `docker ps` showed the compose Postgres
as `5432/tcp` with no host mapping. A host-port probe cannot tell whose Postgres answers, so
the check now reads the compose service's `Publishers` (`PublishedPort` must be 0) and fails
if Docker cannot be queried.

**Gate**

- `docker compose up --build -d` → postgres, server, web all `(healthy)`; server log
  `migrations done ["001_init.sql"]` (as `syncpad_app`).
- `npm run smoke` → 19/19 PASS, `SMOKE OK` (health, CSP ×5, nosniff, no-referrer,
  Permissions-Policy, no nginx version, headers on assets, bad/missing Origin → 403, two
  clients converge, late joiner matches history, `limit_req` 39/60 → 429, `limit_conn` 21st
  `/ws` → 429 from nginx, Postgres not published).
- Container checks: server uid 1000, web uid 101; `touch /probe` → `Read-only file system`,
  `/tmp` writable; `CapDrop [ALL]`, `no-new-privileges:true`; `syncpad_app` `rolsuper=f`,
  owns `syncpad.{schema_migrations,documents,operations}`,
  `has_schema_privilege(…'public','CREATE') = f`; `POSTGRES_PASSWORD` absent from the
  server env.
- `docker compose stop server` → log `shutting down {"reason":"SIGTERM"}`, exit code 0.
  After restarting server and Postgres, `syncpad.operations` still had 42 rows and the
  server logged `migrations done []`.
- `docker compose down -v` → volume `syncpad_pgdata` removed.

**Known limitations**

- Passwords in `.env` are inserted into `DATABASE_URL` as-is; use URL-safe characters (or
  percent-encode them).
- TLS is not terminated in this stack; production must sit behind an HTTPS proxy/load
  balancer (`wss://`).

## P8 — CI (2026-12-06)

**Actions verified** (GitHub API + each action's `action.yml` at the tag used):
`actions/checkout@v7` (latest v7.0.1; input `persist-credentials`), `actions/setup-node@v7`
(latest v7.2.0; inputs `node-version-file`, `cache`), `github/codeql-action/{init,analyze}@v4`
(major tags v1–v4 exist; inputs `languages`, `build-mode`, `queries`, `category`).
`docker compose up --wait --wait-timeout` checked with `docker compose up --help`.
Dependabot keys (`directories`, `groups.*.dependency-type`, `ignore`, `update-types`
values, the `docker-compose` ecosystem) checked against GitHub's options reference.

**What was built**

- `.github/workflows/ci.yml` — on push to `main` and pull requests; `cancel-in-progress`;
  workflow permissions `contents: read` (CodeQL job adds `security-events: write`,
  `actions: read`); `node-version-file: .nvmrc`, npm cache; checkout with
  `persist-credentials: false`. Jobs: quality (lint, typecheck, unit tests, build,
  `npm audit --omit=dev --audit-level=high`), integration (Postgres 16 service container),
  docker (`cp .env.example .env`, `compose up --build --wait`, smoke, logs on failure,
  `down -v` always), CodeQL (`javascript-typescript`, `security-extended`).
- `.github/dependabot.yml` — npm (dev deps grouped), Dockerfiles, compose, actions.

**Gate**

- First run on `88fe079` (run 47648017625): quality ✓ 29 s, integration ✓ 37 s, docker +
  smoke ✓ 1 m 9 s, **CodeQL ✗** — `Code scanning is not enabled for this repository`
  (private repo without GitHub Code Security). Not worked around in the workflow; the user
  chose to make the repository public. Before that, the whole git history was scanned for
  secret-like files and token/password patterns (none found).
- `gh repo edit --visibility public`, `gh run rerun --failed`, `gh run watch --exit-status`
  → exit 0; `gh run view` → `run: success`, all four jobs `success`; code scanning alerts: 0.
- Local `npm audit --omit=dev --audit-level=high` → `found 0 vulnerabilities`.

**Dependabot**: it immediately opened PRs for TypeScript 7.0.2, `postgres` 16 → 19 and
`nginx-unprivileged` 1.30 → 1.31 (mainline). All conflict with recorded decisions and their
CI runs failed as expected. Added `ignore` rules (TypeScript `>=6.1.0`, Postgres majors,
nginx minor/major) and closed the PRs with an explanation.

**Known limitations**

- Repository settings (private vulnerability reporting, branch protection) are not part of
  the code; vulnerability reporting was enabled via the API, branch protection is not set.

## P9 — CD and docs (2026-12-06)

**What was built**

- `.github/workflows/cd.yml` — `workflow_run` on CI `completed` for `main`; publishes only
  when `conclusion == 'success'` and the CI run came from a push. Permissions
  `contents: read`, `packages: write`. Builds both images with the plain `docker` CLI
  (no extra third-party actions), lowercases the owner for GHCR, tags `<full sha>` and
  `latest`, adds `org.opencontainers.image.source`/`revision` labels. A `deploy` job exists
  with `if: false` and a comment that hosting comes later.
- `README.md` — overview, CRDT explanation with the worked example (matches the
  `worked example` unit test: `ACB`), ASCII architecture, Docker in 3 commands, dev mode,
  tests, security model, CI/CD, known limitations, roadmap.

**Gate**

- Push `0b9c291` → CI `success`, then CD run 47650982393 `success`
  (`Publish images to GHCR` success, `Deploy (disabled)` skipped).
- `docker pull ghcr.io/yashasl/syncpad-{server,web}:0b9c2913…` and `:latest` → pulled
  anonymously; server image label `revision=0b9c2913…`, `User=node`.
- Fresh clone of `9f63d2a` into a temp dir → `cp .env.example .env` →
  `docker compose -p syncpad-fresh up --build -d --wait` → postgres/server/web healthy →
  `npm ci` → `npm run smoke` → 19/19 PASS, `SMOKE OK` → `down -v`, clone deleted.
- Tag `v0.1.0` pushed after CI was green on the release commit.

**Known limitations**: as listed in README.md. Hosting/deploy is intentionally disabled.

## P10 — Accounts and roles, v0.2 (2026-12-06)

**User decision**: sign-in is **Google OpenID Connect only** (no passwords); everything else in
P10 as specified. Automated tests use a fake OpenID provider; real Google sign-in is checked
manually by the user with their own client credentials (kept only in their local `.env`).

**Dependencies** (verified with `npm view`, API checked in the installed `.d.ts` files)

- `openid-client` 6.9.1 (server): OIDC discovery, PKCE, state, nonce, code grant, ID token
  validation. Deps `jose ^6.2.18`, `oauth4webapi ^3.8.9`. `npm audit --omit=dev` → 0.
- `jose` 6.3.0 (root dev): signs RS256 tokens in the fake provider `scripts/fake-oidc.mjs`.
- Not added: argon2 (no passwords).

**What was built**

- `migrations/002_accounts.sql` — `users` (issuer + subject unique, case-insensitive unique
  email), `sessions` (SHA-256 `token_hash`, `expires_at`), `document_members`
  (owner/editor/viewer), `documents.link_access` (none/view/edit, default `edit` so v0.1
  documents keep working).
- `auth.ts` — authorization code flow with PKCE S256, `state`, `nonce`, `prompt=select_account`,
  lazy discovery, pending logins in memory (10 min, max 10 000), verified email required,
  `enableNonRepudiationChecks` (ID token signature checked against the provider's JWKS).
- `api.ts` — `GET /api/me`, `GET /api/auth/google/start`, `GET /api/auth/google/callback`,
  `POST /api/logout`, `POST /api/docs`, `GET/PUT /api/docs/:id/members`,
  `PUT /api/docs/:id/link-access`; CSRF (allowed Origin + JSON) on every state-changing
  request; owner-only sharing endpoints answer 404 to others (IDOR); exact-key bodies.
- `server.ts` — session cookie read on the WebSocket upgrade; `{type:"access", role}` sent after
  hello; role re-checked on every op; permission changes pushed to open sockets (new role, or
  FORBIDDEN + 1008 when access is gone); logout closes that session's sockets; a signed-in user
  who creates a document by typing becomes its owner and it starts private.
- Session cookie: 32 random bytes, `HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`, `Secure`
  when `PUBLIC_URL` is https. Sign-in starts rate-limited per IP.
- Web: Sign in with Google, New private doc, Share dialog (invite by email with role, change or
  remove members, link access), read-only textarea for viewers, sign-in error notice.
- Docker/CI: compose passes `PUBLIC_URL`/`GOOGLE_CLIENT_*` (empty = link-only mode);
  `docker-compose.auth-test.yml` points the server at the fake provider; CI runs `smoke` and
  `smoke:auth`.

**Spec deviations (recorded)**

- Email uniqueness uses a unique index on `lower(email)` instead of `citext`: `CREATE
EXTENSION citext` needs CREATE on the database, which the least-privilege app role lacks.
- "Login rate limit per email" does not apply (no passwords); sign-in is limited per IP.
- Invitees must have signed in once (no pending-invites table).

**Problems found and fixed**

- First auth run: 61/63. "Missing nonce" passed because the fake provider used `??`, which
  treats `null` as unset (test bug, fixed with `'nonce' in o`). "Token signed by another key"
  was **accepted**: openid-client, per OIDC Core 3.1.3.7, skips signature checks for ID tokens
  received directly from a TLS token endpoint unless `enableNonRepudiationChecks` is used
  (confirmed in its `.d.ts`). Enabled it as defense in depth; the test now passes.
- Two existing tests had to change because P10 intentionally changes behaviour:
  `documents` has a new column, and `hello` is now answered with an `access` frame before history.
  Both assertions were updated to the new exact values, not loosened.
- The base smoke `limit_conn` check failed with "held 19": an existing browser tab (the stack
  was already running) held one `/ws` connection (`/proc/net/tcp` in nginx showed 1
  established connection at rest). The check now opens sockets until refused and requires an
  nginx 429 after at most 20.
- ESLint: a redundant `as LinkAccess` cast, a `.d.mts` outside any project (added to
  `allowDefaultProject`), and two issues in a new test; all fixed at the source.

**Gate**

- `npm test` → crdt 38, server 67, web 28 passed; `npm run lint`, `typecheck`, `build` → 0;
  `npm audit --omit=dev --audit-level=high` → 0 vulnerabilities.
- `npm run test:integration` three times → `Tests 63 passed (63)` each (29 new auth tests).
- Mutation checks: disabling the per-op role check → the viewer test fails; disabling the
  `email_verified` check → the unverified-email test fails. Both restored.
- Docker (`-f docker-compose.yml -f docker-compose.auth-test.yml up --build`): server log
  `migrations done ["002_accounts.sql"]` on the existing volume (upgrade path), all services
  healthy; `npm run smoke` → `SMOKE OK`; `npm run smoke:auth` → 13/13 `AUTH SMOKE OK`.
- CI and tag: see the commit after this entry.

**Known limitations**

- Real Google sign-in cannot run in CI; it must be checked by hand with real credentials.
- Pending sign-ins are in memory (single process; lost on restart).
- No ownership transfer; owners cannot be removed through the API.

## v0.3 — Sign in with Google through Firebase Authentication (2026-12-06)

**User decision**: replace the direct Google OAuth client with Firebase Authentication
(user: "i will go with firebase npm install firebase"). The trade-offs (CSP widening, new
browser dependency) were explained first; recorded as a deviation from section 4.5
`connect-src 'self'` and section 7 "OAuth/SSO".

**Verification before use**

- `firebase` 13.4.0 exists, but `npm audit` after installing it reported **4 high**
  (`@grpc/grpc-js` via `@firebase/firestore`); npm's "fix" was a downgrade to firebase 9.14.
  Instead SyncPad depends only on `@firebase/app` 0.16.7 and `@firebase/auth` 1.13.11 — the
  exact versions firebase 13.4.0 uses — whose deps contain no Firestore/gRPC → audit 0.
  `@react-native-async-storage/async-storage` peer is marked optional.
- Firebase's "Verify ID tokens using a third-party JWT library" (read via the docs page):
  RS256, kid from the X.509 endpoint, exp future, iat and auth_time past, aud = project id,
  iss = `https://securetoken.google.com/<projectId>`, non-empty sub, cache keys per max-age.
  "manage-cookies" recommends checking `auth_time` (5-minute sample) before issuing sessions.
- CSP needs found in the installed `@firebase/auth` code: it injects
  `https://apis.google.com/js/api.js`, calls `identitytoolkit.googleapis.com` and
  `securetoken.googleapis.com`, and uses the authDomain `__/auth/iframe`.
- `jose` 6.3.0 (now a server dependency): `importX509`, `jwtVerify`, `decodeProtectedHeader`;
  `jwtVerify` checks iat only with `maxTokenAge`, so iat/auth_time are checked explicitly.
- Dev only: `@peculiar/x509` 3.1.0 + `reflect-metadata` 0.2.2 (required by it, per its README
  and confirmed by the runtime error without it) to create self-signed X.509 certificates for
  the fake Firebase endpoint. Removed: `openid-client`.

**What changed**

- Server: `firebase.ts` (`FirebaseTokenVerifier`), `POST /api/auth/firebase` (CSRF, exact-key
  body, per-IP rate limit, 401 on any token problem, 409 if the email belongs to another
  account), `/api/me` returns the public Firebase web config; the OIDC module and
  `/api/auth/google/*` were removed. Config: `FIREBASE_PROJECT_ID/API_KEY/AUTH_DOMAIN`
  (all or none), `FIREBASE_CERTS_URL` (test override only). Sessions, roles and sharing are
  unchanged; no migration needed (users are keyed by issuer + subject).
- Web: `firebase.ts` lazy-loads the SDK on click, `initializeAuth` with `inMemoryPersistence`,
  `signInWithPopup(GoogleAuthProvider)`, `getIdToken`, then `signOut`; the token is exchanged
  once. Firebase is in separate lazy chunks (main bundle 228.8 → 236.8 kB).
- nginx: CSP adds only the Firebase hosts above; COOP → `same-origin-allow-popups`.
- Tests/CI: `scripts/fake-firebase.mjs` (self-signed X.509 certs in Google's JSON format,
  Firebase-shaped tokens); `auth.int.test.ts` rewritten; `smoke-auth.mjs` rewritten;
  `docker-compose.auth-test.yml` points `FIREBASE_CERTS_URL` at the host.

**Problems found and fixed**

- Unit test caught a real bug: when the certificate endpoint failed or returned no keys, the
  cache never got an expiry, so every sign-in would refetch. Now all refreshes are limited to
  once a minute and old keys are kept on failure.
- `App.tsx` fallback for `/api/me` lacked the new `firebase` field (typecheck).
- Stale `apps/server/dist/auth.*` from the previous build (git-ignored; `tsc` does not delete
  old outputs) — removed and rebuilt.

**Gate**

- `npm test` → crdt 38, server 62, web 28; lint, typecheck, build → 0;
  `npm audit` and `npm audit --omit=dev --audit-level=high` → 0 vulnerabilities.
- `npm run test:integration` three times → `Tests 68 passed (68)` each (34 auth tests:
  12 rejected-token cases + `alg: none`, body validation, login CSRF, cert caching, rate
  limit, sessions, roles, IDOR, logging).
- Mutation checks: allowing any provider → `non-Google provider` test fails; dropping the
  5-minute check → `sign-in older than 5 minutes` fails. Both restored.
- Real Google endpoint: 2 certificates, `max-age=18078`; a token with a real kid and a bogus
  signature fails at `JWSSignatureVerificationFailed` (import works), unknown kid rejected.
- Docker with the auth-test override: all healthy, `npm run smoke` → `SMOKE OK` (incl. exact
  CSP/COOP checks), `npm run smoke:auth` → 13/13 `AUTH SMOKE OK`.

**Known limitations**

- The real Google popup can only be tested by hand in a browser with the user's Firebase
  project (Google provider enabled, `localhost` in Authorized domains).
- `frame-src https://*.firebaseapp.com` allows any Firebase auth domain to be framed by our
  page (the page itself only frames the configured one); a custom auth domain needs a CSP edit.

## v0.4 (1/4) — Faster large documents (2026-12-07)

**Problem**: every keystroke walked the whole CRDT tree several times (`text()`,
`visibleIds()` inside `localInsert/Delete`, caret anchors, `visibleCountThrough`).

**Change**: `packages/crdt/src/rga.ts` now stores the document order as a list of blocks
(target 256 nodes, split at 512) with a cached visible count and text per block, plus
`visibleIdAt(i)` and `visibleLength`. New nodes use the classic linear RGA rule (right after
the parent, then past every following node with a higher id), which equals the tree's
pre-order because `id.n > parent.n` is enforced. The public API and validation are unchanged;
the web client uses `visibleIdAt` instead of building `visibleIds()` for caret anchors.
`text()` joins block strings with `Array.join` (a `+=` rope was 2.5 ms vs 0.06 ms to flatten
at 100k characters). This deviates from the spec's wording ("children sorted by id
descending, pre-order walk") in representation only; the produced order is identical.

**Proof**

- The original tree implementation is kept verbatim as a test oracle
  (`reference-rga.test-oracle.ts`, excluded from the build). `equivalence.test.ts` applies
  shuffled concurrent op streams (4 writers, 1 500+ ops, 5 seeds) to both and requires equal
  `apply` results, text, visible ids, `visibleIdAt` and `visibleCountThrough` for every id.
- Mutation check: removing the skip rule → 15 of 17 equivalence/convergence tests fail.
- `npm test` → crdt 44 (38 existing + 6 new), server 62, web 31; lint, typecheck, build → 0.

**Benchmark** (`npm run bench`, 100 000-character document, same machine)

| Per operation                                | Before  | After   |
| -------------------------------------------- | ------- | ------- |
| local keystroke (insert + text twice)        | 22.4 ms | 0.13 ms |
| remote op (anchors + apply + restore + text) | 13.7 ms | 0.09 ms |

## v0.4 (2/4) — Correct emoji and a caret-aware diff (2026-12-07)

**User decision**: fix the documented emoji limitation (changes the fixed decision "characters
are single UTF-16 code units").

**Change**

- CRDT: a character is one code point (`isCharacter`: one code unit, or a high+low surrogate
  pair). Block counts, `visibleLength`, `visibleIdAt`, `visibleCountThrough`,
  `localInsert/Delete` use UTF-16 offsets (textarea indexes); edits inside a pair throw
  `RangeError`. New `visibleCharAt(i)`. Lone surrogates are still accepted by the CRDT so
  documents written before v0.4 (emoji as two single-unit ops) keep loading.
- Server: `protocol.ts` accepts exactly one code point and rejects lone surrogates (the spec's
  default, previously relaxed). The old test "accepts a lone surrogate" was replaced by tests
  for this new, intended behaviour.
- Web: `diffText(before, after, caret)` limits the unchanged suffix to the text after the
  caret, so typing a repeated letter anchors where the user typed; boundaries never split a
  surrogate pair. The sync client deletes and inserts whole characters.

**Gate**

- crdt 50 (6 new: classification, UTF-16 indexing, no mid-pair edits, concurrent insert next
  to an emoji, legacy two-op emoji, 3-replica convergence on mixed text with no lone
  surrogates), server 67 (6 new protocol cases), web 34 (3 new); integration 69/69 including
  "stores an emoji as one character and rejects a lone surrogate" through the real server.
- Mutation checks: dropping the surrogate-boundary fix → 2 emoji diff tests fail; ignoring
  the caret → the repeated-letter anchoring test fails. Both restored.
- Docker Desktop had stopped (first integration run could not connect); restarted, then 69/69.

**Known limitation**: emoji made of several code points (ZWJ families, flags, skin tones) are
several characters; concurrent edits can separate them, but the text stays valid Unicode.

## v0.4 (3/4) — My documents and titles (2026-12-07)

**Change**

- `migrations/003_titles.sql`: `documents.title` (text, `char_length <= 200`, default `''`)
  and `documents.updated_at` (backfilled from the newest operation); `Store.append` bumps
  `updated_at` on every stored op.
- API: `GET /api/docs` (signed-in; the user's documents with role, newest edit first, max 200)
  and `PUT /api/docs/:id/title` (CSRF-checked, exact keys; owners and editors who are members
  only, everyone else gets 404; trimmed, max 200 code points, no control characters — checked
  without a regex so no lint rule had to be disabled).
- WebSocket: the `access` frame now also carries `title` and `canRename`; a rename is pushed to
  every open socket as `{type:"title", title}`. Link-only editors can type but not rename.
- Web: `/` shows "My documents" for signed-in users (others still get a new link document),
  an editable title in the editor header, "My documents" link, `document.title` follows the
  document title. All values are rendered as text.

**Gate**

- Integration 73/73 (4 new: list contents/order/roles and 401; rename by owner and editor with
  live push and late-joiner title; rename refused for viewer, stranger (IDOR), anonymous, and
  link editor told `canRename:false`; validation and CSRF). Two exact assertions were updated
  for the intended schema/frame changes (new columns; richer access frame).
- Web 38 (4 new: title state, list/rename API calls, relative time); lint, typecheck → 0.

## v0.4 (4/4) — Live cursors and presence (2026-12-07)

**User decision**: add presence/cursors (listed as out of scope in the original prompt).

**Change**

- Protocol: client → `{type:"cursor", start, end}` (anchor ids: the characters before the
  caret/selection ends, or ROOT, so cursors follow the text). Server → `{type:"peers"}`
  snapshot when a socket is ready, `{type:"peer"}` on join/cursor move, `{type:"leave"}` on
  close (not while a reconnected copy with the same client id is still present). Names:
  account name, email local part, or "Anonymous". Ephemeral, never stored; own cursor never
  echoed; per-socket cursor bucket (20/s, burst 40) drops excess updates.
- Web: `SyncClient.cursorMoved()` (throttled to 100 ms, deduplicated, only after hello,
  re-sent after every (re)connect); peers resolved to offsets with `visibleCountThrough`
  (unknown anchors hidden until their ops arrive). `CursorOverlay` mirrors the textarea's
  font, padding, wrapping, size, scrollbar width and scroll; `PresenceList` shows who is here.
  Pure layout logic in `presence.ts` (`overlayParts`, `colorFor`).
- Smoke test: the client now ignores non-op frames and checks that a cursor is relayed
  between two clients through nginx.

**Problems found and fixed**

- A cursor set while disconnected was never sent after (re)connecting (found by a unit test);
  the client now flushes its cursor right after `hello`.
- My first reconnect test passed vacuously (it fired the throttle timer, not the reconnect
  timer, and inspected the old socket); fixed to select the reconnect timer and assert a second
  socket opened. Mutation check: removing the flush makes it fail.
- The smoke client treated every non-history frame as an op and would have crashed on the new
  `peers`/`peer`/`title` frames; fixed before running it.
- One exact-frame integration assertion updated for the intended new `peers` frame.

**Gate (v0.4 as a whole)**

- `npm test` → crdt 50, server 67, web 49; integration 78/78 three runs in a row; lint,
  typecheck, build → 0; `npm audit --omit=dev --audit-level=high` → 0.
- `npm run bench` (100k chars): local keystroke 0.213 ms, remote op 0.146 ms
  (v0.3: 22.4 ms and 13.7 ms).
- Docker with the auth-test override: migration `003_titles.sql` applied to the existing
  volume; `npm run smoke` → `SMOKE OK` (incl. presence relay); `npm run smoke:auth` →
  `AUTH SMOKE OK`. Stack restored to normal mode afterwards.

**Known limitations**

- The cursor overlay's pixel alignment was not checked in a browser in this session (no
  browser automation available); unusual fonts or zoom levels may offset carets slightly.
- Presence is per server process (single instance assumed, like rate limits).

## After v0.4.0 — features 8a and 5 (2026-12-09; no version tag, per user)

**8a. Stats and title filter**: editor footer shows word and character counts (code points,
so an emoji is one character); "My documents" has a title filter. `stats.test.ts` (8 tests).
Process error: commit `1a31582` was made with an ESLint error because lint ran as
`npm run lint | tail -1`, which reports `tail`'s exit code; fixed in the next commit, and lint
is now checked by its own exit code.

**5. Export and import**

- Export (browser only): "Download… as .txt / .md", file name from the title with unsafe
  characters removed (`files.ts`, tested).
- Import: `POST /api/import {title, text}` creates a private, owned document and stores the
  text as a chain of normal insert ops from a fresh client id in one transaction
  (`unnest` bulk insert). Through the WebSocket a large file would hit the 50 ops/s socket
  limit. Validation: CSRF, signed-in, exact keys, title rules shared with rename
  (`parseTitle`), no lone surrogates, CRLF/CR → LF, at most 50 000 characters, new-document
  quota per IP. Only this route has a larger body limit (256 KB, nginx `location =
/api/import` and server); other routes keep 16 KB (tested).
- Bug found by the tests: the first version returned 500 — reproduced directly against
  Postgres as `inconsistent types deduced for parameter $3` (one parameter used for a bigint
  and an int column); fixed with separate parameters.
- Gate: integration 82/82 (4 new: exact round-trip incl. emoji and CRLF, empty file,
  validation incl. 50 000-emoji file accepted and 50 001 rejected, small limit elsewhere);
  web 72; lint exit 0; typecheck 0.

## After v0.4.0 — feature 6: document management (2026-12-09)

- `migrations/004_invites.sql`: `document_invites(doc_id, email lower-case, role, created_at)`.
- API: `DELETE /api/docs/:id` (owner; closes sockets with `DOC_DELETED` first, then deletes —
  FK cascades remove ops, members, invites); `PUT /api/docs/:id/owner {email}` (owner; target
  must already be a member; old owner becomes editor; open sockets get their new role);
  `PUT /api/docs/:id/members` with an unknown email now stores an invitation (was 404), which
  becomes a membership when that verified email first signs in (`claimInvites`); members
  responses include `invites`. Cap: 100 pending invitations per document (409).
- Web: Share dialog lists pending invitations (cancel), "Make owner", "Delete document"
  (both confirmed); placeholder no longer says the person must have signed in.
- Changed test (intended): "validates member updates" expected 404 for an unknown email;
  unknown emails now become invitations, so that line checks an invalid address (400) and the
  invitation flow has its own tests.
- Gate: integration 86/86 (4 new: delete incl. CSRF/non-owner/data removal/socket close;
  transfer incl. non-member/self/non-owner; invite → sign-in → access with case-insensitive
  email; cancel + cap); web 73; lint exit 0; typecheck 0.

## After v0.4.0 — features 7 (snapshots) and 8b (content search) (2026-12-09)

**Change**

- CRDT: `toSnapshot()` / `Rga.fromSnapshot()` — every character incl. tombstones in document
  order as `[client index, counter, char, deleted]` with a client-id table; no parent pointers
  are needed because the linear insertion rule only compares ids along the order. Loading
  validates version, shape, ids, counters, characters, flags and duplicates.
- Server: `migrations/005_snapshots.sql` (one row per document: seq, state, text);
  `snapshots.ts` refreshes a document's snapshot every 1 000 ops and when its last socket
  leaves (single-flight per document; never overwrites a newer snapshot; runs on shutdown
  before the pool closes). A client with `since = 0` receives `{type:"snapshot", seq, state}`
  then only ops after `seq`; reconnects with `since > 0` still get exact ops. Imports are
  snapshotted immediately. **Operations are never deleted** — version history needs them —
  so this is a load-time optimization, not storage compaction.
- Search: `GET /api/search?q=` (signed-in; 1–100 characters) over the caller's documents'
  titles and snapshot text, case-insensitive, with a ~120-character snippet. Uses `strpos`,
  not `LIKE`, so `%` and `_` are literal. Text is as of the latest snapshot (a document being
  edited can lag by up to 1 000 ops until someone leaves it).
- Web: the sync client loads snapshots and re-applies edits typed before the first sync;
  "My documents" searches text and titles from 2 characters (debounced), otherwise filters
  titles instantly. Smoke scripts understand snapshot frames.

**Problems found and fixed**

- My first search test asserted that `e_o` finds nothing, but the text really contains
  `done_ok`; replaced with `B_dget` (only a wildcard `_` would match "Budget").
- The import test now expects the immediate snapshot (intended change).
- A test variable named `state` shadowed the test helper `state()` (typecheck caught it).

**Gate**

- crdt 63 (13 new: loaded replica keeps converging with the original and the tree oracle
  under 800 further shuffled concurrent ops ×3 seeds, JSON round trip, tombstones/emoji,
  empty, 8 malformed snapshots); web 76; integration 90/90 three times (snapshot every N with
  fresh vs reconnecting clients, refresh on leave, search incl. literal `%`/`_`, no access
  to other users' documents, validation, snapshot removed with a deleted document).
- Mutation checks: dropping tombstones when loading → 3 snapshot tests fail; naive `ILIKE`
  search → the wildcard test fails. Both restored.
- `npm run bench` (100k characters): load by replaying ops 424 ms vs from snapshot incl.
  `JSON.parse` 152 ms (2.8×; snapshot JSON 1.5 MB instead of 100 000 op messages).
- Docker: migrations 004 and 005 applied to the existing volume; `SMOKE OK`, `AUTH SMOKE OK`.

## After v0.4.0 — feature 1: version history (2026-12-09)

- Refactor: `diffText` and a new `applyTextChange(rga, change)` moved to `@syncpad/crdt`
  (`diff.ts`) so the browser and the server restore use the same tested code; the web module
  re-exports `diffText`, and its existing tests still cover it.
- Server `history.ts`: timeline via SQL window functions (a pause > 120 s starts a new
  version; newest first, max 200); `replicaAt(seq)` rebuilds the exact state from the latest
  snapshot when it is not newer than `seq`, otherwise from the beginning.
- API: `GET /api/docs/:id/history`, `GET /api/docs/:id/history/:seq`,
  `POST /api/docs/:id/restore {seq}`. Restore runs in the document's op queue: it computes
  the diff from the current text to the target and stores/broadcasts it as ordinary ops from
  a fresh client id (through the WebSocket it would hit the 50 ops/s socket limit).
- Web: "History" button → timeline, read-only preview, "Restore this version" for editors.
- Gate: integration 94/94 (4 new: grouping and exact texts incl. emoji; restore converges
  for another member and keeps the old versions; permissions/CSRF/validation; history and
  restore with a newer snapshot). Mutation: using the snapshot even when newer than the
  requested version → the snapshot-history test fails (restored). Web 77; lint exit 0.

## After v0.4.0 — feature 2: collaborative undo / redo (2026-12-09)

- CRDT: `insertAfter(id, ch)` (insert right after a character even if it is deleted),
  `deleteById(id)` and `charOf(id)`. No protocol or op-format change: undo produces ordinary
  ins/del ops.
- `SyncClient.undo()/redo()`: each local edit is recorded with the characters it touched;
  edits of the same kind within 500 ms form one step (clock injectable for tests); a new edit
  clears redo; max 200 steps. Undoing an insert deletes those characters if still visible;
  undoing a delete re-inserts each character right after its own tombstone, so it returns to
  its original place even after concurrent edits. Only the user's own edits are undone.
  Viewers and IME composition are ignored.
- Web: Ctrl/Cmd+Z, Ctrl+Shift+Z / Ctrl+Y, the browser's `historyUndo`/`historyRedo`
  (Edit/context menu) and Undo/Redo buttons all go to the collaborative undo (the native
  textarea undo would replay stale text over collaborators' edits).
- Bugs found by the tests: the caret after an undo was measured while characters were still
  being re-inserted (ended at 3 instead of 5); now measured after the whole step. Also fixed a
  `beforeinput` effect that had inherited a `[title]` dependency list.
- Gate: crdt 66 (3 new), web 83 (6 new: typing as one step, steps after a pause, others'
  edits untouched, deleted text restored in place after concurrent edits incl. redo/undo
  again, text already deleted by someone else skipped, ops sent + viewer no-op). Mutation:
  re-inserting at the document start instead of after the tombstone → that test fails.

## After v0.4.0 — feature 3: comments on text (2026-12-09)

- `migrations/006_comments.sql`: threads (root rows with `anchor_start`/`anchor_end` CRDT ids
  and a quote) and replies (`parent_id`), cascade-deleted with the document; a CHECK makes
  anchors required exactly for thread roots.
- `comments.ts` + API `GET/POST /api/docs/:id/comments`, `POST …/comments/:cid/replies`,
  `PUT …/comments/:cid {resolved}`, `DELETE …/comments/:cid`; permissions and limits in
  SECURITY.md. Anchors are parsed with the protocol's strict `anchorId` (now exported) and
  must exist as inserted characters. Changes push `{type:"comments-changed"}` to open
  sockets; clients refetch. `displayNameOf` moved to `accounts.ts` (shared by presence and
  comments); `/api/me` now also returns the user's id (for showing Delete on own comments).
- Web: `SyncClient.anchorsFor(selection)` / `rangeOf(start, end)` / `commentsVersion`;
  `CommentsPanel` (comment on selection, replies, resolve/reopen, delete, show resolved);
  each thread shows the current text at its anchors and clicking selects it in the editor.
- Gate: integration 98/98 three times (4 new: lifecycle + live push + anchors surviving an
  insert before them; permission matrix; validation + CSRF; thread cap + cascade). Mutation:
  letting anyone delete → the permission test fails. Web 87 (4 new); lint exit 0; Docker:
  migration 006 applied to the existing volume, `SMOKE OK`, `AUTH SMOKE OK`.
- Not verified in a browser in this session (no browser automation): the panel layout and
  the selection-reveal behaviour; logic is unit-tested.

## After v0.4.0 — summary (no version tag, per user)

Features 8 (stats, filter, search), 5 (export/import), 6 (delete, transfer, invites),
7 (snapshots), 1 (version history), 2 (collaborative undo/redo) and 3 (comments) are
committed and pushed to `main`; the version stays v0.4.0 as requested. Totals: crdt 66,
server 67, web 87 unit tests; integration 98; migrations 001–006.

## After v0.4.0 — pull-request workflow and small changes (2026-12-09 to 2026-12-13)

Changes now go through a branch and a pull request (CI must be green before a squash merge)
instead of direct pushes to `main`. Still no version tag; the version stays v0.4.0.

- #5 (fixes #4): "My documents" no longer shows an empty list under "No documents match" or
  "Nothing found". Tested `filterByTitle` helper in `stats.ts`.
- #6: `CONTRIBUTING.md`, issue templates (bug, feature, security contact link) and a PR
  template.
- #7: owners can delete a document from the "My documents" list and from search results
  (before, only from the Share dialog). Uses the existing owner-only `DELETE /api/docs/:id`;
  tested `withoutDoc` helper; a mutation check confirmed the test fails if it stops removing
  the document. Not yet clicked through in a browser (real Google sign-in needs the Firebase
  console setup).
- #8: README fixes (restored the localhost link, updated notes about invitations and
  snapshots, linked CONTRIBUTING.md).
- #9: `@firebase/app` 0.16.8 and `@firebase/auth` 1.13.12 (patch releases, verified with
  `npm view`). `@firebase/util` 1.15.4 still has an unapproved postinstall script, as 1.15.3
  did; build and tests pass without it.

Totals: crdt 66, server 67, web 90 unit tests; integration 98; migrations 001–006. CI green
on every PR.

## After v0.4.0 — nginx: HTTPS mode and more rate limits (2026-12-13)

**What was built**

- `apps/web/nginx/` replaces `apps/web/nginx.conf`: `common.conf` (zones, upstream),
  `site.conf` (headers, routing, limits; shared), `default.conf` (HTTP on 8080, unchanged
  behaviour) and `tls.conf` (HTTPS mode).
- HTTPS mode, `docker-compose.tls.yml`: mounts `tls.conf` and `docker/nginx/certs/`, publishes
  `HTTP_PORT` (80)→8080 (301 to https, except `/healthz`) and `HTTPS_PORT` (443)→8443 (TLS 1.2/1.3, Mozilla intermediate
  ciphers, HTTP/2, no session tickets, HSTS 1 year for non-localhost hosts). The server gets
  `PUBLIC_URL`/`ALLOWED_ORIGINS` = `https://localhost` by default (Secure cookies).
- `npm run cert:dev` (`scripts/dev-cert.mjs`, uses the existing dev dependency
  `@peculiar/x509`): throwaway ECDSA P-256 CA plus a `localhost`/127.0.0.1/::1 leaf. The CA
  key is never written. `docker/nginx/certs/` is in `.gitignore` and `.dockerignore`.
- New nginx limits: `POST /api/auth/firebase` 6/min burst 10; new `/ws` handshakes 5/s
  burst 50 (next to the existing `limit_conn` 20).
- CI's Docker job now also runs smoke:tls, smoke and smoke:auth in HTTPS mode, on ports
  8081/8443 (the first CI run failed: port 443 is already in use on GitHub's runners). The
  redirect's port comes from `https-port.conf.template`, rendered by the nginx image's own
  envsubst step into the `/tmp` tmpfs (compose `configs: content` is refused for read-only
  containers). Verified locally on 8081/8443 and on 80/443.

**Gate**

- `docker compose exec web nginx -t` → syntax ok (both modes).
- HTTP mode: `npm run smoke` → SMOKE OK, `npm run smoke:auth` → AUTH SMOKE OK (new checks:
  /ws handshake flood → 429 after 38 attempts; sign-in burst 13/20 → 429; cookie not Secure).
- HTTPS mode: `npm run smoke:tls` → TLS SMOKE OK (12 checks); smoke and smoke:auth with
  `SMOKE_BASE=https://localhost` → OK (cookie Secure).
- Mutation checks: allowing TLS 1.0/1.1 in `tls.conf` → `TLS 1.0 and 1.1 are refused` FAILS
  (negotiated TLSv1.1); removing the two new `limit_req` lines → both new checks FAIL
  (no 429 in 150 handshakes, 0/20 sign-ins limited). Files restored, checks pass again.
- Found while testing: my first Secure-cookie regex had lost its backslash (`/;s*Secure/`) and
  passed in HTTP mode by accident; fixed to `/;\s*Secure(;|$)/` and rerun in both modes.

**Known limitations**

- The local certificate is not trusted by browsers until `ca.pem` is imported.
- HTTPS mode uses host ports 80 and 443 unless `HTTP_PORT`/`HTTPS_PORT` are set.

## After v0.4.0 — fix: an op could reach a joining client twice (2026-12-13)

Found by CI on the Dependabot PR (#17): `a reconnect with the exact since misses nothing under
concurrent writers` failed once with `expected 2 to be greater than 2`, a repeated seq on one
socket. Cause: an op is committed in `store.append` before its broadcast runs. A client
joining in that gap gets the op in its history and is marked ready, then the broadcast sends
it again. The text was never wrong (the CRDT ignores duplicates), but the protocol promises
increasing seqs per socket. Fix: each connection keeps `sentSeq` (highest seq sent) and
`broadcast` skips ops at or below it.

Gate: new integration test `an op committed while a client loads history is sent to it
exactly once` pauses `append()` after COMMIT with a test-only Store subclass (new
`makeStore` option in `startTestServer`). It failed before the fix (`[2, 2]`) and passes
after. Integration 99/99 on three runs; lint, typecheck, unit 66/67/90, build pass.

## After v0.4.0 — dependency updates from Dependabot #11–#15 (2026-12-13)

Applied together on current `main`, pinned exactly (Dependabot had written `^` ranges for
`ws` and `vite` into the lockfile): `ws` 8.23.2, `jose` 6.3.1, `vite` 8.4.2,
`eslint-config-prettier` 10.2.0, `typescript-eslint` 8.75.0 (peer `typescript <6.1.0`, so
6.0.3 stays), and `node:26.15-alpine` in both Dockerfiles (verified with
`docker manifest inspect`). Gate: lint, typecheck, unit 66/67/90, build, `npm audit` 0,
integration 98/98, smoke + smoke:auth in HTTP and HTTPS mode, smoke:tls; server runs
v26.15.0.

## After v0.4.0 — docs: Linux (Fedora) setup (2026-12-15, branch `linux`)

The project moved from a Windows machine to Fedora 45. No code or config change was needed;
README gained a "Linux setup (Fedora)" section. Checked on this machine: Fedora's
`nodejs26` (26.12.1) with `nodejs26-bin`/`nodejs26-npm-bin` providing `node`/`npm`;
`docker-ce` 29.10.2 with `docker.socket` enabled (socket activation); SELinux enforcing but
Docker not applying SELinux labels.

Gate on Fedora 45 (Node 26.12.1, npm 11.20.0), all green with no changes: `npm ci` (0
vulnerabilities), lint, typecheck, unit 66/67/90, build, `npm audit --omit=dev` 0,
integration 99/99 against `postgres:16`, `docker compose up --build --wait` (all three
healthy) and `npm run smoke` (SMOKE OK). Graceful shutdown now checked natively too: a
server started with tsx logged `shutting down` (reason SIGTERM) and exited on SIGTERM.
npm 11 warns that the install scripts of `esbuild` and `@firebase/util` are not covered by
`allowScripts` and skips them; esbuild still works through its platform package, and the
build and tests pass.
