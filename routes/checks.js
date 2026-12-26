// Check register: key in a check when it's written; it's filed into a
// category right away and marked cleared when the bank statement shows it.
import { Router } from 'express';
import crypto from 'node:crypto';
import multer from 'multer';
import { checkNumber } from './ledger.js';
import { readTable, mapColumns, sendXLSX } from '../lib/table.js';
import { sendCSV } from './ledger.js';
import { parseDate, parseAmount } from '../lib/parse.js';
import { resolveCategory } from '../lib/categorize.js';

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

  async function fields(req, bookId) { return checkFields(req.body || {}, bookId); }
  async function checkFields(b, bookId, cache = {}) {
    const check_no = String(b.check_no ?? '').replace(/^#/, '').trim().slice(0, 20);
    const payee = String(b.payee ?? '').trim().slice(0, 120);
    const amount = r2(Math.abs(Number(b.amount)));
    const date = String(b.date || '');
    if (!check_no) throw Object.assign(new Error('Enter the check number.'), { status: 400, expose: true });
    if (!payee) throw Object.assign(new Error('Enter who the check is made out to.'), { status: 400, expose: true });
    if (!(amount > 0)) throw Object.assign(new Error('Enter the amount.'), { status: 400, expose: true });
    if (!ISO.test(date)) throw Object.assign(new Error('Enter the check date.'), { status: 400, expose: true });
    const names = cache.names ??= await ledger.categoryNames(bookId);
    let category = (b.category && resolveCategory(b.category, names)) || null, source = 'manual';
    const memo = String(b.memo ?? '').slice(0, 500);
    if (!category) ({ category, source } = ledger.fileIt(payee, -amount, cache.rules ??= await ledger.orderedRules(bookId), names, undefined, { apply: true }));
    // The payee alone says nothing ("City of Springfield")? The memo may ("permit").
    if (category === 'Uncategorized' && memo) ({ category, source } = ledger.fileIt(`${payee} ${memo}`, -amount, cache.rules, names, undefined, { apply: true }));
    return { check_no, payee, amount, date, category, source, memo, account: String(b.account || 'Checking').trim().slice(0, 80) || 'Checking' };
  }
  const describe = f => `Check #${f.check_no} · ${f.payee}`;

  async function duplicate(bookId, f, exceptId = '') {
    const { rows: [d] } = await pool.query(`SELECT id FROM transactions WHERE book_id = $1 AND check_no = $2 AND lower(account) = lower($3) AND NOT voided AND id != $4`,
      [bookId, f.check_no, f.account, exceptId]);
    return !!d;
  }

  r.get(`${B}/checks/export.:fmt`, async (req, res, next) => {
    if (!["csv", "xlsx"].includes(req.params.fmt)) return next();
    const { rows } = await pool.query(`SELECT check_no, date::text, payee, -amount AS amount, category, note AS memo, account,
        CASE WHEN voided THEN 'Void' WHEN cleared_on IS NOT NULL THEN 'Cleared' ELSE 'Outstanding' END AS status, cleared_on::text AS cleared
      FROM transactions WHERE book_id = $1 AND check_no IS NOT NULL ORDER BY date, check_no`, [req.book.id]);
    const cols = [['Check #', 'check_no', 10], ['Date', 'date', 13], ['Pay to', 'payee', 30], ['Amount', 'amount', 14], ['Category', 'category', 24], ['Memo', 'memo', 30],
      ['Account', 'account', 16], ['Status', 'status', 13], ['Cleared', 'cleared', 13]];
    if (req.params.fmt === 'csv') return sendCSV(res, `${req.book.name} check register.csv`, cols.map(c => c[0]), rows.map(r => cols.map(c => (c[1] === 'amount' ? r.amount.toFixed(2) : r[c[1]] ?? ''))));
    await sendXLSX(res, `${req.book.name} check register.xlsx`, [{ name: 'Checks', rows,
      columns: cols.map(([header, key, width]) => ({ header, key, width, money: key === 'amount', date: key === 'date' || key === 'cleared' })) }]);
  });

  // Saves one check. If the bank already showed it, fills in that line instead.
  async function createCheck(bookId, f, userId) {
    if (await duplicate(bookId, f)) return { duplicate: true };
    const { rows: bank } = await pool.query(`SELECT id, date::text, description FROM transactions
      WHERE book_id = $1 AND check_no IS NULL AND amount = $2 AND NOT voided ORDER BY date`, [bookId, -f.amount]);
    const match = bank.find(t => checkNumber(t.description) === f.check_no.replace(/^0+/, ''));
    if (match) {
      await pool.query(`UPDATE transactions SET check_no = $3, payee = $4, description = $5, category = $6, source = $7, cleared_on = date,
          note = CASE WHEN $8 = '' THEN note ELSE $8 END, entered_by = $9 WHERE book_id = $1 AND id = $2`,
        [bookId, match.id, f.check_no, f.payee, describe(f), f.category, f.source === 'auto' ? 'manual' : f.source, f.memo, userId]);
      return { id: match.id, category: f.category, cleared_on: match.date, matched: true };
    }
    const id = 'c' + crypto.randomBytes(9).toString('hex');
    await pool.query(`INSERT INTO transactions (book_id, id, account, date, description, amount, category, source, note, check_no, payee, entered_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [bookId, id, f.account, f.date, describe(f), -f.amount, f.category, f.source, f.memo, f.check_no, f.payee, userId]);
    return { id, category: f.category, matched: false };
  }

  r.post(`${B}/checks`, async (req, res) => {
    const f = await fields(req, req.book.id);
    const out = await createCheck(req.book.id, f, req.user.id);
    if (out.duplicate) return res.status(409).json({ error: `Check #${f.check_no} is already in the register. Void it first if it's being rewritten.` });
    if (f.source === 'manual') await ledger.learnPayee(req.book.id, f.payee, f.category);
    res.json(out);
  });

  // A spreadsheet of checks (check register, bank check list, a list someone typed up).
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 1 } });
  const SPEC = {
    check_no: [/^(check|chk|ck)\s*(#|no\.?|num(ber)?)?$/, /^(#|no\.?|num(ber)?)$/, /check\s*(#|no|num)/, /^ref(erence)?( #| no\.?)?$/],
    date: [/^(check |issue |written )?date$/, /date/],
    payee: [/^payee$/, /pay(able)? to|paid to|payee/, /^(vendor|name|recipient|to)$/, /vendor|name|recipient/],
    amount: [/^amount$/, /amount|total|^sum$/],
    memo: [/^memo$/, /memo|note|purpose|^for$|description/],
    category: [/^category$/, /categor|expense type|^class$|^account$/],
    account: [/bank|^account name$/],
  };
  r.post(`${B}/checks/preview`, upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Choose a file.' });
    const table = await readTable(req.file.buffer, Buffer.from(req.file.originalname, 'latin1').toString('utf8'));
    const found = mapColumns(table, SPEC, ['date', 'payee', 'amount']);
    if (!found) return res.status(400).json({ error: 'Couldn’t find Date, Payee and Amount columns. The first row should name the columns, like: Check #, Date, Payee, Amount, Memo, Category.' });
    const { cols, start, header } = found;
    const cell = (r, k) => (cols[k] >= 0 ? String(r[cols[k]] ?? '').trim() : '');
    const names = await ledger.categoryNames(req.book.id);
    const rows = [];
    for (const r of table.slice(start)) {
      if (!r.some(x => String(x).trim())) continue;
      const row = { check_no: cell(r, 'check_no').replace(/^#/, ''), date: parseDate(cell(r, 'date')) || '', payee: cell(r, 'payee'),
        amount: Math.abs(parseAmount(cell(r, 'amount')) || 0), memo: cell(r, 'memo'), category: cell(r, 'category'), account: cell(r, 'account') };
      if (!row.payee && !row.amount) continue; // totals, blank lines
      row.problem = !row.check_no ? 'No check number' : !row.date ? 'Date not readable' : !row.payee ? 'No payee' : !(row.amount > 0) ? 'No amount' : null;
      row.matchedCategory = row.category ? resolveCategory(row.category, names) : null;
      rows.push(row);
    }
    res.json({ columns: Object.fromEntries(Object.entries(cols).filter(([, i]) => i >= 0).map(([k, i]) => [k, header[i]])), rows: rows.slice(0, 5000) });
  });

  r.post(`${B}/checks/import`, async (req, res) => {
    const bookId = req.book.id, cache = {};
    const out = { added: 0, matched: 0, duplicates: [], failed: [] };
    for (const row of (Array.isArray(req.body?.rows) ? req.body.rows : []).slice(0, 5000)) {
      try {
        const f = await checkFields({ ...row, account: row.account || req.body?.account }, bookId, cache);
        const r = await createCheck(bookId, f, req.user.id);
        if (r.duplicate) out.duplicates.push(f.check_no);
        else r.matched ? out.matched++ : out.added++;
      } catch (e) {
        if (!e.expose) throw e;
        out.failed.push({ check_no: row.check_no, error: e.message });
      }
    }
    res.json(out);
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
