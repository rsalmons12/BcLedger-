-- Closing a year: once the books go to the accountant, nothing dated on or before
-- closed_through can be added, removed or changed (notes and check clearing still can),
-- until an owner or manager reopens it. Enforced here so every route is covered.
ALTER TABLE books ADD COLUMN closed_through DATE;
ALTER TABLE books ADD COLUMN closed_at TIMESTAMPTZ;
ALTER TABLE books ADD COLUMN closed_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
-- What was closed before the latest close, so reopening a year goes back to it.
ALTER TABLE books ADD COLUMN prior_closed DATE;

-- W-9 forms attached to a payee on the 1099 list.
ALTER TABLE attachments ADD COLUMN vendor_key TEXT;
-- The original statement files, kept for the accountant's package (account and the year they cover).
ALTER TABLE attachments ADD COLUMN statement_account TEXT;
ALTER TABLE attachments ADD COLUMN statement_year INTEGER;

CREATE OR REPLACE FUNCTION ledger_closed_guard() RETURNS trigger AS $$
DECLARE
  closed DATE;
BEGIN
  SELECT closed_through INTO closed FROM books WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.book_id ELSE NEW.book_id END;
  -- No close date, or the business itself is being deleted (its row is already gone).
  IF closed IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF (TG_OP = 'INSERT' AND NEW.date <= closed)
     OR (TG_OP = 'DELETE' AND OLD.date <= closed)
     OR (TG_OP = 'UPDATE' AND (OLD.date <= closed OR NEW.date <= closed)
         AND (NEW.date, NEW.amount, NEW.category, NEW.account, NEW.description, NEW.voided, COALESCE(NEW.payee, ''), COALESCE(NEW.check_no, ''))
             IS DISTINCT FROM (OLD.date, OLD.amount, OLD.category, OLD.account, OLD.description, OLD.voided, COALESCE(OLD.payee, ''), COALESCE(OLD.check_no, ''))) THEN
    RAISE EXCEPTION 'Ledger: The books are closed through %. An owner or manager can reopen them on the Reports tab.', to_char(closed, 'FMMonth FMDD, YYYY');
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER transactions_closed BEFORE INSERT OR UPDATE OR DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION ledger_closed_guard();
