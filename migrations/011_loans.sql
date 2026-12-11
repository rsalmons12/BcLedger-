-- Money lent to someone else, and money borrowed: neither income nor an expense.
INSERT INTO categories (book_id, name, kind, tax_line, sort)
SELECT b.id, x.name, 'transfer', '', COALESCE((SELECT sort FROM categories c WHERE c.book_id = b.id AND c.name = 'Owner draw'), 90)
FROM books b CROSS JOIN (VALUES ('Loans to others'), ('Loans received')) AS x(name)
WHERE b.kind = 'business'
ON CONFLICT DO NOTHING;
