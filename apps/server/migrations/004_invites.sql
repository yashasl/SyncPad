-- v0.4+: invitations for people who have not signed in yet. When a user with this (verified)
-- email signs in, the invitation becomes a membership.
CREATE TABLE document_invites (
  doc_id uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 320),
  role text NOT NULL CHECK (role IN ('editor', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doc_id, email)
);
CREATE INDEX document_invites_email_idx ON document_invites (email);
