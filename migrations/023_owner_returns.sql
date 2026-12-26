-- Each owner's personal-return (Form 1040) checklist per tax year, and the documents for it.
CREATE TABLE IF NOT EXISTS owner_tax (
  book_id    INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  year       INTEGER NOT NULL,
  owner      TEXT NOT NULL,
  data       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, year, owner)
);
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS owner_doc TEXT;   -- the owner's name
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS owner_year INTEGER;
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS owner_type TEXT;  -- the checklist item it's for
CREATE INDEX IF NOT EXISTS attachments_owner ON attachments(book_id, owner_year, owner_doc) WHERE owner_doc IS NOT NULL;
