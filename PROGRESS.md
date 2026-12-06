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
