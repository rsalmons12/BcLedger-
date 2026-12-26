-- What each statement says about itself: the period it covers and the account it is for
-- (last 4 digits of the account number). Used to tell which months are really missing,
-- whatever the file or account is called.
ALTER TABLE imports ADD COLUMN IF NOT EXISTS period_from DATE;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS period_to DATE;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS acct_last4 TEXT;
ALTER TABLE imports ADD COLUMN IF NOT EXISTS info_read BOOLEAN NOT NULL DEFAULT false;
