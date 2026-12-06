# Security Policy

## Access model in v0.1

SyncPad v0.1 has no accounts. A document is identified by a random UUID v4 in the URL
(`?doc=<uuid>`), and **anyone who holds the link can read and edit the document**, like an
"anyone with the link can edit" share link. Treat a SyncPad link as a secret. Accounts and
per-document roles are planned for v0.2.

Production must be served over TLS (`https://` / `wss://`); otherwise the link and every
edit travel in clear text. Local development over plain `http://localhost` is fine.

## Threat model (v0.1)

**An attacker who has the link can**: read the whole document and its history, insert and
delete any text (including other people's), and keep doing so within the rate limits.

**An attacker without the link cannot** (by design and by the tests below):

- find documents: ids are 122-bit random UUIDs and are never written to server logs;
- connect from another website using a victim's browser (Origin check on the upgrade);
- forge another user's insert ids to silently suppress their edits (ids are bound to the
  `clientId` sent in `hello`);
- push malformed, oversized or out-of-range ops that crash the server or poison every
  replica's pending buffer (strict validation, existence check, 16 KB frames,
  `n <= 2^31 - 1`);
- exhaust the server or database cheaply (per-IP/per-doc connection caps, per-socket op
  rate limit, op cap per document, new documents per IP per hour, documents only created on
  the first accepted op, `statement_timeout`);
- inject SQL (every query is parameterized; the doc id must be a UUID).

**Out of scope for v0.1**: authentication and authorization, protection against someone who
legitimately has the link, end-to-end encryption, distributed denial of service, and
multi-process rate limiting (limits are in memory, per server process).

## Controls and the tests that prove them

Server integration tests run against a real Postgres: `apps/server/src/server.int.test.ts`.

| Control                                                     | Test                                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Origin checked on upgrade, 403 otherwise                    | `refuses a bad or missing Origin with HTTP 403 before the upgrade`                                                                                     |
| Forged insert ids rejected                                  | `rejects a forged insert id and still accepts the real owner later`                                                                                    |
| `n` limits (0, 2^31, 2^53)                                  | `rejects n = 2^53`, `rejects n = 0`, `rejects n = MAX_N + 1`                                                                                           |
| Orphan parent / delete target rejected                      | `rejects an insert whose parent was never stored`, `rejects a delete whose target was never stored`                                                    |
| Strict shape (extra keys etc.)                              | `never stores an op from a rejected socket`; `protocol.test.ts` (26 malformed shapes)                                                                  |
| 16 KB frame limit                                           | `closes the socket on an oversized frame and keeps serving`                                                                                            |
| Non-UUID doc rejected                                       | `rejects doc="not-a-uuid"`, `""`, and an SQL-injection-shaped value                                                                                    |
| Malformed JSON closes socket, server survives               | `closes the socket on malformed JSON and the server stays alive`                                                                                       |
| Per-socket op rate limit                                    | `closes a socket that exceeds the op rate limit`                                                                                                       |
| Max ops per document                                        | `rejects ops once a document reaches its op cap`                                                                                                       |
| Max new documents per IP per hour                           | `limits new documents per IP per hour`                                                                                                                 |
| Max connections per IP / per document                       | `limits connections per IP and ignores X-Forwarded-For unless TRUST_PROXY is set`, `limits connections per document (client IPs from a trusted proxy)` |
| `X-Forwarded-For` only with `TRUST_PROXY`, right-most entry | same two tests + `uses the right-most X-Forwarded-For entry when TRUST_PROXY is set`                                                                   |
| Documents created only on first accepted op                 | `hello on an unknown document returns empty history and creates no row`                                                                                |
| hello required within 5 s                                   | `requires hello first and within the hello timeout`                                                                                                    |
| Dead sockets dropped (heartbeat)                            | `terminates sockets that miss a heartbeat pong`                                                                                                        |
| Config validated at startup                                 | `config.test.ts`                                                                                                                                       |
| `/health` 503 when the DB does not answer                   | manual check in PROGRESS.md (P4)                                                                                                                       |

### Docker / nginx layer

Checked by `scripts/smoke.mjs` (`npm run smoke`) against `docker compose up`, and by the
manual container checks recorded in PROGRESS.md (P7).

| Control                                                                                                    | Check                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| CSP (`default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'`) | smoke: `CSP has …` (5 checks)                                                                                              |
| `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`                    | smoke: header checks, also on hashed assets                                                                                |
| `server_tokens off`                                                                                        | smoke: `Server header has no version`                                                                                      |
| Origin check through the proxy                                                                             | smoke: `bad Origin -> 403`, `missing Origin -> 403`                                                                        |
| nginx `limit_req` on `/api`                                                                                | smoke: `nginx limit_req returns 429 under a burst`                                                                         |
| nginx `limit_conn` on `/ws`                                                                                | smoke: `nginx limit_conn refuses the 21st /ws connection`                                                                  |
| Postgres not published                                                                                     | smoke: `compose postgres service publishes no host port`; backend network is `internal`                                    |
| Non-root, read-only root FS, `cap_drop: [ALL]`, `no-new-privileges`                                        | P7 manual check: uid 1000 / 101, `touch /` fails, `HostConfig` values                                                      |
| App connects as a non-superuser that owns only its tables                                                  | P7 manual check: `syncpad_app` `rolsuper=f`, owns `syncpad.*`, no CREATE on `public`; server env has no superuser password |
| `client_max_body_size 16k`                                                                                 | configured in `apps/web/nginx.conf`                                                                                        |

Supply-chain checks (`npm audit`, CodeQL, Dependabot) are added with CI in P8.

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them privately through
GitHub's "Report a vulnerability" button on the repository's **Security** tab
(https://github.com/yashasl/SyncPad/security). Include steps to reproduce and the affected
version or commit. You can expect an acknowledgement within 7 days.
