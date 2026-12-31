-- Buying property or equipment, and deposits or escrow: neither is an everyday expense.
INSERT INTO categories (book_id, name, kind, tax_line, sort)
SELECT b.id, x.name, 'transfer', '', COALESCE((SELECT sort FROM categories c WHERE c.book_id = b.id AND c.name = 'Owner draw'), 90)
FROM books b CROSS JOIN (VALUES ('Property & equipment purchases'), ('Deposits & escrow')) AS x(name)
WHERE b.kind = 'business'
ON CONFLICT DO NOTHING;
