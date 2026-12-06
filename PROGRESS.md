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
