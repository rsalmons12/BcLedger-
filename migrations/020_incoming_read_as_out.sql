-- Some statements were read with every line as money out, so deposits and incoming wires
-- showed as spending (a $1,063,370 incoming wire in Large items to sort). Lines whose wording
-- can only mean money in are switched back. Lines filed by hand keep their category; the
-- others are left to sort as money in.
UPDATE transactions t
SET amount = -t.amount,
    category = CASE WHEN t.source IN ('manual', 'final') AND t.category NOT IN ('Large items to sort', 'Checks & payments to review')
                    THEN t.category ELSE 'Uncategorized' END,
    guess = CASE WHEN t.source IN ('manual', 'final') THEN t.guess ELSE NULL END
FROM books b
WHERE b.id = t.book_id AND t.amount < 0 AND NOT t.voided
  AND (t.description ~* '^\s*(deposit|mobile deposit|remote deposit|atm deposit|branch deposit|counter deposit)\s*$'
       OR t.description ~* '\m(wire transfer incoming|incoming wire|wire in|wire from|incoming fedwire)\M')
  AND t.description !~* '\m(returned|return|fee|fees|charge)\M'
  AND EXISTS (SELECT 1 FROM categories c WHERE c.book_id = t.book_id AND c.name = 'Uncategorized');
