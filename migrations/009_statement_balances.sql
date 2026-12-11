-- A statement's own beginning and ending balance, to check that what was read adds up.
ALTER TABLE imports ADD COLUMN IF NOT EXISTS stated JSONB;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS read_net NUMERIC(14, 2);
