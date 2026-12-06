-- v0.2: accounts (Google / OpenID Connect sign-in only; no passwords are stored),
-- sessions, per-document roles and link access.

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The identity provider's issuer + subject identify the account; email can change.
  issuer text NOT NULL,
  subject text NOT NULL,
  email text NOT NULL,
  name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)
);
-- Case-insensitive unique email (same effect as citext, without needing CREATE EXTENSION).
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));

-- Only the SHA-256 hash of the session token is stored.
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

CREATE TABLE document_members (
  doc_id uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  PRIMARY KEY (doc_id, user_id)
);
CREATE INDEX document_members_user_id_idx ON document_members (user_id);

-- Existing (v0.1, anonymous) documents keep "anyone with the link can edit".
-- Documents created by a signed-in user are inserted with link_access = 'none'.
ALTER TABLE documents
  ADD COLUMN link_access text NOT NULL DEFAULT 'edit'
  CHECK (link_access IN ('none', 'view', 'edit'));
