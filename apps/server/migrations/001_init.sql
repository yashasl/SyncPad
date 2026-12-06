-- Documents are created lazily, on the first accepted op.
CREATE TABLE documents (
  id uuid PRIMARY KEY,
  last_seq bigint NOT NULL DEFAULT 0,
  op_count int NOT NULL DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

-- One row per accepted op. seq is per document and assigned under the documents row lock,
-- so seq order equals commit order for each document.
CREATE TABLE operations (
  doc_id uuid REFERENCES documents (id) ON DELETE CASCADE,
  seq bigint NOT NULL,
  op_key text NOT NULL,
  op jsonb NOT NULL,
  created_at timestamptz DEFAULT now(),
  PRIMARY KEY (doc_id, seq),
  UNIQUE (doc_id, op_key)
);
