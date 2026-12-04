-- Check register and connected apps (Square).

-- A written check is a transaction with a check number and payee. It is
-- "outstanding" until the bank statement shows it, then "cleared".
ALTER TABLE transactions
  ADD COLUMN check_no   TEXT,
  ADD COLUMN payee      TEXT NOT NULL DEFAULT '',
  ADD COLUMN cleared_on DATE,
  ADD COLUMN voided     BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN entered_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX transactions_check ON transactions(book_id, check_no) WHERE check_no IS NOT NULL;

CREATE TABLE integrations (
  book_id         INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL CHECK (provider IN ('square')),
  secret          TEXT NOT NULL,              -- encrypted access token
  account_name    TEXT NOT NULL DEFAULT '',   -- e.g. the Square business name
  settings        JSONB NOT NULL DEFAULT '{}',
  synced_through  DATE,
  last_sync_at    TIMESTAMPTZ,
  last_error      TEXT,
  connected_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, provider)
);
