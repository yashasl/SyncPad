# Contributing to SyncPad

Thanks for helping. SyncPad is a small, tested codebase; these notes keep it that way.

## Setup

Requires Node 26 (see `.nvmrc`) and Docker (for Postgres).

```sh
npm ci
```

See the README's **Development** section to run the server and the web app locally, and
**Run with Docker** for the full stack.

## Before you open a pull request

Run the same checks as CI:

```sh
npm run lint        # ESLint + Prettier (fix formatting with npm run format)
npm run typecheck
npm test            # unit tests: crdt, server, web
npm run build       # crdt -> server -> web
```

If you change the server, also run the integration tests against a real Postgres:

```sh
TEST_DATABASE_URL=postgres://postgres:devonly@127.0.0.1:5432/postgres npm run test:integration
```

Rules the project follows:

- Every bug fix or feature comes with a test. Tests are never weakened or skipped to make CI
  pass, and lint rules are not disabled.
- Integration tests use a real Postgres, not a mock.
- All SQL is parameterized. Never log passwords, session tokens or document text.
- Never commit secrets or `.env`; only `.env.example` with fake values.
- A new dependency needs a short justification in the PR.
- Security-relevant changes need a test that proves the control (see [SECURITY.md](SECURITY.md)).

## Workflow

1. Open an issue describing the bug or change (skip for typos).
2. Create a branch from `main`: `fix/<name>`, `feat/<name>` or `docs/<name>`.
3. Commit using [Conventional Commits](https://www.conventionalcommits.org/)
   (`fix(web): ...`, `feat(server): ...`, `docs: ...`).
4. Open a pull request, link the issue with `Fixes #<number>`, and describe how you tested it.
5. The PR is squash-merged once CI is green.

## Reporting security issues

Please do not open a public issue for vulnerabilities; follow [SECURITY.md](SECURITY.md).
