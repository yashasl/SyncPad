-- Comment threads anchored to text. A thread root (parent_id IS NULL) stores the CRDT ids of
-- the characters before its start and end (ROOT = {"c":"","n":0}), so it stays attached to
-- the same text while the document changes; replies point to their thread.
CREATE TABLE comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_id uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  parent_id uuid REFERENCES comments (id) ON DELETE CASCADE,
  author_id uuid REFERENCES users (id) ON DELETE SET NULL,
  author_name text NOT NULL,
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  anchor_start jsonb,
  anchor_end jsonb,
  quote text CHECK (char_length(quote) <= 200),
  resolved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((parent_id IS NULL) = (anchor_start IS NOT NULL AND anchor_end IS NOT NULL))
);
CREATE INDEX comments_doc_idx ON comments (doc_id, created_at);
CREATE INDEX comments_parent_idx ON comments (parent_id);
