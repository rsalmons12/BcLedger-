-- Gifts to churches, charities and non-profits: not a Schedule C expense, kept apart for the CPA.
INSERT INTO categories (book_id, name, kind, tax_line, sort)
SELECT b.id, 'Charitable donations', 'transfer', '', COALESCE((SELECT sort FROM categories c WHERE c.book_id = b.id AND c.name = 'Owner draw'), 90)
FROM books b WHERE b.kind = 'business'
ON CONFLICT DO NOTHING;

-- Donations Ledger had filed as something else (never your own choices).
UPDATE transactions t SET category = 'Charitable donations'
FROM books b
WHERE b.id = t.book_id AND b.kind = 'business' AND t.amount < 0 AND t.source NOT IN ('manual', 'final')
  AND t.category IN ('Uncategorized', 'Other expenses')
  AND t.description ~* '\m(donations?|donate|charity|charitable|church|parish|ministry|ministries|tithes?|synagogue|mosque|united way|salvation army|habitat for humanity|st jude|unicef|catholic charities|food bank|red cross)\M';
