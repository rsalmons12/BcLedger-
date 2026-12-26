-- What a 1099 needs about each recipient: mailing address and the last 4 digits of their
-- tax ID (enough for the recipient's copy; the full number is typed into IRIS when filing).
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS tin_last4 TEXT;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS tin_kind TEXT;
