// Transactions, statement imports, rules, categories and budgets for one business.
import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import { tx } from '../lib/db.js';
import { need } from '../lib/access.js';
import { categorizeFor, merchantKey, namesSomeone, paymentKey, normalize, notOwnCheck, resolveCategory, LARGE, LARGE_CAT, accountFromFile, unclearAccount } from '../lib/categorize.js';
import { parseCSVText, parseRows, parseOFX, parsePDFLines, xlsxToRows, pdfToLines, guessFlip, balanceCheck, statementInfo } from '../lib/parse.js';
import { runningJobs, asJob, jobNote } from '../lib/jobs.js';
import { aiEnabled, aiProblem, extractFromPDF, categorizeWithClaude, decideWriteOffs } from '../lib/ai.js';
import { sendXLSX } from '../lib/table.js';
import { writeOff } from '../lib/writeoff.js';

const SOURCES = ['auto', 'rule', 'claude', 'manual', 'final'];

// "CHECK 1042", "CHK #1042", "Check No. 1042" → "1042"
// Read the period and account number of every kept PDF statement that hasn't been read for
// them yet (statements uploaded before Ledger looked for them). Each is read once.
export async function fillStatementInfo(pool, bookId) {
  const { rows: todo } = await pool.query(`SELECT i.id, i.filename, i.account FROM imports i WHERE i.book_id = $1 AND NOT i.info_read ORDER BY i.id LIMIT 60`, [bookId]);
  for (const imp of todo) {
    let info = { from: null, to: null, last4: null };
    if (/\.pdf$/i.test(imp.filename)) {
      const { rows: [file] } = await pool.query('SELECT data FROM attachments WHERE book_id = $1 AND lower(statement_account) = lower($2) AND filename = $3 ORDER BY id DESC LIMIT 1', [bookId, imp.account, imp.filename]);
      if (file) info = statementInfo(await pdfToLines(file.data).catch(() => []));
    }
    await pool.query('UPDATE imports SET period_from = COALESCE(period_from, $2), period_to = COALESCE(period_to, $3), acct_last4 = COALESCE(acct_last4, $4), info_read = true WHERE id = $1',
      [imp.id, info.from, info.to, info.last4]);
  }
}

export function checkNumber(description) {
  if (notOwnCheck(description)) return null; // a cashier's check, money order or returned item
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
  // Rules you set up first, then ones learned from your clicks, then Claude's; longest match first within each.
  const RANK = { you: 0, learned: 1, claude: 2 };
  const orderedRules = async bookId => (await rulesFor(bookId)).sort((a, b) => (a.origin === b.origin ? b.pattern.length - a.pattern.length : RANK[a.origin] - RANK[b.origin]));

  // Your rules first; then anything over $5,000 going out waits for a look (with Ledger's
  // guess kept); then Claude's rules and the built-in keywords.
  // Card payments, transfers, checks and Zelle keep their own buckets.
  const OWN_BUCKET = ['Transfers', 'Credit card payments', 'Checks & payments to review', 'Owner draw', 'Loans to others', 'Loans received', 'Charitable donations', 'Property & equipment purchases', 'Deposits & escrow'];
  // Rules the owner set up on purpose (origin 'you') file by themselves. A rule learned from
  // one click (origin 'learned') only suggests: the line stays where Ledger would put it on its
  // own, with the owner's category pre-filled in To review, and nothing moves until they click.
  // apply: the owner is saving this very transaction (naming a check, adding cash), so a learned
  // rule is used outright.
  function fileIt(desc, amount, rules, names, account, { apply = false } = {}) {
    const n = normalize(desc);
    const set = rules.find(x => x.origin === 'you' && n.includes(x.pattern) && names.includes(x.category));
    if (set) return { category: set.category, source: 'rule', guess: null };
    const mine = rules.find(x => x.origin === 'learned' && n.includes(x.pattern) && names.includes(x.category));
    if (mine && apply) return { category: mine.category, source: 'rule', guess: null };
    const rule = rules.find(x => x.origin === 'claude' && n.includes(x.pattern) && names.includes(x.category));
    const f = rule ? { category: rule.category, source: 'claude' } : { category: categorizeFor(desc, amount, names, account), source: 'auto' };
    const big = Number(amount) < -LARGE && names.includes(LARGE_CAT);
    if (mine) {
      if (f.category === mine.category && !big) return { category: mine.category, source: 'rule', guess: null }; // Ledger agrees anyway
      return { category: big ? LARGE_CAT : f.category, source: 'auto', guess: mine.category };
    }
    if (big && !OWN_BUCKET.includes(f.category)) return { category: LARGE_CAT, source: 'auto', guess: f.category };
    return { ...f, guess: null };
  }

  // When someone files a transaction by hand, remember that merchant and file the others like it.
  // Returns the rules made, and how many other transactions moved.
  // Remember a payee typed by hand (a check's "pay to"), so their next Zelle or bank payment files itself.
  async function learnPayee(bookId, payee, category, origin = 'learned') {
    const key = merchantKey(payee);
    if (['Uncategorized', 'Checks & payments to review', LARGE_CAT].includes(category) || key.length < 3 || /\d/.test(key)) return;
    await pool.query(`INSERT INTO rules (book_id, pattern, category, origin) VALUES ($1, $2, $3, $4)
      ON CONFLICT (book_id, pattern) DO UPDATE SET category = excluded.category,
        origin = CASE WHEN rules.origin = 'you' OR excluded.origin = 'you' THEN 'you' ELSE excluded.origin END`, [bookId, key, category, origin]);
    await refile(bookId);
  }
  r.learnPayee = learnPayee;

  // A picture of a check said who it was made out to: put that on the bank line.
  // Only when nobody has typed a payee yet; a category picked by hand stays.
  async function nameCheck(bookId, txId, payee, memo) {
    payee = String(payee || '').trim().slice(0, 120);
    if (!payee || !txId) return null;
    const [t] = await all('SELECT id, description, amount::float AS amount, account, category, source, payee, check_no FROM transactions WHERE book_id = $1 AND id = $2', [bookId, txId]);
    if (!t || t.payee || !(t.amount < 0)) return null;
    const no = t.check_no || checkNumber(t.description);
    if (!no) return null;
    let category = t.category, source = t.source;
    if (!['manual', 'final'].includes(t.source)) {
      const [rules, names] = await Promise.all([orderedRules(bookId), categoryNames(bookId)]);
      let f = fileIt(payee, t.amount, rules, names, t.account, { apply: true });
      if (f.category === 'Uncategorized' && memo) f = fileIt(`${payee} ${memo}`, t.amount, rules, names, t.account, { apply: true });
      if (f.category !== 'Uncategorized') ({ category, source } = f);
    }
    await pool.query('UPDATE transactions SET payee = $3, check_no = $4, category = $5, source = $6, cleared_on = COALESCE(cleared_on, date) WHERE book_id = $1 AND id = $2', [bookId, t.id, payee, no, category, source]);
    return { payee, category };
  }
  r.nameCheck = nameCheck;

  async function learn(bookId, ids, category) {
    if (['Uncategorized', 'Checks & payments to review', LARGE_CAT].includes(category)) return { learned: [], changed: 0 };
    const rows = await all('SELECT description FROM transactions WHERE book_id = $1 AND id = ANY($2::text[])', [bookId, ids]);
    // A line with only bank wording ("DEBIT", "DEPOSIT") names no one, so it teaches nothing.
    const keys = [...new Set(rows.filter(t => !checkNumber(t.description) && namesSomeone(t.description)).map(t => merchantKey(t.description)))]
      .filter(k => k.length >= 3 && !/\d/.test(k)).slice(0, 200);
    if (!keys.length) return { learned: [], changed: 0 };
    const { rows: made } = await pool.query(`INSERT INTO rules (book_id, pattern, category, origin) SELECT $1, p, $3, 'learned' FROM unnest($2::text[]) AS p
      ON CONFLICT (book_id, pattern) DO UPDATE SET category = excluded.category,
        origin = CASE WHEN rules.origin = 'you' THEN 'you' ELSE 'learned' END RETURNING id, pattern`, [bookId, keys, category]);
    const changed = await refile(bookId);
    // The others from the same place now have the owner's category pre-filled, waiting for a click.
    const { rows: [{ n }] } = await pool.query(`SELECT COUNT(*)::int n FROM transactions WHERE book_id = $1 AND guess = $2 AND category <> guess
      AND source NOT IN ('manual', 'final') AND NOT voided`, [bookId, category]);
    return { learned: made, changed, suggested: n };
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
      // Already filed by one of the owner's rules before rules became suggestions: leave it.
      if (t.source === 'rule' && f.guess === t.category) continue;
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
      all(`SELECT i.id, i.filename, i.account, i.added, i.skipped, i.created_at, i.stated, i.read_net::float AS read_net,
             i.period_from::text AS period_from, i.period_to::text AS period_to, i.acct_last4,
             COUNT(t.id)::int AS remaining, MIN(t.date) AS first, MAX(t.date) AS last, COALESCE(SUM(t.amount), 0)::float AS net
           FROM imports i LEFT JOIN transactions t ON t.import_id = i.id AND t.book_id = i.book_id
           WHERE i.book_id = $1 GROUP BY i.id ORDER BY i.id DESC`, [id]),
      all(`SELECT id, account, date, description, amount, category, source, guess, note, import_id, check_no, payee, cleared_on, wo_decision
           FROM transactions WHERE book_id = $1 AND NOT voided ORDER BY date DESC, created_at DESC, id`, [id]),
      all('SELECT transaction_id, COUNT(*)::int n FROM attachments WHERE book_id = $1 AND transaction_id IS NOT NULL GROUP BY transaction_id', [id]),
    ]);
    const contractors = await all('SELECT key, name, category, w9 FROM vendors WHERE book_id = $1 AND listed ORDER BY lower(name)', [id]);
    const files = Object.fromEntries(attachments.map(a => [a.transaction_id, a.n]));
    // Lines skipped as already in the books belong to another statement, so use what was read then.
    for (const i of imports) { i.check = balanceCheck(i.stated, i.skipped && i.read_net !== null ? i.read_net : i.net); delete i.stated; delete i.read_net; delete i.net; }
    const catOf = Object.fromEntries(cats.map(c => [c.name, c]));
    for (const t of transactions) { const who = t.amount < 0 && paymentKey(t.description); if (who) t.who = who; t.files = files[t.id] || 0; t.wo = writeOff(t, catOf[t.category], req.book.kind); delete t.wo_decision; }
    res.json({ ai: aiEnabled(), aiProblem: aiProblem(), jobs: runningJobs(req.book.id), categories: cats, rules, imports, transactions, contractors });
  });

  // Step 1: read statement files and show what was found.
  // Step 1: read statements or any report and show what was found. A person can
  // correct which column is which (mapping) and send the same file again.
  // Reading statements with Claude can take minutes: it runs as a background job once the files are in.
  r.post(`${B}/preview`, upload.array('files'), asJob, async (req, res) => {
    let mapping = null;
    try { mapping = req.body?.mapping ? JSON.parse(req.body.mapping) : null; } catch { mapping = null; }
    const names = await categoryNames(req.book.id);
    const known = (await all('SELECT DISTINCT account FROM transactions WHERE book_id = $1', [req.book.id])).map(r => r.account);
    // Accounts already in the books by the last 4 digits their statements show.
    const byLast4 = new Map();
    for (const x of await all(`SELECT account, acct_last4 FROM imports WHERE book_id = $1 AND acct_last4 IS NOT NULL ORDER BY id`, [req.book.id]))
      if (!unclearAccount(x.account) && !byLast4.has(x.acct_last4)) byLast4.set(x.acct_last4, x.account);
    const results = [];
    for (const f of req.files || []) {
      const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
      const ext = path.extname(name).toLowerCase();
      // Same account name as one already in the books, whatever its capitals.
      const guess = accountFromFile(path.basename(name, ext));
      let account = known.find(k => k.toLowerCase() === guess.toLowerCase()) || guess;
      try {
        let parsed, method, table = null, pdfText = null, info = null;
        if (ext === '.pdf' || f.mimetype === 'application/pdf') {
          ({ parsed, method } = await readPDF(f.buffer, name));
          const lines = await pdfToLines(f.buffer).catch(() => []);
          if (!parsed.rows.length) pdfText = lines;
          info = statementInfo(lines);
          // The statement names its account: use the one already in the books, or "Account ending 1234".
          if (info.last4 && (unclearAccount(account) || account === 'Bank account' || !known.some(k => k.toLowerCase() === account.toLowerCase())))
            account = byLast4.get(info.last4) || (unclearAccount(account) || account === 'Bank account' ? `Account ending ${info.last4}` : account);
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
        const net = rows.reduce((a, x) => a + x.amount, 0);
        // A statement for a month with no activity: nothing to add, but its month is covered.
        const quiet = !rows.length && !!info?.from && (!parsed?.stated || Math.abs(parsed.stated.end - parsed.stated.begin) < 0.005);
        results.push({ name, account, info, quiet, method, rows, stated: parsed.stated || null, check: balanceCheck(parsed.stated, net), flip: guessFlip(rows, parsed.hasDebitCredit), columns, sample, map, start, rowCount: table ? table.length : null,
          error: rows.length || quiet ? null : table ? 'Ledger couldn’t tell which columns are the date and amount. Pick them below.'
            : pdfText && pdfText.join('').replace(/\s/g, '').length < 200
              ? `This PDF is a picture (a scan), with no text in it. ${aiEnabled() ? 'Claude couldn’t read it either: try a clearer copy, or download the statement from your bank’s website again.' : 'Ledger needs Claude to read scanned statements: connect Claude on Render (ANTHROPIC_API_KEY), or download a CSV or a new PDF from your bank’s website.'}`
              : pdfText ? `Ledger couldn’t find the transactions in this statement’s layout.${aiEnabled() ? '' : ' Connecting Claude on Render (ANTHROPIC_API_KEY) fixes this for any layout; or download a CSV from your bank’s website.'}` : 'No transactions found in this file.',
          textSample: rows.length || !pdfText ? null : pdfText.filter(l => /\d/.test(l)).slice(0, 40).map(l => l.slice(0, 140)) });
      } catch (e) {
        console.error(e);
        results.push({ name, account, rows: [], flip: false, error: e.message?.includes('.xls') ? e.message : 'Could not read this file.' });
      }
    }
    res.json({ files: results });
  });

  // A PDF statement: Claude reads it when connected, otherwise its text is parsed.
  async function readPDF(buffer, name) {
    if (aiEnabled()) {
      try {
        const x = await extractFromPDF(buffer, name);
        if (x.rows.length) return { parsed: { rows: x.rows, hasDebitCredit: true, stated: x.stated }, method: 'Read by Claude' };
      } catch (e) { console.warn('Claude PDF read failed, falling back to text:', e.message); }
    }
    return { parsed: parsePDFLines(await pdfToLines(buffer)), method: 'Read from PDF text' };
  }

  async function insertRows(c, bookId, importId, account, rows, rules, names) {
    const seen = new Map(), cols = { id: [], date: [], description: [], amount: [], category: [], source: [], guess: [], payee: [], check_no: [] };
    // Checks keyed in the register that the bank hasn't shown yet.
    const { rows: open } = await c.query(
      'SELECT id, check_no, amount FROM transactions WHERE book_id = $1 AND check_no IS NOT NULL AND cleared_on IS NULL AND NOT voided', [bookId]);
    const outstanding = new Map(open.map(t => [`${t.check_no.replace(/^0+/, '')}|${t.amount.toFixed(2)}`, t.id]));
    const { rows: [bk] } = await c.query('SELECT closed_through::text AS closed FROM books WHERE id = $1', [bookId]);
    // What this account already holds, so a statement read twice adds nothing.
    const { rows: have } = await c.query('SELECT date::text AS date, amount::float AS amount, description FROM transactions WHERE book_id = $1 AND lower(account) = lower($2)', [bookId, account]);
    const already = new Map();
    for (const t of have) { const k = `${t.date}|${t.amount.toFixed(2)}|${normalize(t.description)}`; already.set(k, (already.get(k) || 0) + 1); }
    let cleared = 0, locked = 0, dupes = 0;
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
      if (n <= (already.get(`${date}|${amount.toFixed(2)}|${normalize(description)}`) || 0)) { dupes++; continue; }
      const given = x.category && resolveCategory(x.category, names);
      // A check whose picture showed who it was made out to.
      const payee = no && amount < 0 && String(x.payee || '').trim() ? String(x.payee).trim().slice(0, 120) : null;
      let f = given ? { category: given, source: 'manual' } : null;
      if (!f && payee) { f = fileIt(payee, amount, rules, names, account); if (f.category === 'Uncategorized' && !f.guess) f = null; }
      f ||= fileIt(description, amount, rules, names, account);
      cols.id.push(crypto.createHash('sha1').update(`${base}#${n}`).digest('hex').slice(0, 20));
      cols.date.push(date); cols.description.push(description); cols.amount.push(amount);
      cols.category.push(f.category); cols.source.push(f.source); cols.guess.push(f.guess || null);
      cols.payee.push(payee); cols.check_no.push(payee && no ? no : null);
    }
    if (!cols.id.length) return { added: 0, total: dupes, ids: [], cleared, locked };
    const ins = await c.query(
      `INSERT INTO transactions (book_id, id, import_id, account, date, description, amount, category, source, guess, payee, check_no, cleared_on)
       SELECT $1, v.id, $2, $3, v.d, v.descr, v.amt, v.cat, v.src, v.g, COALESCE(v.p, ''), v.n, CASE WHEN v.n IS NULL THEN NULL ELSE v.d END
       FROM unnest($4::text[], $5::date[], $6::text[], $7::numeric[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[]) AS v(id, d, descr, amt, cat, src, g, p, n)
       ON CONFLICT (book_id, id) DO NOTHING RETURNING id`,
      [bookId, importId, account, cols.id, cols.date, cols.description, cols.amount, cols.category, cols.source, cols.guess, cols.payee, cols.check_no]);
    return { added: ins.rowCount, total: cols.id.length + dupes, ids: ins.rows.map(x => x.id), cleared, locked };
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
        const stated = f.stated && Number.isFinite(+f.stated.begin) && Number.isFinite(+f.stated.end) ? { begin: +f.stated.begin, end: +f.stated.end } : null;
        const readNet = Math.round(rows.reduce((a, x) => a + (Number(x.amount) || 0), 0) * 100) / 100;
        const okDate = d => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? d : null);
        const info = f.info || {};
        await c.query('UPDATE imports SET period_from = $2, period_to = $3, acct_last4 = $4, info_read = true WHERE id = $1',
          [imp.id, okDate(info.from), okDate(info.to), /^\d{4}$/.test(String(info.last4 || '')) ? info.last4 : null]);
        const quiet = !!f.quiet && !!okDate(info.from);
        if (added || cleared || quiet) await c.query('UPDATE imports SET added = $1, skipped = $2, stated = $4, read_net = $5 WHERE id = $3', [added, total - added, imp.id, stated, readNet]);
        else await c.query('DELETE FROM imports WHERE id = $1', [imp.id]);
        out.push({ name: f.name, account, added, skipped: total - added, cleared, locked, importId: added || quiet ? imp.id : null });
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
    const f = category && names.includes(category) ? { category, source: 'manual' } : fileIt(description, amount, rules, names, undefined, { apply: true });
    await pool.query(`INSERT INTO transactions (book_id, id, account, date, description, amount, category, source, note)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [bookId, id, String(account || 'Cash').slice(0, 80), date, String(description).slice(0, 300), Math.round(amount * 100) / 100, f.category, f.source, String(note || '').slice(0, 500)]);
    res.json({ ok: true, id, category: f.category });
  });

  r.patch(`${B}/transactions/:id`, async (req, res) => {
    const bookId = req.book.id;
    const { category, note } = req.body || {};
    let taught = { learned: [], changed: 0 };
    // The statement was read the wrong way round for this line: money in shown as out, or out as in.
    if (req.body?.flip) {
      const [t] = await all('SELECT description, amount::float, account, source FROM transactions WHERE book_id = $1 AND id = $2', [bookId, req.params.id]);
      if (!t) return res.status(404).json({ error: 'Not found' });
      const amount = -t.amount;
      let f = { category: undefined };
      if (!['manual', 'final'].includes(t.source)) f = fileIt(t.description, amount, await orderedRules(bookId), await categoryNames(bookId), t.account);
      await pool.query(`UPDATE transactions SET amount = $3, category = COALESCE($4, category), source = COALESCE($5, source), guess = $6 WHERE book_id = $1 AND id = $2`,
        [bookId, req.params.id, amount, f.category ?? null, f.category ? f.source : null, f.category ? f.guess ?? null : null]);
      if (category === undefined && note === undefined) return res.json({ ok: true, amount, category: f.category });
    }
    // Who a Zelle, Cash App or other payment went to (for the 1099 list).
    if (req.body?.payee !== undefined) {
      const payee = String(req.body.payee || '').trim().slice(0, 120);
      await pool.query('UPDATE transactions SET payee = $3 WHERE book_id = $1 AND id = $2', [bookId, req.params.id, payee]);
      if (payee && category) await learnPayee(bookId, payee, category);
    }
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

  // "Fix my books": re-read the statements Ledger kept, split checks run together on one
  // line, drop balance lines and the same lines imported into two accounts. Returns what
  // was removed and added, so the page can undo it.
  const FULL = `SELECT id, import_id, account, date::text AS date, description, amount::float AS amount, category, source, note
    FROM transactions WHERE book_id = $1 AND NOT voided`;
  const keyOf = t => `${String(t.date).slice(0, 10)}|${Number(t.amount).toFixed(2)}|${normalize(t.description)}`;
  const noWords = d => !/[a-z]{2,}/i.test(String(d).replace(/\b(check|chk)\b/gi, '')) && !/^(check|chk)\s*#?\s*\d+$/i.test(String(d).trim());
  const unclear = a => !/[a-z]/i.test(a) || accountFromFile(a) === 'Bank account' && a !== 'Bank account';

  // Fix my books: read kept PDF statements again (with Claude when it's on), split checks run
  // together, drop balance lines and lines imported twice. Also run by "Let Claude do it".
  async function repairBooks(bookId) {
    const [rules, names] = await Promise.all([orderedRules(bookId), categoryNames(bookId)]);
    const [bk] = await all('SELECT closed_through::text AS closed FROM books WHERE id = $1', [bookId]);
    const open = t => !bk.closed || t.date > bk.closed;
    const removed = [], added = [];
    const out = { reread: 0, split: 0, junk: 0, dups: 0, notReread: 0 };
    const drop = async (c, rows) => {
      if (!rows.length) return;
      await c.query('DELETE FROM transactions WHERE book_id = $1 AND id = ANY($2::text[])', [bookId, rows.map(t => t.id)]);
      removed.push(...rows);
    };

    // 1. Statements whose PDF was kept: read them again with today's reader.
    // Claude reads up to 4 statements at once (one at a time took a minute or two each); the
    // readings are then applied one by one, in order, exactly as before.
    const imports = await all('SELECT id, filename, account, stated FROM imports WHERE book_id = $1 ORDER BY id', [bookId]);
    const pdfs = imports.filter(i => /\.pdf$/i.test(i.filename));
    const readings = new Map();
    let next = 0, done = 0;
    if (pdfs.length) jobNote(bookId, `Reading statement 1 of ${pdfs.length}`);
    await Promise.all(Array.from({ length: Math.min(4, pdfs.length) }, async () => {
      while (next < pdfs.length) {
        const imp = pdfs[next++];
        const [file] = await all('SELECT data FROM attachments WHERE book_id = $1 AND lower(statement_account) = lower($2) AND filename = $3 ORDER BY id DESC LIMIT 1', [bookId, imp.account, imp.filename]);
        if (!file) readings.set(imp.id, 'no file');
        else try { readings.set(imp.id, (await readPDF(file.data, imp.filename)).parsed); } catch (e) { console.error(e); }
        jobNote(bookId, `Read ${++done} of ${pdfs.length} statements`);
      }
    }));
    if (pdfs.length) jobNote(bookId, 'Checking the readings against each statement');
    for (const imp of pdfs) {
      const parsed = readings.get(imp.id);
      if (parsed === 'no file') { out.notReread++; continue; }
      if (!parsed) continue;
      let rows = (parsed.rows || []).filter(x => x.date && Number.isFinite(x.amount) && x.amount).map(x => ({ ...x, date: String(x.date).slice(0, 10) }));
      if (!rows.length) continue;
      const old = await all(FULL + ' AND import_id = $2', [bookId, imp.id]);
      // Use the same signs as when it was imported (card statements are often flipped).
      const oldKeys = new Set(old.map(keyOf));
      const score = sign => rows.filter(x => oldKeys.has(keyOf({ ...x, amount: sign * x.amount }))).length;
      const sign = old.length ? (score(-1) > score(1) ? -1 : 1) : (guessFlip(rows, parsed.hasDebitCredit) ? -1 : 1);
      rows = rows.map(x => ({ ...x, amount: Math.round(sign * x.amount * 100) / 100 }));
      // Keep every old line the new reading also has (with its category, payee and notes);
      // match on date and amount when the wording differs.
      const left = [...old], fresh = [];
      const take = test => { const i = left.findIndex(test); if (i < 0) return false; left.splice(i, 1); return true; };
      const unmatched = rows.filter(x => !take(t => keyOf(t) === keyOf(x)));
      for (const x of unmatched) if (!take(t => t.date === x.date && t.amount.toFixed(2) === x.amount.toFixed(2))) fresh.push(x);
      const gone = left.filter(open);
      const net = list => list.reduce((a, t) => a + t.amount, 0);
      const stated = parsed.stated || imp.stated;
      const before = balanceCheck(stated, net(old)), after = balanceCheck(stated, net(rows));
      // Only replace what's in the books with a reading that is provably no worse: it balances
      // against the statement, or comes strictly closer than the old lines did.
      const better = after ? after.ok || !before || after.off < before.off : old.some(t => noWords(t.description));
      if (!better || (!gone.length && !fresh.length)) {
        if (parsed.stated) await pool.query('UPDATE imports SET stated = $2 WHERE id = $1', [imp.id, parsed.stated]);
        continue;
      }
      await tx(pool, async c => {
        await drop(c, gone);
        const r2 = await insertRows(c, bookId, imp.id, imp.account, fresh, rules, names);
        added.push(...r2.ids);
        await c.query('UPDATE imports SET stated = $2, read_net = $3 WHERE id = $1', [imp.id, stated, Math.round(net(rows) * 100) / 100]);
      });
      out.reread++;
    }

    // 2. Lines with no words left over from earlier readings.
    let txs = await all(FULL, [bookId]);
    await tx(pool, async c => {
      for (const t of txs.filter(t => open(t) && noWords(t.description))) {
        if (/^\d{2,7}\*?$/.test(t.description.trim())) { // a bare check number
          await c.query('UPDATE transactions SET description = $3 WHERE book_id = $1 AND id = $2', [bookId, t.id, `CHECK ${t.description.trim().replace(/\*$/, '')}`]);
          out.split++;
          continue;
        }
        const [y, m, d] = t.date.split('-');
        const split = parsePDFLines([`${m}/${d}/${y} ${t.description} ${t.amount.toFixed(2)}`]).rows;
        if (split.length > 1 && split.every(x => /^CHECK \d+$/.test(x.description))) {
          await drop(c, [t]);
          const r2 = await insertRows(c, bookId, t.import_id, t.account, split, rules, names);
          added.push(...r2.ids);
          out.split++;
        } else { await drop(c, [t]); out.junk++; }
      }
    });

    // 3. The same line in two accounts: keep one copy.
    txs = await all(FULL, [bookId]);
    const sums = await all('SELECT i.id, i.stated, i.skipped, i.read_net::float AS read_net, COALESCE(SUM(t.amount), 0)::float AS net FROM imports i LEFT JOIN transactions t ON t.import_id = i.id AND t.book_id = i.book_id WHERE i.book_id = $1 GROUP BY i.id', [bookId]);
    const okImp = new Set(sums.filter(i => balanceCheck(i.stated, i.skipped && i.read_net !== null ? i.read_net : i.net)?.ok).map(i => i.id));
    const per = {};
    for (const t of txs) per[t.account] = (per[t.account] || 0) + 1;
    const groups = new Map();
    for (const t of txs) { const k = keyOf(t); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
    const copies = [];
    for (const list of groups.values()) {
      const accts = [...new Set(list.map(t => t.account))];
      if (accts.length < 2) continue;
      // Keep the copy from a statement that adds up, then a real account name over one made
      // from a file name, then the account with more lines.
      const rank = t => [okImp.has(t.import_id) ? 0 : 1, unclear(t.account) ? 1 : 0, -per[t.account]];
      const cmp = (a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.account.localeCompare(b.account); };
      const keep = [...list].sort(cmp)[0].account;
      copies.push(...list.filter(t => t.account !== keep && open(t)));
    }
    await tx(pool, c => drop(c, copies));
    out.dups = copies.length;

    const accounts = Object.entries(per).filter(([a]) => unclear(a)).map(([name]) => ({ name, n: txs.filter(t => t.account === name && !copies.includes(t)).length })).filter(a => a.n);
    return { ...out, unclear: accounts, removed, added };
  }
  r.repair = repairBooks;
  r.post(`${B}/repair`, async (req, res) => res.json(await repairBooks(req.book.id)));

  // Rename an account (or fold it into another one). Lines already in the other account are not doubled.
  r.post(`${B}/accounts/rename`, async (req, res) => {
    const bookId = req.book.id;
    const from = String(req.body?.from || '').trim(), to = String(req.body?.to || '').trim().slice(0, 80);
    if (!from || !to) return res.status(400).json({ error: 'Type the account name.' });
    if (from === to) return res.json({ moved: 0, removed: [] });
    const [bk] = await all('SELECT closed_through::text AS closed FROM books WHERE id = $1', [bookId]);
    const result = await tx(pool, async c => {
      const { rows: target } = await c.query(FULL + ' AND account = $2', [bookId, to]);
      const { rows: mine } = await c.query(FULL + ' AND account = $2 AND ($3::date IS NULL OR date > $3::date)', [bookId, from, bk.closed]);
      const have = new Map();
      for (const t of target) have.set(keyOf(t), (have.get(keyOf(t)) || 0) + 1);
      const dup = mine.filter(t => { const n = have.get(keyOf(t)) || 0; if (n) have.set(keyOf(t), n - 1); return n > 0; });
      if (dup.length) await c.query('DELETE FROM transactions WHERE book_id = $1 AND id = ANY($2::text[])', [bookId, dup.map(t => t.id)]);
      const { rowCount } = await c.query('UPDATE transactions SET account = $3 WHERE book_id = $1 AND account = $2 AND ($4::date IS NULL OR date > $4::date)', [bookId, from, to, bk.closed]);
      await c.query('UPDATE imports SET account = $3 WHERE book_id = $1 AND account = $2', [bookId, from, to]);
      await c.query('UPDATE attachments SET statement_account = $3, note = $4 WHERE book_id = $1 AND statement_account = $2', [bookId, from, to, `Statement: ${to}`]);
      return { moved: rowCount, removed: dup };
    });
    res.json(result);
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
    res.json(fileIt(String(req.query.description || ''), Number(req.query.amount) || -1, rules, names, undefined, { apply: true }));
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

  // What Claude needs to sort like this owner: the business, and how the owner already files things.
  async function sortingContext(bookId) {
    const [[b], manual, own] = await Promise.all([
      all('SELECT name, legal_name, profile FROM books WHERE id = $1', [bookId]),
      all(`SELECT description, payee, category FROM transactions WHERE book_id = $1 AND source = 'manual' AND NOT voided
        AND category NOT IN ('Uncategorized', 'Checks & payments to review', '${LARGE_CAT}') ORDER BY date DESC LIMIT 5000`, [bookId]),
      all(`SELECT pattern, category FROM rules WHERE book_id = $1 AND origin = 'you' ORDER BY id`, [bookId]),
    ]);
    const p = b?.profile || {};
    const tally = new Map();
    for (const t of manual) {
      const k = merchantKey(t.payee || t.description);
      if (!k || k.length < 3) continue;
      const m = tally.get(k) || new Map();
      m.set(t.category, (m.get(t.category) || 0) + 1);
      tally.set(k, m);
    }
    const examples = [...tally.entries()].map(([k, m]) => { const [c, n] = [...m.entries()].sort((x, y) => y[1] - x[1])[0]; return [k, c, n]; })
      .sort((x, y) => y[2] - x[2]).slice(0, 150).map(([k, c]) => [k, c]);
    return { business: { name: b?.legal_name || b?.name, industry: p.activity, entity: p.entity, notes: p.notes }, examples, rules: own.map(r => [r.pattern, r.category]) };
  }
  r.sortingContext = sortingContext;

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
    const cats = await categorizeWithClaude(uniq, names, book.kind, await sortingContext(bookId));
    // Only what Claude is sure of gets filed; the rest stays to review, with Claude's guess shown.
    const keep = uniq.map((u, i) => [u.key, cats[i]?.sure ? cats[i].category : null]).filter(([k, c]) => c && k.length >= 3);
    const unsure = uniq.map((u, i) => [u.key, cats[i] && !cats[i].sure ? cats[i].category : null]).filter(([, c]) => c);
    const ins = keep.length ? await pool.query(
      `INSERT INTO rules (book_id, pattern, category, origin) SELECT $1, p, c, 'claude'
       FROM unnest($2::text[], $3::text[]) AS v(p, c) ON CONFLICT DO NOTHING`, [bookId, keep.map(k => k[0]), keep.map(k => k[1])]) : { rowCount: 0 };
    await refile(bookId);
    if (unsure.length) {
      const guessOf = new Map(unsure);
      const ids = [], gs = [];
      for (const t of todo) { const g = guessOf.get(merchantKey(t.description)); if (g) { ids.push(t.id); gs.push(g); } }
      if (ids.length) await pool.query(`UPDATE transactions t SET guess = v.g FROM unnest($2::text[], $3::text[]) AS v(id, g)
        WHERE t.book_id = $1 AND t.id = v.id AND t.category = 'Uncategorized'`, [bookId, ids, gs]);
    }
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
