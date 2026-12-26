-- The business profile for the CPA (EIN, type of business, owners and their shares, notes).
ALTER TABLE books ADD COLUMN IF NOT EXISTS profile JSONB NOT NULL DEFAULT '{}'::jsonb;
