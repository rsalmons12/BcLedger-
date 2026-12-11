-- Two buckets that hold things for a quick look instead of "Uncategorized":
-- bank checks nobody has named yet, and payments to credit cards (money moving
-- between your own accounts, so not an expense).
INSERT INTO categories (book_id, name, kind, tax_line, sort)
SELECT b.id, 'Credit card payments', 'transfer', '', COALESCE((SELECT sort FROM categories c WHERE c.book_id = b.id AND c.name = 'Transfers'), 90)
FROM books b ON CONFLICT DO NOTHING;

INSERT INTO categories (book_id, name, kind, tax_line, sort)
SELECT b.id, 'Checks & payments to review', 'spend', '', COALESCE((SELECT sort FROM categories c WHERE c.book_id = b.id AND c.name = 'Uncategorized'), 99)
FROM books b ON CONFLICT DO NOTHING;

-- Move what's already there (only things Ledger filed, never your own choices).
UPDATE transactions SET category = 'Checks & payments to review'
WHERE source <> 'manual' AND category = 'Uncategorized' AND check_no IS NULL AND amount < 0
  AND description ~* '\m(check|chk|ck|cheque)\M\s*(no\.?|number|num|#)?\s*#?\s*\d';

UPDATE transactions SET category = 'Credit card payments'
WHERE source <> 'manual' AND category IN ('Transfers', 'Uncategorized')
  AND description ~* '(amex|american express|capital one|capitalone|citi ?card|discover (card|bank|e ?pay)|barclay|synchrony|card ?services|cardmember|credit ?card|crd ?pmt|card ?pmt|payment thank you|thank you payment|payment received)';

-- In business books, Zelle / Cash App / Venmo / PayPal money going out is usually paying
-- someone (an expense, maybe a 1099); money coming in is usually a customer.
UPDATE transactions t SET category = 'Checks & payments to review'
FROM books b WHERE b.id = t.book_id AND b.kind = 'business'
  AND t.source <> 'manual' AND t.category IN ('Transfers', 'Uncategorized') AND t.amount < 0 AND t.check_no IS NULL
  AND t.description ~* '\m(zelle|cash ?app|sq ?cash|square cash|venmo|paypal)\M'
  AND t.account !~* '\m(card|visa|amex|american express|mastercard|master card|discover|credit)\M';

UPDATE transactions t SET category = 'Sales'
FROM books b WHERE b.id = t.book_id AND b.kind = 'business'
  AND t.source <> 'manual' AND t.category IN ('Transfers', 'Uncategorized') AND t.amount > 0
  AND t.description ~* '\m(zelle|cash ?app|sq ?cash|square cash|venmo|paypal)\M'
  AND t.account !~* '\m(card|visa|amex|american express|mastercard|master card|discover|credit)\M'
  AND EXISTS (SELECT 1 FROM categories c WHERE c.book_id = t.book_id AND c.name = 'Sales');
