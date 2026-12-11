-- Every change to a business, with what it changed, so it can be undone.
CREATE TABLE IF NOT EXISTS changes (
  id          SERIAL PRIMARY KEY,
  book_id     INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  label       TEXT NOT NULL,
  data        JSONB NOT NULL,                 -- per table: rows as they were, keys of rows added
  counts      JSONB NOT NULL DEFAULT '{}',
  undo_of     INTEGER,                        -- this change undid that one
  undone_at   TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS changes_book ON changes(book_id, id DESC);
