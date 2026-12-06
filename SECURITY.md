# Security Policy

> Status: stub (P0). The full threat model and the list of tests that prove each control are
> completed as the server (P4/P5) and Docker setup (P7) land.

## Access model in v0.1

SyncPad v0.1 has no accounts. A document is identified by a random UUID v4 in the URL
(`?doc=<uuid>`), and **anyone who holds the link can read and edit the document**, like a
"anyone with the link can edit" share link. Treat a SyncPad link as a secret. Accounts and
per-document roles are planned for v0.2.

## Reporting a vulnerability

Please do not open a public issue for security problems. Report them privately through
GitHub's "Report a vulnerability" button on the repository's **Security** tab
(https://github.com/yashasl/SyncPad/security). Include steps to reproduce and the affected
version or commit. You can expect an acknowledgement within 7 days.
