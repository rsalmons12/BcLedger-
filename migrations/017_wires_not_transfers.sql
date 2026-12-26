-- Wire lines were filed as Transfers (money between your own accounts), so a $125,000 wire to
-- a seller never showed in To review or in spending. Wire fees went there too. Put the ones
-- Ledger filed by itself where they belong; anything filed by hand stays as it is.
-- Business books: fees → Bank fees; wires → Large items to sort (over $5,000 out) or Uncategorized.
UPDATE transactions t SET category = 'Bank fees', guess = NULL
FROM books b
WHERE b.id = t.book_id AND b.kind = 'business' AND t.source = 'auto' AND t.category = 'Transfers'
  AND t.description ~* '\m(wire|wires|wired|fedwire|swift)\M' AND t.description ~* '\mfees?\M'
  AND EXISTS (SELECT 1 FROM categories c WHERE c.book_id = t.book_id AND c.name = 'Bank fees');

UPDATE transactions t SET category = CASE WHEN t.amount < -5000 AND EXISTS (SELECT 1 FROM categories c WHERE c.book_id = t.book_id AND c.name = 'Large items to sort')
    THEN 'Large items to sort' ELSE 'Uncategorized' END, guess = NULL
FROM books b
WHERE b.id = t.book_id AND b.kind = 'business' AND t.source = 'auto' AND t.category = 'Transfers'
  AND t.description ~* '\m(wire|wires|wired|fedwire|swift)\M' AND t.description !~* '\mfees?\M';

-- Personal books: fees → Fees & interest; wires out → Uncategorized; wires in → Income.
UPDATE transactions t SET category = CASE WHEN t.description ~* '\mfees?\M' THEN 'Fees & interest' WHEN t.amount > 0 THEN 'Income' ELSE 'Uncategorized' END
FROM books b
WHERE b.id = t.book_id AND b.kind <> 'business' AND t.source = 'auto' AND t.category = 'Transfers'
  AND t.description ~* '\m(wire|wires|wired|fedwire|swift)\M'
  AND EXISTS (SELECT 1 FROM categories c WHERE c.book_id = t.book_id
    AND c.name = CASE WHEN t.description ~* '\mfees?\M' THEN 'Fees & interest' WHEN t.amount > 0 THEN 'Income' ELSE 'Uncategorized' END);
