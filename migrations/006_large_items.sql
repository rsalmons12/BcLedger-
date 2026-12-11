-- Money going out over $5,000 waits in its own bucket for a look. It counts as an
-- expense meanwhile; "guess" keeps what Ledger (or Claude) would have filed it as.
ALTER TABLE transactions ADD COLUMN guess TEXT;

INSERT INTO categories (book_id, name, kind, tax_line, sort)
SELECT b.id, 'Large items to sort', 'spend', '', COALESCE((SELECT sort FROM categories c WHERE c.book_id = b.id AND c.name = 'Uncategorized'), 99)
FROM books b ON CONFLICT DO NOTHING;

-- What's already there: only things Ledger filed, never your own choices, and not
-- card payments, transfers, or checks / Zelle (those have their own review).
UPDATE transactions t SET guess = t.category, category = 'Large items to sort'
FROM categories c
WHERE c.book_id = t.book_id AND c.name = t.category AND c.kind = 'spend'
  AND t.source NOT IN ('manual', 'rule') AND t.amount < -5000 AND t.check_no IS NULL AND NOT t.voided
  AND t.category NOT IN ('Checks & payments to review', 'Large items to sort');
