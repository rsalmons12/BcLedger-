-- Who a Zelle or payment-app line goes to. The bank shows a phone number, email or
-- short name ("ZELLE TO 8325551234"); once the owner names that person, matching
-- payments (now and on later statements) get the same payee and category.
CREATE TABLE IF NOT EXISTS payee_links (
  book_id     INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,                    -- from paymentKey(description)
  payee       TEXT NOT NULL,
  category    TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, key)
);
