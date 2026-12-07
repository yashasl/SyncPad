# CLAUDE.md — SyncPad working rules

These rules are copied from the project's master prompt (sections 1, 3, 4 and 4.5) and bind every
session. Progress, decisions and known limitations are recorded in PROGRESS.md.

Local notes:

- Repo layout: `packages/crdt`, `apps/server`, `apps/web` (npm workspaces). Remote:
  https://github.com/yashasl/SyncPad.git, branch `main`.
- Workspace packages expose TypeScript sources through the custom export condition
  `@syncpad/source` (used by typecheck, Vitest, tsx and Vite). Production builds resolve the
  compiled `dist/` output instead, so `npm run build` must build `@syncpad/crdt` first.
- Auth decision (user, 2026-12-06, v0.3): sign-in is **Google through Firebase Authentication**
  only (no passwords, no direct OAuth client). The browser uses `@firebase/app` +
  `@firebase/auth` (not the `firebase` umbrella package, which pulls in Firestore/gRPC with
  high-severity advisories); the server verifies Firebase ID tokens with `jose` against
  Google's X.509 certificates. CSP is widened only for Firebase (see SECURITY.md). Tests use
  `scripts/fake-firebase.mjs`; real Google sign-in is verified manually. This overrides
  "OAuth/SSO" in section 7 and `connect-src 'self'` in 4.5 for this feature only.
- v0.4 decision (user, 2026-12-07): a character is one Unicode **code point** (1 UTF-16 unit or
  a valid surrogate pair), replacing "single UTF-16 code units"; offsets stay in UTF-16 units
  to match the textarea. The server rejects lone surrogates in new ops; the CRDT still reads
  pre-v0.4 single-unit surrogate ops. The diff is caret-aware and never splits a pair.
- v0.4: `packages/crdt/src/rga.ts` stores the walk order as a block list (same order as the
  tree; `reference-rga.test-oracle.ts` keeps the tree version as a test oracle).
- TypeScript is pinned to 6.0.x because typescript-eslint 8.x supports `typescript <6.1.0`
  (see PROGRESS.md, P0).

```text
=== 1. NON-NEGOTIABLE RULES (anti-hallucination) ===
1. Never invent package names, versions, API signatures, CLI flags, GitHub Action inputs,
   Docker image names or config keys. Before using any dependency, verify it exists and check
   its real version (npm view <pkg> version, docker manifest inspect <image>) and its real
   types/docs in node_modules. If you cannot check, say so in PROGRESS.md and choose the
   simplest option.
2. Never claim something works unless you ran it in this session and saw it pass. Report
   real command output, never expected output.
3. No placeholder code, fake implementations or silent TODOs in a finished phase. Do not
   mock the thing being tested (integration tests use a real Postgres).
4. Never weaken a test, disable a lint rule, skip a test or use --no-verify to get a gate
   to pass. Fix the cause.
5. If something here conflicts with reality (a package is gone, a command fails, a spec is
   ambiguous), STOP, explain, and propose options. Do not silently substitute.
6. Stay inside the current phase. Do not add features, dependencies or files outside the
   scope below. Any extra dependency needs a one-line justification in PROGRESS.md.
7. A gate that fails 3 times with different fixes: stop and report what you tried.
8. Never commit secrets, .env, node_modules or build output. Provide .env.example only,
   with obviously fake values. Never log passwords, session tokens or document text.
9. Every security rule in section 4.5 has at least one test that proves it. A security
   control without a test does not count as done.

=== 3. FIXED DECISIONS (do not change without asking me) ===
- Project name: SyncPad (repo: syncpad). Monorepo with npm workspaces:
  packages/crdt (@syncpad/crdt), apps/server (@syncpad/server),
  apps/web (@syncpad/web). TypeScript strict everywhere. Vitest for tests. ESLint + Prettier.
- Node: the current Active LTS (check the official Node release schedule, do not assume).
  Record it in .nvmrc and use the same major in Dockerfiles and CI. Commit package-lock.json.
- Server: Node, `ws`, `pg`, plain node:http for /health and the small auth API. No
  framework. Dev runner: tsx. Production: compiled with tsc, run with node.
- Web: Vite + React + TypeScript, plain <textarea>, no editor library.
- Root `npm run build` must build in dependency order: crdt, then server, then web.
- Documents are identified by a random UUID v4 in the URL (?doc=<uuid>).
- Access model in v0.1 (P0-P9): "anyone with the link can edit". The unguessable UUID is the
  capability, like a Google Docs share link. Accounts and roles arrive in P10.
- The browser connects to a same-origin path /ws. Vite dev server proxies /ws and /api, and
  nginx in Docker proxies them to the server (with correct WebSocket upgrade headers).
- Each page load uses a fresh random client id (crypto.randomUUID()).
- Characters are single UTF-16 code units (matches textarea indexing). Document the known
  limitation that emoji (surrogate pairs) can garble if concurrently edited mid-pair.

=== 4. SPEC ===
CRDT (RGA as a tree):
- Id = { c: string, n: number } (client id, Lamport counter). ROOT = { c: "", n: 0 }.
  key(id) = `${c}:${n}`. compare: by n, then by c (string comparison).
- Op = { t: "ins", id, parent, ch } | { t: "del", id }.
- Each node: id, ch, deleted, children sorted by id DESCENDING (higher id first).
  Document order = pre-order walk (iterative, no recursion) of the tree from ROOT.
  Visible text = nodes with deleted === false.
- apply(op) is idempotent and commutative. Inserting an existing id is a no-op. Deleting is a
  tombstone and repeating it is harmless. If an op's parent/target is missing, put it in a
  pending buffer and retry buffered ops (loop until no progress) after every successful apply.
  The pending buffer has a size cap (MAX_PENDING, e.g. 10 000); beyond it apply() throws a
  typed error instead of growing without bound.
- Lamport: local ops use ++clock; applying a remote insert sets clock = max(clock, id.n).
  MAX_N = 2^31 - 1. apply() rejects any op with n > MAX_N (a huge n would freeze every
  replica's clock at 2^53, where ++clock stops increasing and ids collide).
- localInsert(index, ch) and localDelete(index) map the UI index to ids via the visible ids.
- Helpers: text(), visibleIds(), and visibleCountThrough(id) = number of visible nodes at or
  before id's position in full walk order (tombstones count as positions, not as visible).
  Used to keep the local caret and selection stable when remote ops arrive.
- Required tests: worked example (two clients insert after the same parent: higher id first),
  duplicate delivery, early arrival (child before parent, delete before insert), tombstone
  behavior, caret helper cases, MAX_N and MAX_PENDING limits, and a randomized convergence
  test with a SEEDED PRNG (log the seed on failure) for 3 and 5 replicas, at least 500 rounds
  each, with random delivery order, random duplicates, and ops buffered then drained at the
  end. Assert both identical text AND empty pending buffers.

Database (migrations in apps/server/migrations as numbered .sql files, applied by a small
runner you write: schema_migrations table, each file in a transaction, a pg advisory lock so
two servers starting at once cannot race, safe to run twice):
- documents(id uuid pk, last_seq bigint not null default 0, op_count int not null default 0,
  created_at timestamptz default now())
- operations(doc_id uuid references documents(id) on delete cascade, seq bigint not null,
  op_key text not null, op jsonb not null, created_at timestamptz default now(),
  primary key (doc_id, seq), unique (doc_id, op_key))
- op_key = `ins:${c}:${n}` or `del:${c}:${n}` (n and c from op.id).
- Sequence numbers are per document and assigned inside the insert transaction:
  `UPDATE documents SET last_seq = last_seq + 1, op_count = op_count + 1 WHERE id = $1
  RETURNING last_seq`, then INSERT ... ON CONFLICT (doc_id, op_key) DO NOTHING RETURNING seq;
  if no row was inserted, ROLLBACK. The row lock serializes writers per document, so seq
  order equals commit order and a reconnecting client can use the exact `since` without
  missing a late-committing op (a global BIGSERIAL does not guarantee this).
- The app connects as a non-superuser role that owns only its own tables. Docker init
  creates that role; the postgres superuser password is never given to the server.

Server protocol (JSON over WebSocket, path /ws?doc=<uuid>):
- Client -> server: {type:"hello", clientId:string, since:number} and {type:"op", op}.
- Server -> client: {type:"history", ops:[{seq,op}], done:boolean} (reply to hello, ordered by
  seq, sent in pages of at most 2 000 ops; done=true on the last page) and {type:"op", seq,
  op} (broadcast to EVERY client in that doc, including the sender), and
  {type:"error", code, message} before a policy close.
- The first message must be hello within 5 s, else close. hello binds clientId (UUID) to the
  socket. Any later "ins" op whose id.c differs from the bound clientId is rejected (this
  stops a client from forging another user's op ids and silently suppressing their edits).
  "del" ops may target any id (deleting other people's characters is normal editing).
- On op: validate strictly (exact shape, no extra keys, types, ch is exactly 1 UTF-16 code
  unit and not a lone surrogate unless you document otherwise, ids are non-empty client
  string up to 64 chars + integer 1 <= n <= MAX_N, parent is ROOT or an existing op).
  Existence check: the parent ("ins:<parent key>") or delete target must already be stored
  for this doc, otherwise reject. This keeps orphan ops out of everyone's pending buffer.
- Create the documents row on the first accepted op (not on connect), so merely opening
  random URLs cannot fill the database. hello on an unknown doc returns empty history.
- Reject a doc param that is not a UUID. Invalid input: send error, close with 1008.
- ws maxPayload 16 KB. Heartbeat: ping every 30 s, terminate sockets that miss a pong.
- GET /health returns 200 JSON {status:"ok"} only if `SELECT 1` succeeds, else 503.
- Config from env, validated at startup (fail fast with a clear message): DATABASE_URL
  (required), PORT (default 8080), ALLOWED_ORIGINS (required, comma separated), plus the
  limits in 4.5 with safe defaults. Run migrations on startup. Graceful shutdown on
  SIGTERM/SIGINT (stop accepting, close sockets with 1001, drain, close the pool).

Client sync logic (plain TypeScript class, separate from React, unit-tested with a fake
WebSocket):
- Keeps an RGA replica, lastSeq, and an outbox of unconfirmed local ops (in creation order).
- Textarea changes are converted to ops with a prefix/suffix diff: deletes first, then inserts.
  Ignore input events while an IME composition is active; diff on compositionend.
- A local op leaves the outbox when the same op (same t and key) comes back from the server.
- On connect/reconnect send hello with since = lastSeq, then resend the outbox in order.
  Auto-reconnect with capped exponential backoff plus jitter. If the server closed with 1008,
  show the error and do not loop.
- Before applying remote ops, record the id of the character before selectionStart and before
  selectionEnd (or ROOT); after applying, restore both with visibleCountThrough(id).
- UI: textarea, connection status (connected / offline / error), pending-op count,
  "copy share link" button. If ?doc is missing, generate a UUID and put it in the URL with
  history.replaceState. Render document text only as textarea value, never as HTML.

=== 4.5 SECURITY REQUIREMENTS (each needs a test; see rule 9) ===
Transport and origin
- Check the Origin header on the WebSocket upgrade against ALLOWED_ORIGINS; reject others
  with HTTP 403 before the upgrade (prevents cross-site WebSocket hijacking).
- Production is served behind TLS (wss://). Locally plain http is fine; document this.
Abuse limits (server-side, configurable, defaults in .env.example)
- Max connections per IP (e.g. 20) and per document (e.g. 50).
- Per-socket token bucket for ops (e.g. 50 ops/s, burst 200); exceeding it closes with 1008.
- Max ops per document (e.g. 200 000, enforced with documents.op_count) and max new
  documents per IP per hour (e.g. 30).
- nginx: limit_req on /api and limit_conn on /ws as a second layer.
- Read the client IP from X-Forwarded-For only when TRUST_PROXY=true (set in compose).
Input handling
- JSON.parse inside try/catch; any malformed message closes the socket, never crashes the
  process. Add process-level handlers that log and exit cleanly on unexpected errors.
- All SQL is parameterized. No string-built SQL anywhere. statement_timeout on the pool.
HTTP hardening (nginx for the web image)
- Headers: Content-Security-Policy (default-src 'self'; connect-src 'self'; frame-ancestors
  'none'; base-uri 'self'; object-src 'none'), X-Content-Type-Options nosniff,
  Referrer-Policy no-referrer (the share URL is the capability), Permissions-Policy,
  server_tokens off, client_max_body_size small.
Containers
- Non-root users in both images (for nginx use an unprivileged variant you have verified
  exists, listening on a port above 1024). read_only root filesystem with tmpfs where needed,
  cap_drop: [ALL], security_opt no-new-privileges. Postgres is not published to the host.
Supply chain
- package-lock.json committed, `npm ci` everywhere. CI runs `npm audit --omit=dev
  --audit-level=high` and CodeQL for JavaScript/TypeScript. Add .github/dependabot.yml for
  npm, docker and github-actions. Workflows use least-privilege permissions.
- SECURITY.md: threat model (what an attacker can and cannot do in v0.1, including that
  anyone holding the link can edit), how to report a vulnerability.
Required adversarial tests (server integration, real Postgres)
- Forged id: client B sends an ins with id.c = client A's id -> rejected, A's later op works.
- n = 2^53 and n = 0 -> rejected. Orphan parent -> rejected. Oversized frame -> closed.
- Bad Origin -> 403. Non-UUID doc -> rejected. Malformed JSON -> socket closed, server alive.
- Rate limit exceeded -> closed. Op cap reached -> rejected.
```
