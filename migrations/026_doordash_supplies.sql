-- DoorDash orders are Supplies in business books. Move DoorDash spending that Ledger filed by itself
-- (as Meals or still unsorted); anything the owner filed by hand stays where it is.
UPDATE transactions t SET category = 'Supplies', guess = NULL
FROM books b
WHERE b.id = t.book_id AND b.kind = 'business' AND t.source IN ('auto', 'claude') AND t.amount < 0
  AND t.category IN ('Meals', 'Uncategorized')
  AND t.description ~* '(doordash|door dash)'
  AND EXISTS (SELECT 1 FROM categories c WHERE c.book_id = t.book_id AND c.name = 'Supplies');
