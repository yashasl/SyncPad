-- Latest snapshot per document: the CRDT state at `seq` plus its plain text (used by search).
-- Operations are never deleted (version history needs them); a snapshot only speeds up loading.
CREATE TABLE document_snapshots (
  doc_id uuid PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
  seq bigint NOT NULL,
  state jsonb NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
