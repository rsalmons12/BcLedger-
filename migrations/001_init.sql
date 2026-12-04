-- Ledger schema. Every row of user data carries user_id; every query filters on it.

CREATE TABLE users (
  id          SERIAL PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,            -- stored lowercase
  pass_hash   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,                -- sha256 of the cookie value
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE categories (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name     TEXT NOT NULL,
  kind     TEXT NOT NULL CHECK (kind IN ('spend', 'income', 'transfer')),
  sort     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, name)
);

CREATE TABLE imports (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  account     TEXT NOT NULL,
  added       INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX imports_user ON imports(user_id);

CREATE TABLE transactions (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id           TEXT NOT NULL,                  -- hash of account|date|amount|description|occurrence
  import_id    INTEGER REFERENCES imports(id) ON DELETE CASCADE,
  account      TEXT NOT NULL DEFAULT '',
  date         DATE NOT NULL,
  description  TEXT NOT NULL,
  amount       NUMERIC(14, 2) NOT NULL,        -- negative = money out
  category     TEXT NOT NULL DEFAULT 'Uncategorized',
  source       TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'rule', 'claude', 'manual')),
  note         TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);
CREATE INDEX transactions_user_date ON transactions(user_id, date DESC);
CREATE INDEX transactions_import ON transactions(import_id);

CREATE TABLE rules (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pattern     TEXT NOT NULL,                   -- normalized "description contains"
  category    TEXT NOT NULL,
  origin      TEXT NOT NULL DEFAULT 'you' CHECK (origin IN ('you', 'claude')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, pattern)
);
