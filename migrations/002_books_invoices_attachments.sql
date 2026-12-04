-- Businesses ("books") with members and access levels, plus invoices,
-- budgets, tax lines and file attachments. Existing data moves into a
-- personal book for each user.

-- People --------------------------------------------------------------
ALTER TABLE users
  ADD COLUMN name TEXT NOT NULL DEFAULT '',
  ADD COLUMN is_admin BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN must_change_password BOOLEAN NOT NULL DEFAULT false;
UPDATE users SET is_admin = true WHERE id = (SELECT MIN(id) FROM users);

-- Books ---------------------------------------------------------------
CREATE TABLE books (
  id               SERIAL PRIMARY KEY,
  name             TEXT NOT NULL,
  kind             TEXT NOT NULL DEFAULT 'business' CHECK (kind IN ('business', 'personal')),
  legal_name       TEXT NOT NULL DEFAULT '',
  address          TEXT NOT NULL DEFAULT '',
  email            TEXT NOT NULL DEFAULT '',
  phone            TEXT NOT NULL DEFAULT '',
  invoice_footer   TEXT NOT NULL DEFAULT '',
  next_invoice_no  INTEGER NOT NULL DEFAULT 1001,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE book_members (
  book_id  INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role     TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'bookkeeper', 'viewer')),
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (book_id, user_id)
);
CREATE INDEX book_members_user ON book_members(user_id);

-- One personal book per existing user, holding their existing data.
ALTER TABLE books ADD COLUMN migr_user INTEGER;
INSERT INTO books (name, kind, created_by, migr_user) SELECT 'My books', 'personal', id, id FROM users;
INSERT INTO book_members (book_id, user_id, role) SELECT id, migr_user, 'owner' FROM books WHERE migr_user IS NOT NULL;

ALTER TABLE categories   ADD COLUMN book_id INTEGER REFERENCES books(id) ON DELETE CASCADE;
ALTER TABLE imports      ADD COLUMN book_id INTEGER REFERENCES books(id) ON DELETE CASCADE;
ALTER TABLE transactions ADD COLUMN book_id INTEGER REFERENCES books(id) ON DELETE CASCADE;
ALTER TABLE rules        ADD COLUMN book_id INTEGER REFERENCES books(id) ON DELETE CASCADE;
UPDATE categories   x SET book_id = b.id FROM books b WHERE b.migr_user = x.user_id;
UPDATE imports      x SET book_id = b.id FROM books b WHERE b.migr_user = x.user_id;
UPDATE transactions x SET book_id = b.id FROM books b WHERE b.migr_user = x.user_id;
UPDATE rules        x SET book_id = b.id FROM books b WHERE b.migr_user = x.user_id;
ALTER TABLE books DROP COLUMN migr_user;

ALTER TABLE categories DROP CONSTRAINT categories_pkey;
ALTER TABLE categories DROP COLUMN user_id;
ALTER TABLE categories ALTER COLUMN book_id SET NOT NULL;
ALTER TABLE categories ADD PRIMARY KEY (book_id, name);
ALTER TABLE categories
  ADD COLUMN tax_line TEXT NOT NULL DEFAULT '',
  ADD COLUMN budget NUMERIC(14, 2);

ALTER TABLE imports DROP COLUMN user_id;
ALTER TABLE imports ALTER COLUMN book_id SET NOT NULL;
ALTER TABLE imports ADD COLUMN uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
DROP INDEX IF EXISTS imports_user;
CREATE INDEX imports_book ON imports(book_id);

ALTER TABLE transactions DROP CONSTRAINT transactions_pkey;
DROP INDEX IF EXISTS transactions_user_date;
ALTER TABLE transactions DROP COLUMN user_id;
ALTER TABLE transactions ALTER COLUMN book_id SET NOT NULL;
ALTER TABLE transactions ADD PRIMARY KEY (book_id, id);
CREATE INDEX transactions_book_date ON transactions(book_id, date DESC);

ALTER TABLE rules DROP CONSTRAINT rules_user_id_pattern_key;
ALTER TABLE rules DROP COLUMN user_id;
ALTER TABLE rules ALTER COLUMN book_id SET NOT NULL;
ALTER TABLE rules ADD CONSTRAINT rules_book_pattern UNIQUE (book_id, pattern);

-- Customers and invoices ---------------------------------------------
CREATE TABLE customers (
  id          SERIAL PRIMARY KEY,
  book_id     INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL DEFAULT '',
  phone       TEXT NOT NULL DEFAULT '',
  address     TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX customers_book ON customers(book_id);

CREATE TABLE invoices (
  id           SERIAL PRIMARY KEY,
  book_id      INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  customer_id  INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  number       TEXT NOT NULL,
  issue_date   DATE NOT NULL,
  due_date     DATE NOT NULL,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'void')),
  notes        TEXT NOT NULL DEFAULT '',
  share_token  TEXT NOT NULL UNIQUE,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (book_id, number)
);

CREATE TABLE invoice_lines (
  id          SERIAL PRIMARY KEY,
  invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  quantity    NUMERIC(12, 2) NOT NULL DEFAULT 1,
  unit_price  NUMERIC(14, 2) NOT NULL DEFAULT 0,
  sort        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX invoice_lines_invoice ON invoice_lines(invoice_id);

CREATE TABLE invoice_payments (
  id              SERIAL PRIMARY KEY,
  invoice_id      INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  date            DATE NOT NULL,
  amount          NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  method          TEXT NOT NULL DEFAULT '',
  transaction_id  TEXT,                         -- the matching bank deposit, if any
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX invoice_payments_invoice ON invoice_payments(invoice_id);

-- Files: receipts, checks, any document --------------------------------
CREATE TABLE attachments (
  id              SERIAL PRIMARY KEY,
  book_id         INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL DEFAULT 'document' CHECK (kind IN ('receipt', 'check', 'document')),
  filename        TEXT NOT NULL,
  mime            TEXT NOT NULL,
  size            INTEGER NOT NULL,
  data            BYTEA NOT NULL,
  transaction_id  TEXT,                         -- linked transaction in the same book
  invoice_id      INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  extracted       JSONB,                        -- what Claude read: vendor, date, total, check number...
  note            TEXT NOT NULL DEFAULT '',
  uploaded_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX attachments_book ON attachments(book_id, created_at DESC);
CREATE INDEX attachments_tx ON attachments(book_id, transaction_id);
