-- People and companies you pay, for 1099s. Rows exist only once someone
-- changes a setting; the 1099 list itself is worked out from transactions.
CREATE TABLE vendors (
  book_id     INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,                    -- normalized payee name
  status      TEXT NOT NULL DEFAULT 'auto' CHECK (status IN ('auto', 'track', 'exempt')),
  w9          BOOLEAN NOT NULL DEFAULT false,   -- W-9 received
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, key)
);
