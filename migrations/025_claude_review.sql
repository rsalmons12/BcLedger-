-- The last "Have Claude check everything" for each business and year, so it isn't paid for twice.
CREATE TABLE IF NOT EXISTS claude_reviews (
  book_id     INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  year        INTEGER NOT NULL,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, year)
);
