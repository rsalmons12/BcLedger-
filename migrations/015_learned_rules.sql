-- Rules learned from one click ("you filed this Home Depot line as Repairs") only
-- suggest from now on: the other lines get the category pre-filled in To review and
-- move only when the owner saves them. Rules set up on purpose (typed in the Rules
-- panel, a contractor's kind of work, the Square transfer rule) keep filing by themselves.
ALTER TABLE rules DROP CONSTRAINT IF EXISTS rules_origin_check;
ALTER TABLE rules ADD CONSTRAINT rules_origin_check CHECK (origin IN ('you', 'learned', 'claude'));

-- Earlier clicks made 'you' rules; there is no telling them from typed ones, so all become
-- suggestions except the Square rule and contractors' rules.
UPDATE rules r SET origin = 'learned'
WHERE r.origin = 'you' AND r.pattern <> 'square inc'
  AND NOT EXISTS (SELECT 1 FROM vendors v WHERE v.book_id = r.book_id AND v.key = r.pattern AND v.listed);
