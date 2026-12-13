# Security Policy

## Access model

**Accounts and roles (v0.2+).** Users sign in with Google through Firebase Authentication
(v0.3); SyncPad stores no passwords and holds no OAuth client secret. Each document has
members with a role (`owner`, `editor`, `viewer`) and a link access level (`none`,
`view`, `edit`). A signed-in user's new documents are private (`none`). When Firebase is
not configured in `.env`, SyncPad runs in v0.1 mode.

**v0.1 documents** (created anonymously) keep "anyone with the link can edit": the random
UUID v4 in the URL (`?doc=<uuid>`) is the capability, so treat such a link as a secret.

Production must be served over TLS (`https://` / `wss://`); set `PUBLIC_URL` to the
https origin so session cookies are marked `Secure`. The bundled nginx terminates TLS in
HTTPS mode (`docker-compose.tls.yml`: TLS 1.2/1.3 only, HTTP redirected to HTTPS, HSTS for
real host names); use a certificate from a public CA there. Local development over plain
`http://localhost` is fine.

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

**Out of scope for v0.1 documents**: protection against someone who legitimately has the link, end-to-end encryption, distributed denial of service, and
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

### Accounts and roles (Firebase sign-in, v0.3)

Threat model additions. An attacker **cannot**:

- sign in as someone else: the server accepts a Firebase ID token only if it is RS256, signed by
  a key in Google's published certificates
  (`https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com`,
  cached per `Cache-Control: max-age`, refetched at most once a minute), has
  `iss = https://securetoken.google.com/<projectId>`, `aud = <projectId>`, `exp` in the future,
  `iat`/`auth_time` in the past, a non-empty `sub`, a sign-in within the last 5 minutes, a
  verified email and `firebase.sign_in_provider = google.com` (Firebase's documented checks plus
  its guidance for issuing sessions);
- use a token from another Firebase project, an HS256/`none` token, or an old stolen token;
- steal a usable session from the database (only SHA-256 hashes of 32-byte random tokens);
- make a signed-in user's browser change data or log in cross-site (Origin + JSON content type
  on every state-changing request including the token exchange; SameSite=Lax cookies; Origin
  check on the WebSocket);
- read or change another owner's sharing settings (IDOR checks; non-owners get 404);
- keep editing after access is revoked (role re-checked on every op; sockets closed on revoke).

The Firebase SDK runs in the browser only during sign-in, keeps tokens in memory and is signed
out right after the exchange, so no Firebase token stays in browser storage. Google/Firebase
account security and token revocation inside Firebase are out of scope (a SyncPad session
lives until logout or its 7-day expiry).

**CSP change (v0.3, user decision).** Firebase's Google popup needs
`script-src https://apis.google.com`, `connect-src https://identitytoolkit.googleapis.com
https://securetoken.googleapis.com`, `frame-src https://*.firebaseapp.com` and
`Cross-Origin-Opener-Policy: same-origin-allow-popups` (checked in the installed
`@firebase/auth` code). Everything else stays `'self'`, with no `unsafe-inline` or
`unsafe-eval`. Only `@firebase/app` and `@firebase/auth` are installed; the `firebase` umbrella
package was rejected because it pulls in Firestore/`@grpc/grpc-js` with high-severity
advisories.

Tests: `apps/server/src/auth.int.test.ts` (real Postgres; `scripts/fake-firebase.mjs` serves
self-signed X.509 certificates in Google's format and mints Firebase-shaped tokens),
`auth.test.ts`, and `scripts/smoke-auth.mjs` against the Docker stack. The verifier was also
run against Google's real certificate endpoint (key import succeeds; a bogus signature fails
with `JWSSignatureVerificationFailed`).

| Control                                                                                                                                                                          | Test                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token exchange → cookie `HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`, only the hash stored                                                                                   | `exchanges a valid ID token for a hardened session cookie…`; smoke:auth                                                                                                     |
| `Secure` cookie when served over https                                                                                                                                           | `marks the cookie Secure when PUBLIC_URL is https`                                                                                                                          |
| Wrong key, unknown kid, HS256, `alg: none`, wrong `aud`, wrong `iss`, expired, future `iat`/`auth_time`, sign-in > 5 min old, empty `sub`, unverified email, non-Google provider | `rejects …` (12 cases) and `rejects a token with alg "none"`; smoke:auth (wrong key, other project)                                                                         |
| Login CSRF on the token exchange                                                                                                                                                 | `requires an allowed Origin and JSON for the token exchange`                                                                                                                |
| Request body validation                                                                                                                                                          | `validates the request body`                                                                                                                                                |
| Certificates cached, not fetched per sign-in; failing endpoint not hammered                                                                                                      | `caches Google certificates…`; unit `refetches certificates for an unknown kid at most once a minute`                                                                       |
| Sign-in rate limit per IP                                                                                                                                                        | `rate limits sign-in attempts per IP`                                                                                                                                       |
| Expired session ignored; logout deletes session and closes sockets                                                                                                               | `ignores an expired session`, `logout deletes the session…`; smoke:auth                                                                                                     |
| CSRF on all state-changing API requests                                                                                                                                          | `requires an allowed Origin and a JSON content type`; smoke:auth                                                                                                            |
| Private documents, viewer ops rejected, revoke/downgrade live, link access                                                                                                       | `keeps a private document closed…`, `lets a viewer read live but rejects every op…`, `closes a member socket…`, `downgrades an editor…`, `applies link access…`; smoke:auth |
| IDOR on members and link access                                                                                                                                                  | `blocks IDOR…`; smoke:auth                                                                                                                                                  |
| Session tokens, ID tokens, emails and document ids never logged                                                                                                                  | `never logs session tokens, ID tokens, emails or document ids`                                                                                                              |
| Production dependencies free of high-severity advisories                                                                                                                         | CI `npm audit --omit=dev --audit-level=high`                                                                                                                                |

### Titles, document list and presence (v0.4)

- Titles: only owner/editor **members** may rename (link-only editors, viewers and strangers
  get 404); trimmed, at most 200 code points, no control characters, CSRF-checked. Rendered
  only as text. `GET /api/docs` lists only the caller's own memberships.
- Presence is ephemeral and never stored. Cursor messages are validated as strictly as ops
  (exact keys, ROOT or valid ids), require `hello` first, and are rate-limited per socket
  (20/s, burst 40); extra updates are dropped instead of closing the socket. A client never
  receives its own cursor back.
- Privacy: everyone who can open a document (including anonymous viewers when link access
  is on) sees the display names of the people in it: the Google account name, or the part of
  the email before `@` if there is no name. Anonymous users are shown as "Anonymous".
- Characters: new ops must be exactly one code point; lone surrogates are rejected.

| Control                                                               | Test                                                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Rename only by owner/editor members; IDOR                             | `refuses rename to viewers, link-only users and strangers (IDOR)`                                                   |
| Title validation and CSRF                                             | `validates titles and requires CSRF protection`                                                                     |
| Document list shows only my memberships, 401 when signed out          | `lists only my documents with my role…`                                                                             |
| Cursor validation and hello-first                                     | `validates cursor messages strictly and requires hello first`                                                       |
| Cursor flood is dropped, socket stays usable                          | `drops excess cursor updates without closing the socket`                                                            |
| No self-echo; leave not announced while a reconnected copy is present | `announces joins, relays cursors to others only…`, `does not announce a leave while…`                               |
| Lone surrogates rejected                                              | `rejects a lone high surrogate as ch` (and 4 more), `stores an emoji as one character and rejects a lone surrogate` |

### Document management (after v0.4.0)

- Delete (`DELETE /api/docs/:id`), transfer ownership (`PUT /api/docs/:id/owner`) and
  invitations are owner-only and CSRF-checked; non-owners get 404. Deleting closes every open
  socket with `DOC_DELETED` (1008, the client does not reconnect) before the rows are removed,
  so queued ops of those sockets are dropped instead of re-creating the document.
- Invitations for people who have not signed in are stored by lower-cased email and turned
  into memberships on sign-in. This trusts the email only because sign-in requires a verified
  email from Google (Firebase `email_verified`). At most 100 pending invitations per document.
- Import (`POST /api/import`) is signed-in, CSRF-checked, size-limited (256 KB body, 50 000
  characters) and rejects broken Unicode; it is the only route with a body limit above 16 KB.

| Control                                                                 | Test                                                                           |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Delete: owner only, CSRF, data removed, sockets closed with DOC_DELETED | `lets the owner delete a document…`                                            |
| Transfer: owner only, target must be a member, old owner demoted live   | `transfers ownership to a member…`                                             |
| Invites claimed only by that email on sign-in; cancel; 100 cap          | `invites someone who has not signed in yet…`, `cancels invites and caps them…` |
| Import limits and validation; small body limit elsewhere                | `validates the request`, `keeps the small body limit on other API routes`      |

### Version history (after v0.4.0)

- `GET /api/docs/:id/history[/:seq]` requires the same access as opening the document
  (members by role, others by link access; strangers get 404). `POST /api/docs/:id/restore`
  is CSRF-checked and needs editor or owner access (viewers 403). A restore is applied as
  ordinary edits in the document's op queue, so it is itself recorded in the history and
  never rewrites it; the per-document op cap still applies (409).

| Control                                                                                 | Test                                                                          |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| History readable with access, 404 for strangers; restore editors only; CSRF; validation | `lets only editors restore; others with access may look; strangers get 404`   |
| Restore adds history instead of rewriting it; everyone converges                        | `restores a version as new edits that everyone receives, keeping the history` |

### Comments (after v0.4.0)

- Anyone who can open a document can read its comments; writing needs a signed-in user with
  access (viewers included); strangers get 404 and anonymous writers 401. Resolve: the thread
  author or an editor/owner. Delete: the comment's author or the document owner (403
  otherwise). CSRF on every write; 60 comment writes per user per 10 minutes; 500 threads per
  document. Bodies are 1–2 000 characters without control characters (newlines and tabs
  allowed); anchors are validated like ops and must be characters that exist in the document.
  All comment text is rendered as text, never HTML. Comments are deleted with the document.

| Control                                                                        | Test                                                               |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Read/write/resolve/delete permissions, 404 for strangers, 401 anonymous writes | `enforces who may read, write, resolve and delete`                 |
| Body, anchor (must exist), quote and key validation; CSRF                      | `validates comments and requires CSRF protection`                  |
| Thread cap; deleted with the document                                          | `caps threads per document and deletes comments with the document` |

### Docker / nginx layer

Checked by `scripts/smoke.mjs` (`npm run smoke`) and `scripts/smoke-auth.mjs` against
`docker compose up`, by `scripts/smoke-tls.mjs` (`npm run smoke:tls`) against HTTPS mode, and
by the manual container checks recorded in PROGRESS.md (P7). CI runs smoke and smoke:auth in
both modes.

| Control                                                                                                                                                                                                                  | Check                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| CSP: `default-src 'self'`, `script-src`/`connect-src` limited to self + the Firebase hosts above, `frame-src https://*.firebaseapp.com`, `frame-ancestors 'none'`, `base-uri 'self'`, `object-src 'none'`, no `unsafe-*` | smoke: `CSP has …`, `CSP connect-src allows only…`, `CSP script-src allows only…`, `CSP has no unsafe-inline or unsafe-eval`     |
| COOP `same-origin-allow-popups` (needed by the sign-in popup)                                                                                                                                                            | smoke: `COOP is same-origin-allow-popups`                                                                                        |
| `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`                                                                                                                                  | smoke: header checks, also on hashed assets                                                                                      |
| `server_tokens off`                                                                                                                                                                                                      | smoke: `Server header has no version`                                                                                            |
| Origin check through the proxy                                                                                                                                                                                           | smoke: `bad Origin -> 403`, `missing Origin -> 403`                                                                              |
| nginx `limit_req` on `/api`                                                                                                                                                                                              | smoke: `nginx limit_req returns 429 under a burst`                                                                               |
| nginx `limit_conn` on `/ws`                                                                                                                                                                                              | smoke: `nginx limit_conn refuses the 21st /ws connection`                                                                        |
| nginx `limit_req` on new `/ws` handshakes (5/s, burst 50)                                                                                                                                                                | smoke: `nginx limit_req refuses a flood of /ws handshakes`                                                                       |
| nginx `limit_req` on `POST /api/auth/firebase` (6/min, burst 10)                                                                                                                                                         | smoke:auth: `nginx limit_req returns 429 for a burst of sign-in attempts`                                                        |
| HTTPS mode: certificate verifies, TLS 1.3 and 1.2 (ECDHE AEAD) only, TLS 1.0/1.1 refused by the server                                                                                                                   | smoke:tls: `certificate verifies…`, `TLS 1.2 works…`, `TLS 1.0 and 1.1 are refused by the server`                                |
| HTTPS mode: HTTP (ports 80 and 8080) redirects to HTTPS with path and query; `/healthz` stays HTTP for the container check                                                                                               | smoke:tls: `http://…:80 redirects to https with 301`, `…:8080…`, `/healthz answers…`                                             |
| HTTPS mode: HSTS (1 year) for real host names, not for localhost                                                                                                                                                         | smoke:tls: `HSTS (1 year) for a real host name`, `no HSTS header for localhost`                                                  |
| HTTPS mode: `wss://` works, an `http://` Origin is refused, the session cookie is `Secure`                                                                                                                               | smoke:tls: `wss:// connects…`, `an http:// Origin is refused…`; smoke:auth over HTTPS: `the session cookie is Secure over HTTPS` |
| HTTPS mode: every other smoke and smoke:auth check also passes over HTTPS                                                                                                                                                | CI: `Smoke and sign-in smoke tests over HTTPS`                                                                                   |
| Postgres not published                                                                                                                                                                                                   | smoke: `compose postgres service publishes no host port`; backend network is `internal`                                          |
| Non-root, read-only root FS, `cap_drop: [ALL]`, `no-new-privileges`                                                                                                                                                      | P7 manual check: uid 1000 / 101, `touch /` fails, `HostConfig` values                                                            |
| App connects as a non-superuser that owns only its tables                                                                                                                                                                | P7 manual check: `syncpad_app` `rolsuper=f`, owns `syncpad.*`, no CREATE on `public`; server env has no superuser password       |
| `client_max_body_size 16k`                                                                                                                                                                                               | configured in `apps/web/nginx/site.conf`                                                                                         |

Supply-chain checks (`npm audit`, CodeQL, Dependabot) are added with CI in P8.

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them privately through
GitHub's "Report a vulnerability" button on the repository's **Security** tab
(https://github.com/yashasl/SyncPad/security). Include steps to reproduce and the affected
version or commit. You can expect an acknowledgement within 7 days.
