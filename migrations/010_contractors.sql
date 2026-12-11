-- Your own list of contractors: picked from while sorting, always on the 1099 list.
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS category TEXT;
ALTER TABLE vendors ADD COLUMN IF NOT EXISTS listed BOOLEAN NOT NULL DEFAULT false;
