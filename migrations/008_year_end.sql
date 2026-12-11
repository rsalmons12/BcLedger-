-- Finishing a year with Claude.
-- 'final': a category Claude picked when asked to finish the year. Like 'manual',
-- re-filing never changes it; it shows as "by Claude".
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_source_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_source_check CHECK (source IN ('auto', 'rule', 'claude', 'manual', 'final'));

-- The answer to "is this a write-off?" once it's decided, by Claude or by the owner:
-- {"k": "yes" | "half" | "part" | "no", "share": 0..1, "by": "claude" | "you", "why": "..."}
ALTER TABLE transactions ADD COLUMN wo_decision JSONB;

-- A decision in a closed year can't change either.
CREATE OR REPLACE FUNCTION ledger_closed_guard() RETURNS trigger AS $$
DECLARE
  closed DATE;
BEGIN
  SELECT closed_through INTO closed FROM books WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.book_id ELSE NEW.book_id END;
  IF closed IS NULL THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF (TG_OP = 'INSERT' AND NEW.date <= closed)
     OR (TG_OP = 'DELETE' AND OLD.date <= closed)
     OR (TG_OP = 'UPDATE' AND (OLD.date <= closed OR NEW.date <= closed)
         AND (NEW.date, NEW.amount, NEW.category, NEW.account, NEW.description, NEW.voided, COALESCE(NEW.payee, ''), COALESCE(NEW.check_no, ''), NEW.wo_decision)
             IS DISTINCT FROM (OLD.date, OLD.amount, OLD.category, OLD.account, OLD.description, OLD.voided, COALESCE(OLD.payee, ''), COALESCE(OLD.check_no, ''), OLD.wo_decision)) THEN
    RAISE EXCEPTION 'Ledger: The books are closed through %. An owner or manager can reopen them on the Year-end tab.', to_char(closed, 'FMMonth FMDD, YYYY');
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$ LANGUAGE plpgsql;
