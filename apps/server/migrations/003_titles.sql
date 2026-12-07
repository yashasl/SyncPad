-- v0.4: document titles and a last-edited time for "My documents".
ALTER TABLE documents
  ADD COLUMN title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

-- Existing documents: last edited = their newest operation (or creation).
UPDATE documents d
   SET updated_at = COALESCE(
         (SELECT max(o.created_at) FROM operations o WHERE o.doc_id = d.id), d.created_at, now());
