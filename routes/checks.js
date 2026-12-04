// Check register: key in a check when it's written; it's filed into a
// category right away and marked cleared when the bank statement shows it.
import { Router } from 'express';
import crypto from 'node:crypto';
import { checkNumber } from './ledger.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const r2 = n => Math.round(n * 100) / 100;

export function checksRoutes(pool, ledger) {
  const r = Router();
  const B = '/api/b/:bookId';
  const COLS = `t.id, t.check_no, t.payee, t.date::text, t.amount::float, t.account, t.category, t.source, t.note, t.cleared_on::text, t.voided,
    t.description, u.email AS entered_by, (SELECT COUNT(*)::int FROM attachments a WHERE a.book_id = t.book_id AND a.transaction_id = t.id) AS files`;

  r.get(`${B}/checks`, async (req, res) => {
    const bookId = req.book.id;
    const { rows: checks } = await pool.query(`SELECT ${COLS} FROM transactions t LEFT JOIN users u ON u.id = t.entered_by
      WHERE t.book_id = $1 AND t.check_no IS NOT NULL ORDER BY t.date DESC, (CASE WHEN t.check_no ~ '^\\d+$' THEN t.check_no::bigint END) DESC NULLS LAST, t.id`, [bookId]);
    // Checks the bank shows that nobody has keyed in (no payee yet).
    const { rows: bank } = await pool.query(`SELECT t.id, t.date::text, t.amount::float, t.account, t.description, t.category FROM transactions t
      WHERE t.book_id = $1 AND t.check_no IS NULL AND t.amount < 0 AND NOT t.voided
        AND t.description ~* '\\m(check|chk|ck|cheque)\\M' ORDER BY t.date DESC LIMIT 200`, [bookId]);
    const unentered = bank.map(t => ({ ...t, check_no: checkNumber(t.description) })).filter(t => t.check_no);
    const nums = [...checks, ...unentered].map(c => Number(c.check_no)).filter(n => Number.isFinite(n) && n < 1e9);
    const live = checks.filter(c => !c.voided);
    res.json({
      checks, unentered,
      nextNumber: nums.length ? String(Math.max(...nums) + 1) : '',
      outstanding: { count: live.filter(c => !c.cleared_on).length, total: r2(-live.filter(c => !c.cleared_on).reduce((s, c) => s + c.amount, 0)) },
      accounts: [...new Set(live.map(c => c.account))],
    });
  });

  async function fields(req, bookId) {
    const b = req.body || {};
    const check_no = String(b.check_no ?? '').replace(/^#/, '').trim().slice(0, 20);
    const payee = String(b.payee ?? '').trim().slice(0, 120);
    const amount = r2(Math.abs(Number(b.amount)));
    const date = String(b.date || '');
    if (!check_no) throw Object.assign(new Error('Enter the check number.'), { status: 400, expose: true });
    if (!payee) throw Object.assign(new Error('Enter who the check is made out to.'), { status: 400, expose: true });
    if (!(amount > 0)) throw Object.assign(new Error('Enter the amount.'), { status: 400, expose: true });
    if (!ISO.test(date)) throw Object.assign(new Error('Enter the check date.'), { status: 400, expose: true });
    const names = await ledger.categoryNames(bookId);
    let category = names.includes(b.category) ? b.category : null, source = 'manual';
    if (!category) ({ category, source } = ledger.fileIt(payee, -amount, await ledger.orderedRules(bookId), names));
    return { check_no, payee, amount, date, category, source, memo: String(b.memo ?? '').slice(0, 500), account: String(b.account || 'Checking').trim().slice(0, 80) || 'Checking' };
  }
  const describe = f => `Check #${f.check_no} · ${f.payee}`;

  async function duplicate(bookId, f, exceptId = '') {
    const { rows: [d] } = await pool.query(`SELECT id FROM transactions WHERE book_id = $1 AND check_no = $2 AND lower(account) = lower($3) AND NOT voided AND id != $4`,
      [bookId, f.check_no, f.account, exceptId]);
    return !!d;
  }

  r.post(`${B}/checks`, async (req, res) => {
    const bookId = req.book.id;
    const f = await fields(req, bookId);
    if (await duplicate(bookId, f)) return res.status(409).json({ error: `Check #${f.check_no} is already in the register. Void it first if it's being rewritten.` });
    // Already on an imported statement? Fill in that line instead of adding a second one.
    const { rows: bank } = await pool.query(`SELECT id, date::text, description FROM transactions
      WHERE book_id = $1 AND check_no IS NULL AND amount = $2 AND NOT voided ORDER BY date`, [bookId, -f.amount]);
    const match = bank.find(t => checkNumber(t.description) === f.check_no.replace(/^0+/, ''));
    if (match) {
      await pool.query(`UPDATE transactions SET check_no = $3, payee = $4, description = $5, category = $6, source = $7, cleared_on = date,
          note = CASE WHEN $8 = '' THEN note ELSE $8 END, entered_by = $9 WHERE book_id = $1 AND id = $2`,
        [bookId, match.id, f.check_no, f.payee, describe(f), f.category, f.source === 'auto' ? 'manual' : f.source, f.memo, req.user.id]);
      return res.json({ id: match.id, category: f.category, cleared_on: match.date, matched: true });
    }
    const id = 'c' + crypto.randomBytes(9).toString('hex');
    await pool.query(`INSERT INTO transactions (book_id, id, account, date, description, amount, category, source, note, check_no, payee, entered_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [bookId, id, f.account, f.date, describe(f), -f.amount, f.category, f.source, f.memo, f.check_no, f.payee, req.user.id]);
    res.json({ id, category: f.category, matched: false });
  });

  r.patch(`${B}/checks/:id`, async (req, res) => {
    const bookId = req.book.id, id = String(req.params.id);
    const { rows: [t] } = await pool.query('SELECT id, cleared_on, voided FROM transactions WHERE book_id = $1 AND id = $2 AND check_no IS NOT NULL', [bookId, id]);
    if (!t) return res.status(404).json({ error: 'Check not found.' });
    if (t.voided) return res.status(400).json({ error: 'This check is void.' });
    const f = await fields(req, bookId);
    if (await duplicate(bookId, f, id)) return res.status(409).json({ error: `Check #${f.check_no} is already in the register.` });
    // Once the bank has shown it, the amount and date come from the bank.
    await pool.query(`UPDATE transactions SET check_no = $3, payee = $4, description = $5, category = $6, source = $7, note = $8, account = $9
        ${t.cleared_on ? '' : ', amount = $10, date = $11'} WHERE book_id = $1 AND id = $2`,
      [bookId, id, f.check_no, f.payee, describe(f), f.category, f.source === 'auto' ? 'auto' : 'manual', f.memo, f.account, ...(t.cleared_on ? [] : [-f.amount, f.date])]);
    res.json({ ok: true });
  });

  // Void keeps the number on record but takes it out of every total.
  r.post(`${B}/checks/:id/void`, async (req, res) => {
    const { rowCount } = await pool.query(`UPDATE transactions SET voided = $3 WHERE book_id = $1 AND id = $2 AND check_no IS NOT NULL AND (cleared_on IS NULL OR $3 = false)`,
      [req.book.id, String(req.params.id), req.body?.voided !== false]);
    if (!rowCount) return res.status(400).json({ error: "A check the bank has already paid can't be voided." });
    res.json({ ok: true });
  });

  r.post(`${B}/checks/:id/cleared`, async (req, res) => {
    const date = ISO.test(String(req.body?.date)) ? req.body.date : null;
    await pool.query('UPDATE transactions SET cleared_on = $3 WHERE book_id = $1 AND id = $2 AND check_no IS NOT NULL', [req.book.id, String(req.params.id), date]);
    res.json({ ok: true });
  });

  return r;
}
