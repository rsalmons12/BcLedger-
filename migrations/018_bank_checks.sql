-- Check-type lines Ledger filed by itself, put where they belong. Anything filed by hand stays.
-- Ordering or printing checks is a bank charge.
UPDATE transactions t SET category = 'Bank fees', guess = NULL
FROM books b
WHERE b.id = t.book_id AND b.kind = 'business' AND t.source = 'auto' AND t.amount < 0
  AND t.category IN ('Uncategorized', 'Checks & payments to review')
  AND (t.description ~* '\m(check|checks|chk)\s+(order|orders|printing|print|charge)\M' OR t.description ~* '\m(deluxe|harland clarke)\M')
  AND EXISTS (SELECT 1 FROM categories c WHERE c.book_id = t.book_id AND c.name = 'Bank fees');

-- A returned (bounced) check is not one of your checks to name: it undoes a deposit.
UPDATE transactions t SET category = 'Uncategorized', guess = NULL
FROM books b
WHERE b.id = t.book_id AND b.kind = 'business' AND t.source = 'auto' AND t.amount < 0
  AND t.category = 'Checks & payments to review' AND t.check_no IS NULL
  AND t.description ~* '\m(returned|return item|chargeback)\M' AND t.description !~* '\mfees?\M';
