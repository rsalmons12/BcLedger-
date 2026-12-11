// Transactions, statement imports, rules, categories and budgets for one business.
import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import { tx } from '../lib/db.js';
import { need } from '../lib/access.js';
import { categorizeFor, merchantKey, normalize, resolveCategory, LARGE, LARGE_CAT, accountFromFile } from '../lib/categorize.js';
import { parseCSVText, parseRows, parseOFX, parsePDFLines, xlsxToRows, pdfToLines, guessFlip } from '../lib/parse.js';
import { aiEnabled, extractFromPDF, categorizeWithClaude, decideWriteOffs } from '../lib/ai.js';
import { sendXLSX } from '../lib/table.js';
import { writeOff } from '../lib/writeoff.js';

const SOURCES = ['auto', 'rule', 'claude', 'manual', 'final'];

// "CHECK 1042", "CHK #1042", "Check No. 1042" → "1042"
export function checkNumber(description) {
  const m = String(description).match(/\b(?:check|chk|ck|cheque)\s*(?:no\.?|number|num|#)?\s*#?\s*0*(\d{1,10})\b/i);
  return m ? m[1] : null;
}
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function ledgerRoutes(pool, loadBook) {
  const r = Router();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 100 } });
  const all = async (sql, params) => (await pool.query(sql, params)).rows;
  const B = '/api/b/:bookId';

  const categories = bookId => all('SELECT name, kind, tax_line, budget FROM categories WHERE book_id = $1 ORDER BY sort, name', [bookId]);
  const categoryNames = async bookId => (await categories(bookId)).map(c => c.name);
  const rulesFor = bookId => all('SELECT id, pattern, category, origin, created_at FROM rules WHERE book_id = $1 ORDER BY created_at DESC, id DESC', [bookId]);
  const orderedRules = async bookId => (await rulesFor(bookId)).sort((a, b) => (a.origin === b.origin ? b.pattern.length - a.pattern.length : a.origin === 'you' ? -1 : 1));

  // Your rules first; then anything over $5,000 going out waits for a look (with Ledger's
  // guess kept); then Claude's rules and the built-in keywords.
  // Card payments, transfers, checks and Zelle keep their own buckets.
  const OWN_BUCKET = ['Transfers', 'Credit card payments', 'Checks & payments to review', 'Owner draw'];
  function fileIt(desc, amount, rules, names, account) {
    const n = normalize(desc);
    const rule = rules.find(x => n.includes(x.pattern) && names.includes(x.category));
    if (rule?.origin === 'you') return { category: rule.category, source: 'rule', guess: null };
    const f = rule ? { category: rule.category, source: 'claude' } : { category: categorizeFor(desc, amount, names, account), source: 'auto' };
    if (Number(amount) < -LARGE && names.includes(LARGE_CAT) && !OWN_BUCKET.includes(f.category)) return { category: LARGE_CAT, source: 'auto', guess: f.category };
    return { ...f, guess: null };
  }

  // When someone files a transaction by hand, remember that merchant and file the others like it.
  // Returns the rules made, and how many other transactions moved.
  // Remember a payee typed by hand (a check's "pay to"), so their next Zelle or bank payment files itself.
  async function learnPayee(bookId, payee, category) {
    const key = merchantKey(payee);
    if (['Uncategorized', 'Checks & payments to review', LARGE_CAT].includes(category) || key.length < 3 || /\d/.test(key)) return;
    await pool.query(`INSERT INTO rules (book_id, pattern, category, origin) VALUES ($1, $2, $3, 'you')
      ON CONFLICT (book_id, pattern) DO UPDATE SET category = excluded.category, origin = 'you'`, [bookId, key, category]);
    await refile(bookId);
  }
  r.learnPayee = learnPayee;

  async function learn(bookId, ids, category) {
    if (['Uncategorized', 'Checks & payments to review', LARGE_CAT].includes(category)) return { learned: [], changed: 0 };
    const rows = await all('SELECT description FROM transactions WHERE book_id = $1 AND id = ANY($2::text[])', [bookId, ids]);
    const keys = [...new Set(rows.filter(t => !checkNumber(t.description)).map(t => merchantKey(t.description)))]
      .filter(k => k.length >= 3 && !/\d/.test(k)).slice(0, 200);
    if (!keys.length) return { learned: [], changed: 0 };
    const { rows: made } = await pool.query(`INSERT INTO rules (book_id, pattern, category, origin) SELECT $1, p, $3, 'you' FROM unnest($2::text[]) AS p
      ON CONFLICT (book_id, pattern) DO UPDATE SET category = excluded.category, origin = 'you' RETURNING id, pattern`, [bookId, keys, category]);
    return { learned: made, changed: await refile(bookId) };
  }

  // Re-file everything nobody set by hand. Returns how many changed.
  async function refile(bookId, db = pool) {
    const [rules, names] = await Promise.all([orderedRules(bookId), categoryNames(bookId)]);
    // A closed year stays as it was handed to the accountant.
    const { rows } = await db.query(`SELECT id, account, description, amount, category, source, guess FROM transactions t WHERE book_id = $1 AND source NOT IN ('manual', 'final') AND check_no IS NULL
      AND date > COALESCE((SELECT closed_through FROM books WHERE id = $1), '0001-01-01')`, [bookId]);
    const ids = [], cats = [], srcs = [], guesses = [];
    let moved = 0;
    for (const t of rows) {
      const f = fileIt(t.description, t.amount, rules, names, t.account);
      if (f.category !== t.category || f.source !== t.source || f.guess !== t.guess) {
        ids.push(t.id); cats.push(f.category); srcs.push(f.source); guesses.push(f.guess);
        if (f.category !== t.category) moved++;
      }
    }
    if (ids.length) {
      await db.query(`UPDATE transactions t SET category = v.c, source = v.s, guess = v.g
        FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS v(id, c, s, g) WHERE t.book_id = $1 AND t.id = v.id`, [bookId, ids, cats, srcs, guesses]);
    }
    return moved;
  }
  r.refile = refile;
  r.sortWithClaude = book => sortWithClaude(book);
  r.fileIt = fileIt;
  r.orderedRules = orderedRules;
  r.categoryNames = categoryNames;

  r.get(`${B}/data`, async (req, res) => {
    const id = req.book.id;
    const [cats, rules, imports, transactions, attachments] = await Promise.all([
      categories(id),
      rulesFor(id),
      all(`SELECT i.id, i.filename, i.account, i.added, i.skipped, i.created_at,
             COUNT(t.id)::int AS remaining, MIN(t.date) AS first, MAX(t.date) AS last
           FROM imports i LEFT JOIN transactions t ON t.import_id = i.id AND t.book_id = i.book_id
           WHERE i.book_id = $1 GROUP BY i.id ORDER BY i.id DESC`, [id]),
      all(`SELECT id, account, date, description, amount, category, source, guess, note, import_id, check_no, payee, cleared_on, wo_decision
           FROM transactions WHERE book_id = $1 AND NOT voided ORDER BY date DESC, created_at DESC, id`, [id]),
      all('SELECT transaction_id, COUNT(*)::int n FROM attachments WHERE book_id = $1 AND transaction_id IS NOT NULL GROUP BY transaction_id', [id]),
    ]);
    const files = Object.fromEntries(attachments.map(a => [a.transaction_id, a.n]));
    const catOf = Object.fromEntries(cats.map(c => [c.name, c]));
    for (const t of transactions) { t.files = files[t.id] || 0; t.wo = writeOff(t, catOf[t.category], req.book.kind); delete t.wo_decision; }
    res.json({ ai: aiEnabled(), categories: cats, rules, imports, transactions });
  });

  // Step 1: read statement files and show what was found.
  // Step 1: read statements or any report and show what was found. A person can
  // correct which column is which (mapping) and send the same file again.
  r.post(`${B}/preview`, upload.array('files'), async (req, res) => {
    let mapping = null;
    try { mapping = req.body?.mapping ? JSON.parse(req.body.mapping) : null; } catch { mapping = null; }
    const names = await categoryNames(req.book.id);
    const known = (await all('SELECT DISTINCT account FROM transactions WHERE book_id = $1', [req.book.id])).map(r => r.account);
    const results = [];
    for (const f of req.files || []) {
      const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
      const ext = path.extname(name).toLowerCase();
      // Same account name as one already in the books, whatever its capitals.
      const guess = accountFromFile(path.basename(name, ext));
      const account = known.find(k => k.toLowerCase() === guess.toLowerCase()) || guess;
      try {
        let parsed, method, table = null;
        if (ext === '.pdf' || f.mimetype === 'application/pdf') {
          if (aiEnabled()) {
            try { parsed = { rows: await extractFromPDF(f.buffer, name), hasDebitCredit: true }; method = 'Read by Claude'; }
            catch (e) { console.warn('Claude PDF read failed, falling back to text:', e.message); }
          }
          if (!parsed || !parsed.rows.length) { parsed = parsePDFLines(await pdfToLines(f.buffer)); method = 'Read from PDF text'; }
        } else if (ext === '.xls') {
          throw new Error('Old .xls files can’t be read. Open it in Excel and save as .xlsx or .csv.');
        } else if (ext === '.xlsx' || f.buffer.subarray(0, 2).toString() === 'PK') {
          table = await xlsxToRows(f.buffer); method = 'Excel';
        } else {
          const text = f.buffer.toString('utf8').replace(/^﻿/, '');
          if (/<STMTTRN>|<OFX>/i.test(text)) { parsed = parseOFX(text); method = 'OFX/QFX'; }
          else { table = parseCSVText(text); method = 'CSV'; }
        }
        let columns = null, sample = null, map = null, start = 0;
        if (table) {
          parsed = parseRows(table, mapping || undefined);
          ({ map, start } = parsed);
          const width = Math.max(0, ...table.slice(0, 40).map(x => x.length));
          const header = start > 0 ? table[start - 1] : [];
          columns = Array.from({ length: width }, (_, i) => String(header[i] || '').trim() || `Column ${String.fromCharCode(65 + (i % 26))}`);
          sample = table.slice(start, start + 6).map(x => Array.from({ length: width }, (_, i) => String(x[i] ?? '').slice(0, 60)));
          for (const x of parsed.rows) if (x.category) x.matched = resolveCategory(x.category, names) || null;
        }
        const rows = parsed.rows.filter(x => x.date && Number.isFinite(x.amount) && x.amount !== 0);
        results.push({ name, account, method, rows, flip: guessFlip(rows, parsed.hasDebitCredit), columns, sample, map, start, rowCount: table ? table.length : null,
          error: rows.length ? null : table ? 'Ledger couldn’t tell which columns are the date and amount. Pick them below.' : 'No transactions found in this file.' });
      } catch (e) {
        console.error(e);
        results.push({ name, account, rows: [], flip: false, error: e.message?.includes('.xls') ? e.message : 'Could not read this file.' });
      }
    }
    res.json({ files: results });
  });

  async function insertRows(c, bookId, importId, account, rows, rules, names) {
    const seen = new Map(), cols = { id: [], date: [], description: [], amount: [], category: [], source: [], guess: [] };
    // Checks keyed in the register that the bank hasn't shown yet.
    const { rows: open } = await c.query(
      'SELECT id, check_no, amount FROM transactions WHERE book_id = $1 AND check_no IS NOT NULL AND cleared_on IS NULL AND NOT voided', [bookId]);
    const outstanding = new Map(open.map(t => [`${t.check_no.replace(/^0+/, '')}|${t.amount.toFixed(2)}`, t.id]));
    const { rows: [bk] } = await c.query('SELECT closed_through::text AS closed FROM books WHERE id = $1', [bookId]);
    let cleared = 0, locked = 0;
    for (const x of rows.slice(0, 20000)) {
      const amount = Math.round(x.amount * 100) / 100;
      const date = String(x.date).slice(0, 10);
      if (!ISO.test(date) || !Number.isFinite(amount) || !amount) continue;
      const description = String(x.description || '').slice(0, 300) || '(no description)';
      if (bk.closed && date <= bk.closed) { locked++; continue; } // that year is closed
      const no = checkNumber(description);
      const key = no && `${no}|${amount.toFixed(2)}`;
      if (key && outstanding.has(key)) {
        // Already in the books from the register: just mark it cleared.
        await c.query('UPDATE transactions SET cleared_on = $3 WHERE book_id = $1 AND id = $2', [bookId, outstanding.get(key), date]);
        outstanding.delete(key);
        cleared++;
        continue;
      }
      const base = `${account.toLowerCase()}|${date}|${amount.toFixed(2)}|${normalize(description)}`;
      const n = (seen.get(base) || 0) + 1; // two identical coffees on one day are both real
      seen.set(base, n);
      const given = x.category && resolveCategory(x.category, names);
      const f = given ? { category: given, source: 'manual' } : fileIt(description, amount, rules, names, account);
      cols.id.push(crypto.createHash('sha1').update(`${base}#${n}`).digest('hex').slice(0, 20));
      cols.date.push(date); cols.description.push(description); cols.amount.push(amount);
      cols.category.push(f.category); cols.source.push(f.source); cols.guess.push(f.guess || null);
    }
    if (!cols.id.length) return { added: 0, total: 0, ids: [], cleared, locked };
    const ins = await c.query(
      `INSERT INTO transactions (book_id, id, import_id, account, date, description, amount, category, source, guess)
       SELECT $1, v.id, $2, $3, v.d, v.descr, v.amt, v.cat, v.src, v.g
       FROM unnest($4::text[], $5::date[], $6::text[], $7::numeric[], $8::text[], $9::text[], $10::text[]) AS v(id, d, descr, amt, cat, src, g)
       ON CONFLICT (book_id, id) DO NOTHING RETURNING id`,
      [bookId, importId, account, cols.id, cols.date, cols.description, cols.amount, cols.category, cols.source, cols.guess]);
    return { added: ins.rowCount, total: cols.id.length, ids: ins.rows.map(x => x.id), cleared, locked };
  }

  // Step 2: save checked rows. Duplicates (same account, date, amount, description) are skipped.
  r.post(`${B}/import`, async (req, res) => {
    const bookId = req.book.id;
    const files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 40) : [];
    const [rules, names] = await Promise.all([orderedRules(bookId), categoryNames(bookId)]);
    const summary = await tx(pool, async c => {
      const out = [];
      for (const f of files) {
        const account = String(f.account || f.name || 'Account').trim().slice(0, 80) || 'Account';
        const { rows: [imp] } = await c.query('INSERT INTO imports (book_id, filename, account, uploaded_by) VALUES ($1, $2, $3, $4) RETURNING id',
          [bookId, String(f.name || 'statement').slice(0, 200), account, req.user.id]);
        const rows = (Array.isArray(f.rows) ? f.rows : []).map(x => ({ ...x, amount: f.flip ? -x.amount : x.amount }));
        const { added, total, cleared, locked } = await insertRows(c, bookId, imp.id, account, rows, rules, names);
        if (added || cleared) await c.query('UPDATE imports SET added = $1, skipped = $2 WHERE id = $3', [added, total - added, imp.id]);
        else await c.query('DELETE FROM imports WHERE id = $1', [imp.id]);
        out.push({ name: f.name, account, added, skipped: total - added, cleared, locked, importId: added ? imp.id : null });
      }
      return out;
    });
    // Whatever the rules and keywords couldn't place, Claude sorts right away.
    let claude = null;
    if (aiEnabled() && summary.some(s => s.added)) claude = await sortWithClaude(req.book).catch(e => { console.error(e); return { error: true }; });
    res.json({ summary, claude });
  });

  // Cash and anything not on a statement.
  r.post(`${B}/transactions`, async (req, res) => {
    const bookId = req.book.id;
    const { date, description, account, category, note } = req.body || {};
    const amount = Number(req.body?.amount);
    if (!ISO.test(String(date))) return res.status(400).json({ error: 'Pick a date.' });
    if (!Number.isFinite(amount) || !amount) return res.status(400).json({ error: 'Enter an amount (negative for money out).' });
    if (!String(description || '').trim()) return res.status(400).json({ error: 'Add a description.' });
    const [rules, names] = await Promise.all([orderedRules(bookId), categoryNames(bookId)]);
    const id = 'm' + crypto.randomBytes(9).toString('hex');
    const f = category && names.includes(category) ? { category, source: 'manual' } : fileIt(description, amount, rules, names);
    await pool.query(`INSERT INTO transactions (book_id, id, account, date, description, amount, category, source, note)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [bookId, id, String(account || 'Cash').slice(0, 80), date, String(description).slice(0, 300), Math.round(amount * 100) / 100, f.category, f.source, String(note || '').slice(0, 500)]);
    res.json({ ok: true, id, category: f.category });
  });

  r.patch(`${B}/transactions/:id`, async (req, res) => {
    const bookId = req.book.id;
    const { category, note } = req.body || {};
    let taught = { learned: [], changed: 0 };
    if (category !== undefined) {
      if (!(await categoryNames(bookId)).includes(category)) return res.status(400).json({ error: 'Unknown category' });
      await pool.query("UPDATE transactions SET category = $1, source = 'manual' WHERE book_id = $2 AND id = $3", [category, bookId, req.params.id]);
      if (req.body.learn !== false) taught = await learn(bookId, [req.params.id], category);
    }
    if (note !== undefined) await pool.query('UPDATE transactions SET note = $1 WHERE book_id = $2 AND id = $3', [String(note).slice(0, 500), bookId, req.params.id]);
    res.json({ ok: true, ...taught });
  });

  r.post(`${B}/transactions/bulk`, async (req, res) => {
    const bookId = req.book.id;
    const { category, remove, confirm } = req.body || {};
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 20000) : null;
    if (!ids) return res.status(400).json({ error: 'ids required' });
    let taught = { learned: [], changed: 0 };
    if (remove) await pool.query('DELETE FROM transactions WHERE book_id = $1 AND id = ANY($2::text[])', [bookId, ids]);
    else if (confirm) {
      // "Looks right": keep the categories Ledger or Claude picked, and lock them in.
      await pool.query("UPDATE transactions SET source = 'manual' WHERE book_id = $1 AND id = ANY($2::text[])", [bookId, ids]);
    } else {
      if (!(await categoryNames(bookId)).includes(category)) return res.status(400).json({ error: 'Unknown category' });
      await pool.query("UPDATE transactions SET category = $1, source = 'manual' WHERE book_id = $2 AND id = ANY($3::text[])", [category, bookId, ids]);
      if (req.body.learn !== false) taught = await learn(bookId, ids, category);
    }
    res.json({ ok: true, ...taught });
  });

  // Put back transactions exactly as they were (Undo).
  r.post(`${B}/transactions/restore`, async (req, res) => {
    const bookId = req.book.id;
    const cats = new Set(await categoryNames(bookId));
    const ownImports = new Set((await all('SELECT id FROM imports WHERE book_id = $1', [bookId])).map(x => x.id));
    const rows = (Array.isArray(req.body?.rows) ? req.body.rows : []).slice(0, 20000).filter(x => ISO.test(String(x.date)) && Number.isFinite(x.amount));
    if (rows.length) {
      await pool.query(
        `INSERT INTO transactions (book_id, id, import_id, account, date, description, amount, category, source, note)
         SELECT $1, v.id, v.imp, v.acct, v.d, v.descr, v.amt, v.cat, v.src, v.note
         FROM unnest($2::text[], $3::int[], $4::text[], $5::date[], $6::text[], $7::numeric[], $8::text[], $9::text[], $10::text[])
           AS v(id, imp, acct, d, descr, amt, cat, src, note)
         ON CONFLICT (book_id, id) DO UPDATE SET category = excluded.category, source = excluded.source, note = excluded.note`,
        [bookId, rows.map(x => String(x.id).slice(0, 40)), rows.map(x => (ownImports.has(x.import_id) ? x.import_id : null)),
          rows.map(x => String(x.account || '').slice(0, 80)), rows.map(x => x.date), rows.map(x => String(x.description || '').slice(0, 300)),
          rows.map(x => x.amount), rows.map(x => (cats.has(x.category) ? x.category : 'Uncategorized')),
          rows.map(x => (SOURCES.includes(x.source) ? x.source : 'auto')), rows.map(x => String(x.note || '').slice(0, 500))]);
    }
    res.json({ ok: true });
  });

  r.delete(`${B}/imports/:id`, async (req, res) => {
    await pool.query('DELETE FROM imports WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, req.book.id]);
    res.json({ ok: true });
  });

  // Rules: day-to-day work, so bookkeepers can make them.
  r.post(`${B}/rules`, async (req, res) => {
    const bookId = req.book.id;
    const pattern = normalize(req.body?.pattern).slice(0, 100);
    const { category } = req.body || {};
    if (pattern.length < 2) return res.status(400).json({ error: 'Enter at least two letters to match.' });
    if (!(await categoryNames(bookId)).includes(category)) return res.status(400).json({ error: 'Unknown category' });
    await pool.query(`INSERT INTO rules (book_id, pattern, category, origin) VALUES ($1, $2, $3, 'you')
      ON CONFLICT (book_id, pattern) DO UPDATE SET category = excluded.category, origin = 'you'`, [bookId, pattern, category]);
    res.json({ ok: true, pattern, changed: await refile(bookId) });
  });

  r.delete(`${B}/rules/:id`, async (req, res) => {
    await pool.query('DELETE FROM rules WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, req.book.id]);
    res.json({ ok: true, changed: await refile(req.book.id) });
  });

  // What Ledger would file this as (used while typing a check's payee).
  r.get(`${B}/suggest-category`, async (req, res) => {
    const [rules, names] = await Promise.all([orderedRules(req.book.id), categoryNames(req.book.id)]);
    res.json(fileIt(String(req.query.description || ''), Number(req.query.amount) || -1, rules, names));
  });

  r.get(`${B}/suggest-rule`, (req, res) => res.json({ pattern: merchantKey(String(req.query.description || '')) }));

  // Categories and budgets: settings-level.
  r.post(`${B}/categories`, need('settings'), async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 40);
    const kind = ['spend', 'income', 'transfer'].includes(req.body?.kind) ? req.body.kind : 'spend';
    if (!name) return res.status(400).json({ error: 'Name required' });
    await pool.query(`INSERT INTO categories (book_id, name, kind, tax_line, sort)
      SELECT $1, $2, $3, $4, COALESCE(MAX(sort), 0) + 1 FROM categories WHERE book_id = $1 ON CONFLICT DO NOTHING`,
      [req.book.id, name, kind, String(req.body?.tax_line || '').slice(0, 80)]);
    res.json({ ok: true });
  });

  r.patch(`${B}/categories/:name`, need('settings'), async (req, res) => {
    const { budget, tax_line } = req.body || {};
    if (budget !== undefined) {
      const v = budget === null || budget === '' ? null : Math.abs(Number(budget));
      if (v !== null && !Number.isFinite(v)) return res.status(400).json({ error: 'Budget must be a number.' });
      await pool.query('UPDATE categories SET budget = $3 WHERE book_id = $1 AND name = $2', [req.book.id, req.params.name, v]);
    }
    if (tax_line !== undefined) await pool.query('UPDATE categories SET tax_line = $3 WHERE book_id = $1 AND name = $2', [req.book.id, req.params.name, String(tax_line).slice(0, 80)]);
    res.json({ ok: true });
  });

  r.delete(`${B}/categories/:name`, need('settings'), async (req, res) => {
    const bookId = req.book.id, name = req.params.name;
    if (['Uncategorized', 'Transfers'].includes(name)) return res.status(400).json({ error: 'That one is built in.' });
    await tx(pool, async c => {
      await c.query("UPDATE transactions SET category = 'Uncategorized', source = 'auto' WHERE book_id = $1 AND category = $2", [bookId, name]);
      await c.query('DELETE FROM rules WHERE book_id = $1 AND category = $2', [bookId, name]);
      await c.query('DELETE FROM categories WHERE book_id = $1 AND name = $2', [bookId, name]);
    });
    res.json({ ok: true, changed: await refile(bookId) });
  });

  // Ask Claude to sort what's still Uncategorized; remember its answers as rules.
  r.post(`${B}/ai/sort`, async (req, res) => {
    if (!aiEnabled()) return res.status(400).json({ error: 'Claude is not set up on this server.' });
    try { res.json(await sortWithClaude(req.book)); }
    catch (e) { console.error(e); return res.status(502).json({ error: 'Claude request failed. Try again in a minute.' }); }
  });

  async function sortWithClaude(book) {
    const bookId = book.id;
    const todo = await all(`SELECT id, description, amount FROM transactions WHERE book_id = $1 AND source NOT IN ('manual', 'final') AND NOT voided
      AND (category = 'Uncategorized' OR (category = '${LARGE_CAT}' AND COALESCE(guess, 'Uncategorized') = 'Uncategorized'))`, [bookId]);
    const byKey = new Map();
    for (const t of todo) {
      const k = merchantKey(t.description);
      if (!byKey.has(k)) byKey.set(k, { key: k, description: t.description, amount: t.amount });
    }
    const uniq = [...byKey.values()].slice(0, 600);
    if (!uniq.length) return { sorted: 0, rules: 0 };
    const names = (await categoryNames(bookId)).filter(c => c !== 'Checks & payments to review' && c !== LARGE_CAT);
    const cats = await categorizeWithClaude(uniq, names, book.kind);
    const keep = uniq.map((u, i) => [u.key, cats[i]]).filter(([k, c]) => c && k.length >= 3);
    const ins = keep.length ? await pool.query(
      `INSERT INTO rules (book_id, pattern, category, origin) SELECT $1, p, c, 'claude'
       FROM unnest($2::text[], $3::text[]) AS v(p, c) ON CONFLICT DO NOTHING`, [bookId, keep.map(k => k[0]), keep.map(k => k[1])]) : { rowCount: 0 };
    await refile(bookId);
    const { rows: [{ n }] } = await pool.query("SELECT COUNT(*)::int n FROM transactions WHERE book_id = $1 AND category = 'Uncategorized'", [bookId]);
    return { sorted: Math.max(0, todo.length - n), rules: ins.rowCount };
  }

  // All transactions, then one sheet per month (newest 36), each with its write-off hint.
  r.get(`${B}/export.xlsx`, async (req, res) => {
    const [rows, cats] = await Promise.all([
      all(`SELECT date::text, description, amount, category, guess, account, note, check_no, payee, wo_decision FROM transactions
        WHERE book_id = $1 AND NOT voided ORDER BY date, created_at`, [req.book.id]),
      categories(req.book.id),
    ]);
    const catOf = Object.fromEntries(cats.map(c => [c.name, c]));
    for (const t of rows) {
      t.month = t.date.slice(0, 7);
      const w = writeOff(t, catOf[t.category], req.book.kind);
      t.wo = w?.label || ''; t.why = w?.why || '';
    }
    const columns = [{ header: 'Date', key: 'date', date: true, width: 13 }, { header: 'Month', key: 'month', width: 9 }, { header: 'Description', key: 'description', width: 42 },
      { header: 'Amount', key: 'amount', money: true }, { header: 'Category', key: 'category', width: 24 }, { header: 'Write-off?', key: 'wo', width: 17 },
      { header: 'Why', key: 'why', width: 50 }, { header: 'Account', key: 'account', width: 20 }, { header: 'Check #', key: 'check_no', width: 10 }, { header: 'Note', key: 'note', width: 30 }].filter(c => req.book.kind !== 'personal' || !['wo', 'why'].includes(c.key));
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const months = [...new Set(rows.map(t => t.month))].slice(-36);
    const sheet = (name, list) => {
      const out = req.book.kind === 'personal' ? columns.filter(c => c.key !== 'wo' && c.key !== 'why') : columns;
      const inn = list.filter(t => t.amount > 0 && catOf[t.category]?.kind === 'income').reduce((s, t) => s + Number(t.amount), 0);
      const spent = list.filter(t => (catOf[t.category]?.kind || 'spend') === 'spend').reduce((s, t) => s - Number(t.amount), 0);
      return { name, columns: out, rows: [...list, {}, { description: 'Money in (income)', amount: Math.round(inn * 100) / 100, _bold: true },
        { description: 'Money out (expenses)', amount: -Math.round(spent * 100) / 100, _bold: true }] };
    };
    await sendXLSX(res, `${req.book.name} transactions.xlsx`, [
      { name: 'All transactions', columns, rows },
      ...months.map(m => sheet(`${m} ${MON[+m.slice(5) - 1]}`, rows.filter(t => t.month === m))),
    ]);
  });

  // "Is this a write-off?" in Claude's words, for one transaction.
  // Claude decides this one and the answer is saved.
  r.post(`${B}/ai/writeoff`, async (req, res) => {
    if (!aiEnabled()) return res.status(400).json({ error: 'Claude is not set up on this server.' });
    const id = String(req.body?.id || '');
    const [t] = await all('SELECT id, date::text, description, payee, amount, category, guess, note, account FROM transactions WHERE book_id = $1 AND id = $2', [req.book.id, id]);
    if (!t) return res.status(404).json({ error: 'Transaction not found.' });
    const cats = await categories(req.book.id);
    const first = writeOff(t, cats.find(c => c.name === t.category), req.book.kind);
    let d;
    try { [d] = await decideWriteOffs([{ ...t, why: first?.why || '' }], { name: req.book.legal_name || req.book.name }); }
    catch (e) { console.error(e); return res.status(502).json({ error: 'Claude request failed. Try again in a minute.' }); }
    if (!d) return res.status(502).json({ error: "Claude didn't answer. Try again in a minute." });
    await pool.query('UPDATE transactions SET wo_decision = $3 WHERE book_id = $1 AND id = $2', [req.book.id, id, JSON.stringify(d)]);
    res.json({ wo: writeOff({ ...t, wo_decision: d }, cats.find(c => c.name === t.category), req.book.kind) });
  });

  r.get(`${B}/export.csv`, async (req, res) => {
    const rows = await all('SELECT date, description, amount, category, account, note FROM transactions WHERE book_id = $1 AND NOT voided ORDER BY date DESC, created_at DESC', [req.book.id]);
    sendCSV(res, `${req.book.name}-transactions.csv`, ['Date', 'Description', 'Amount', 'Category', 'Account', 'Note'],
      rows.map(t => [t.date, t.description, t.amount.toFixed(2), t.category, t.account, t.note]));
  });

  return r;
}

// Cells starting with = + - @ run as formulas in spreadsheet apps; prefix them.
export function sendCSV(res, filename, header, rows) {
  const esc = v => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s) && !/^-?\d/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^\w .-]+/g, '_')}"`);
  res.send([header, ...rows].map(r => r.map(esc).join(',')).join('\n'));
}
