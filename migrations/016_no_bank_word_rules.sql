-- A category picked on a line with only bank wording ("DEBIT", "DEBIT POS AP, AUT ... DDA")
-- taught a rule like "debit" or "aut dda", which then suggested that category for almost
-- every line. Such lines no longer teach anything; take out the rules they taught.
DELETE FROM rules
WHERE origin IN ('learned', 'you')
  AND pattern ~ '^((debit|deposit|deposits|credit|card|pos|aut|dda|ap|purchase|purch|pur|dbcrd|ref|ccd|des|indn|cb|paymt|payment|pmt|visa|withdrawal|transfer|online|ach|electronic|mobile|atm|w)( |$))+$';

-- And the suggestions they left, where no remaining learned rule matches the line.
UPDATE transactions t SET guess = NULL
WHERE t.guess IS NOT NULL AND t.category <> 'Large items to sort' AND t.source NOT IN ('manual', 'final')
  AND NOT EXISTS (SELECT 1 FROM rules r WHERE r.book_id = t.book_id AND r.origin = 'learned'
    AND position(r.pattern IN trim(regexp_replace(lower(t.description), '[^a-z0-9&]+', ' ', 'g'))) > 0);
