// Why a statement doesn't add up. The statement says its balance changed by some amount; the
// lines Ledger read from it add up to something else. The gap is usually one of:
// a line read the wrong way round (money in read as money out: off by twice its amount),
// a line counted that doesn't belong (off by exactly its amount), or a line that's missing.
const r2 = n => Math.round(n * 100) / 100;
const near = (a, b) => Math.abs(a - b) < 0.005;

// Card accounts: the statement's balance is what you owe, so it goes up when you spend.
export const isCard = account => /\b(card|visa|amex|american express|master ?card|discover|credit)\b/i.test(String(account || ''));

export function diagnose(check, lines, { card = false } = {}) {
  if (!check || check.ok) return null;
  // A bank statement's balance moves the way the lines do; a card statement's the other way.
  // (Guessing the direction from the numbers can "fix" a statement by switching the wrong line.)
  const s = card ? -1 : 1;
  const gap = r2(check.change - s * check.read);          // what Ledger's lines are short by
  const out = { gap, off: Math.abs(gap), flip: [], extra: [], missing: s * gap };
  // One line the wrong way round: switching it moves the total by twice its amount.
  out.flip = lines.filter(t => near(s * t.amount, -gap / 2)).slice(0, 3).map(t => [t]);
  // Two lines the wrong way round.
  if (!out.flip.length && lines.length <= 400) {
    const want = -gap / 2, seen = new Map();
    for (const t of lines) {
      const other = seen.get(r2(want - s * t.amount).toFixed(2));
      if (other) { out.flip.push([other, t]); if (out.flip.length >= 2) break; }
      seen.set(r2(s * t.amount).toFixed(2), t);
    }
  }
  // A line that is exactly the gap: likely counted twice or not on this statement.
  out.extra = lines.filter(t => near(s * t.amount, -gap)).slice(0, 3);
  return out;
}

// What a line's own wording says about its direction: 'in', 'out', or null when it doesn't
// clearly say. Only strong words count: this bank prints a bare "DEBIT" even on money received.
const IN_WORDS = /\b(incoming|deposit|deposited|credit|refund|ref|reversal|zelle from|transfer from|wire from|payment received|interest paid)\b/;
const OUT_WORDS = /\b(outgoing|purchase|purch|withdrawal|pmt|paymt|payment to|zelle to|transfer to|wire to|check \d+|fee|bill pay)\b/;
export function wordingSays(description) {
  const d = String(description || '').toLowerCase().replace(/credit card/g, ' ').replace(/[^a-z0-9 ]+/g, ' ');
  const i = IN_WORDS.test(d), o = OUT_WORDS.test(d);
  return i && !o ? 'in' : o && !i ? 'out' : null;
}

// A line safe to switch without asking: the statement adds up exactly once it is switched,
// it is the only line that does that, and its own wording says the other direction too.
export function sureFlip(check, lines, opts) {
  const d = diagnose(check, lines, opts);
  if (!d || d.flip.length !== 1 || d.flip[0].length !== 1) return null;
  const t = d.flip[0][0], says = wordingSays(t.description);
  return (says === 'in' && t.amount < 0) || (says === 'out' && t.amount > 0) ? t : null;
}
