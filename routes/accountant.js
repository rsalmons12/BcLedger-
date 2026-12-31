// For the accountant: 1099 tracking and the year-end package.
import { Router } from 'express';
import { tx } from '../lib/db.js';
import { PDFDocument } from 'pdf-lib';
import { balanceReport, balanceSheets } from '../lib/balance.js';
import { merchantKey, payeeName, normalize, ZELLE, PAY_APP } from '../lib/categorize.js';
import multer from 'multer';
import { sendXLSX, buildXLSX } from '../lib/table.js';
import { zipStream, safeName } from '../lib/zip.js';
import { need } from '../lib/access.js';
import { checkNumber, sendCSV, fillStatementInfo } from './ledger.js';
import { cleanProfile, profileGaps, profileRows, ENTITIES } from '../lib/profile.js';
import { OWNER_ITEMS, ITEM_KEYS, FILING, cleanOwnerTax, ownerProgress, ownerChecklistText } from '../lib/ownertax.js';
import { can } from '../lib/access.js';
import { invoiceStatus } from './invoices.js';
import { writeOff, WRITEOFF_LABELS, OPEN } from '../lib/writeoff.js';
import { aiEnabled, aiReady, decideWriteOffs, categorizeWithClaude, reviewBooks } from '../lib/ai.js';
import { balanceCheck } from '../lib/parse.js';
import { sureFlip, isCard } from '../public/gap.js';
import { buildReview, resolveFinding } from '../lib/review.js';
import { render1099Page } from '../lib/forms1099.js';
import { LARGE_CAT, unclearAccount } from '../lib/categorize.js';

const B = '/api/b/:bookId';
const r2 = n => Math.round(n * 100) / 100;
const SORT_BUCKETS = ['Uncategorized', 'Checks & payments to review', 'Large items to sort'];
const usd = n => `$${r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Categories whose payees can need a 1099, and which form. Rent goes on a 1099-MISC.
const FORM = { 'Contract labor': 'NEC', 'Legal & professional': 'NEC', 'Repairs & maintenance': 'NEC', 'Rent or lease': 'MISC' };
// Payments made through 2025: $600. From 2026: $2,000 (adjusted for inflation from 2027 on; check with your accountant).
export const threshold1099 = year => (Number(year) <= 2025 ? 600 : 2000);
// Card payments are reported by the card company on a 1099-K, not by you.
const CARD = /\b(card|visa|amex|american express|mastercard|master card|discover|credit|square)\b/i;
export const isCardAccount = a => CARD.test(String(a || ''));

// Payees in these categories never get a 1099 (employees get a W-2; tax offices, utilities,
// insurers, banks, airlines and restaurants don't), however they were paid.
const NEVER = new Set(['Wages', 'Taxes & licenses', 'Utilities', 'Phone & internet', 'Bank fees', 'Interest', 'Insurance', 'Meals', 'Travel',
  'Software & subscriptions', 'Owner draw', 'Transfers', 'Credit card payments', 'Taxes', 'Fees & interest', 'Loans to others', 'Loans received', 'Charitable donations', 'Gifts & donations', 'Property & equipment purchases', 'Deposits & escrow']);
const REVIEW = 'Checks & payments to review';
// How it was paid: check and Zelle are yours to report; payment apps and cards usually report it themselves (1099-K).
function method(t) {
  if (t.check_no || checkNumber(t.description)) return 'check';
  const n = normalize(t.description);
  if (ZELLE.test(n)) return 'zelle';
  if (PAY_APP.test(n) || PAY_APP.test(normalize(t.account))) return 'app';
  if (isCardAccount(t.account)) return 'card';
  return 'bank';
}
const METHOD = { check: 'Check', zelle: 'Zelle', app: 'App', card: 'Card', bank: 'Bank' };

const yearOf = q => (/^\d{4}$/.test(String(q)) ? String(q) : String(new Date().getFullYear()));

export function accountantRoutes(pool, reports, ledger) {
  const r = Router();
  const all = async (sql, params) => (await pool.query(sql, params)).rows;

  // Everyone who may need a 1099: paid by check, Zelle or app (unless the category never needs one),
  // or paid in a 1099 category, or marked "track". Totals are split by how they were paid.
  async function vendors1099(bookId, year) {
    const [rows, settings, moves] = await Promise.all([
      all(`SELECT account, description, payee, check_no, category, -amount::float AS paid FROM transactions
        WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND amount < 0 AND NOT voided`, [bookId, `${year}-01-01`, `${year}-12-31`]),
      all(`SELECT v.key, v.status, v.w9, v.name, v.address, v.tin_last4, v.tin_kind, (SELECT MAX(a.id) FROM attachments a WHERE a.book_id = v.book_id AND a.vendor_key = v.key) AS w9file
        FROM vendors v WHERE v.book_id = $1`, [bookId]),
      all("SELECT name FROM categories WHERE book_id = $1 AND kind = 'transfer'", [bookId]),
    ]);
    // Your own Transfer categories (money passed through, a property sale) never need a 1099 either.
    const passThrough = new Set(moves.map(c => c.name));
    const set = Object.fromEntries(settings.map(s => [s.key, s]));
    const limit = threshold1099(year);
    const groups = new Map();
    const unnamed = { count: 0, total: 0 };
    for (const t of rows) {
      const how = method(t);
      const key = merchantKey(t.payee || t.description);
      const tracked = set[key]?.status === 'track';
      if (passThrough.has(t.category)) continue;
      const personal = ['check', 'zelle', 'app'].includes(how) && !NEVER.has(t.category);
      if (!tracked && !FORM[t.category] && t.category !== REVIEW && t.category !== 'Large items to sort' && !personal) continue;
      if (how === 'check' && !t.payee) { unnamed.count++; unnamed.total = r2(unnamed.total + t.paid); continue; }
      let g = groups.get(key);
      if (!g) groups.set(key, g = { key, name: '', fromPayee: false, nec: 0, misc: 0, app: 0, card: 0, count: 0, categories: new Set(), methods: new Set() });
      g.methods.add(METHOD[how]);
      if (t.payee && !g.fromPayee) { g.name = t.payee; g.fromPayee = true; }
      if (!g.name || (!g.fromPayee && payeeName(t.description).length < g.name.length)) g.name = payeeName(t.description);
      if (set[key]?.name) g.name = set[key].name; // the name as you typed it in your contractors
      g.count++;
      g.categories.add(t.category);
      if (how === 'card') g.card = r2(g.card + t.paid);
      else if (how === 'app') g.app = r2(g.app + t.paid);
      else if (FORM[t.category] === 'MISC') g.misc = r2(g.misc + t.paid);
      else g.nec = r2(g.nec + t.paid);
    }
    const vendors = [...groups.values()].map(g => {
      const s = set[g.key] || { status: 'auto', w9: false };
      // App payments count too: if they went through the app's business option the app files a 1099-K instead; the CPA decides.
      const nec = r2(g.nec + g.app);
      const over = nec >= limit || g.misc >= limit;
      const forms = [nec >= limit && '1099-NEC', g.misc >= limit && '1099-MISC'].filter(Boolean);
      return { key: g.key, name: g.name, nec: g.nec, misc: g.misc, app: g.app, card: g.card, total: r2(nec + g.misc), count: g.count, categories: [...g.categories],
        methods: [...g.methods], status: s.status, w9: s.w9, w9file: s.w9file || null, needs: over && s.status !== 'exempt', forms,
        address: s.address || '', tin4: s.tin_last4 || '', tinKind: s.tin_kind || '' };
    }).sort((a, b) => b.needs - a.needs || b.total - a.total);
    return { year, threshold: limit, vendors, unnamedChecks: unnamed,
      needCount: vendors.filter(v => v.needs).length, missingW9: vendors.filter(v => v.needs && !v.w9).length };
  }

  r.get(`${B}/reports/1099`, async (req, res) => {
    const rep = await vendors1099(req.book.id, yearOf(req.query.year));
    const rows = rep.vendors.map(v => ({ ...v, form: v.forms.join(', ') || (v.status === 'exempt' ? 'Not needed' : `Under $${rep.threshold.toLocaleString()}`),
      w9text: v.w9 ? 'Yes' : 'No', cats: v.categories.join(', '), how: v.methods.join(', ') }));
    const cols = [['Paid to', 'name', 30], ['Form', 'form', 20], ['Check, Zelle & bank', 'nec', 16], ['Rent (MISC)', 'misc', 14], ['Cash App, Venmo, PayPal', 'app', 16],
      ['Paid by card (1099-K, not yours)', 'card', 18], ['Paid by', 'how', 16], ['W-9 received', 'w9text', 12], ['Payments', 'count', 10], ['Categories', 'cats', 34]];
    if (req.query.format === 'csv') return sendCSV(res, `${req.book.name} 1099 vendors ${rep.year}.csv`, cols.map(c => c[0]), rows.map(v => cols.map(([, k]) => (typeof v[k] === 'number' && k !== 'count' ? v[k].toFixed(2) : v[k]))));
    if (req.query.format === 'xlsx') return sendXLSX(res, `${req.book.name} 1099 vendors ${rep.year}.xlsx`, [sheet1099(rep, rows, cols)]);
    res.json(rep);
  });

  // The recipients' copies, ready to print, and a sheet for e-filing with the IRS.
  r.get(`${B}/reports/1099/forms`, async (req, res) => {
    const rep = await vendors1099(req.book.id, yearOf(req.query.year));
    const [book] = await all('SELECT name, legal_name, address, phone, profile FROM books WHERE id = $1', [req.book.id]);
    res.set('Cache-Control', 'no-store').type('html').send(render1099Page({ book, profile: cleanProfile(book.profile || {}), rep, only: req.query.key ? String(req.query.key) : '' }));
  });

  // "Have Claude check everything": a CPA-style look over the year for wrong categories, risks,
  // duplicates and gaps. The last result is kept, so opening the tab again costs nothing.
  const lastReview = async (bookId, year) => (await all('SELECT data, created_at FROM claude_reviews WHERE book_id = $1 AND year = $2', [bookId, year]))[0];
  r.get(`${B}/review`, async (req, res) => {
    const year = yearOf(req.query.year), row = await lastReview(req.book.id, year);
    // A fix made by "Make all" that was undone in History is open again.
    const applied = (row?.data.findings || []).filter(f => f.applied && f.done === 'fixed');
    if (applied.length) {
      const ids = applied.flatMap(f => f.ids);
      const cat = new Map((await all('SELECT id, category FROM transactions WHERE book_id = $1 AND id = ANY($2::text[])', [req.book.id, ids])).map(t => [t.id, t.category]));
      for (const f of applied) if (f.ids.some(id => cat.has(id) && cat.get(id) !== f.suggested)) { f.done = ''; delete f.applied; }
    }
    // Each finding's transactions as they are now (biggest first), so they can be re-filed in place.
    const allIds = (row?.data.findings || []).flatMap(f => f.ids || []);
    if (allIds.length) {
      const now = new Map((await all(`SELECT id, date::text, description, payee, amount::float, category, note FROM transactions
        WHERE book_id = $1 AND id = ANY($2::text[])`, [req.book.id, allIds])).map(t => [t.id, t]));
      for (const f of row.data.findings) f.lines = (f.ids || []).map(id => now.get(id)).filter(Boolean)
        .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)).slice(0, 25);
    }
    res.json({ ai: aiEnabled(), year, review: row ? { ...row.data, at: row.created_at } : null });
  });
  r.post(`${B}/review`, async (req, res) => {
    if (!can(req.role, 'write')) return res.status(403).json({ error: 'Only people who can edit the books can run the check.' });
    if (!aiEnabled()) return res.status(400).json({ error: 'Claude is not set up on this server. Add ANTHROPIC_API_KEY on Render to turn it on.' });
    const year = yearOf(req.body?.year), book = req.book, bookId = book.id;
    const [rows, cats, ready, v99, [b]] = await Promise.all([
      all(`SELECT id, date::text, description, payee, amount::float, category, account, note FROM transactions
        WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND NOT voided ORDER BY date`, [bookId, `${year}-01-01`, `${year}-12-31`]),
      all('SELECT name, kind FROM categories WHERE book_id = $1 ORDER BY sort', [bookId]),
      readiness(bookId, year, book.kind).catch(() => ({ items: [] })),
      vendors1099(bookId, year).catch(() => null),
      all('SELECT name, legal_name, profile FROM books WHERE id = $1', [bookId]),
    ]);
    if (!rows.length) return res.status(400).json({ error: `There are no transactions in ${year} to check.` });
    const profile = cleanProfile(b.profile || {});
    const kinds = Object.fromEntries(cats.map(c => [c.name, c.kind]));
    const facts = [
      `Year: ${year}. Books: ${book.kind === 'personal' ? 'personal' : 'business'}.`,
      profile.owners.length ? `Owners: ${profile.owners.map(o => `${o.name}${o.pct != null ? ` ${o.pct}%` : ''}`).join(', ')}.` : 'No owners listed in the profile.',
      `Categories of kind "transfer" (not counted as income or spending): ${cats.filter(c => c.kind === 'transfer').map(c => c.name).join(', ') || 'none'}.`,
      ...ready.items.filter(i => !i.ok).map(i => `Year-end checklist: ${i.title}${i.detail ? ` (${String(i.detail).slice(0, 200)})` : ''}`),
      v99 ? `1099s: ${v99.needCount} payee(s) need one; ${v99.missingW9} without a W-9.` : '',
      profile.notes ? `Owner's notes for the CPA: ${profile.notes.slice(0, 600)}` : '',
    ].filter(Boolean);
    const built = buildReview(rows, { kinds, facts });
    const names = cats.map(c => c.name).filter(c => !['Uncategorized', 'Checks & payments to review', LARGE_CAT].includes(c));
    const raw = await reviewBooks({ facts: built.facts, lines: built.lines, categories: names,
      business: { name: b.legal_name || b.name, industry: profile.activity, entity: ENTITIES[profile.entity] || '' } });
    const byId = new Map(rows.map(t => [t.id, t]));
    const order = { high: 0, medium: 1, low: 2 };
    const findings = raw.map(f => resolveFinding(f, built.refs, byId, names)).sort((x, y) => order[x.severity] - order[y.severity]);
    const data = { findings, checked: rows.length };
    await pool.query(`INSERT INTO claude_reviews (book_id, year, data) VALUES ($1, $2, $3)
      ON CONFLICT (book_id, year) DO UPDATE SET data = $3, created_at = now()`, [bookId, year, JSON.stringify(data)]);
    res.json({ ai: true, year, review: { ...data, at: new Date().toISOString() } });
  });
  // Every open "wrong category" finding moved to Claude's suggestion at once: one change in History.
  r.post(`${B}/review/apply-all`, async (req, res) => {
    if (!can(req.role, 'write')) return res.status(403).json({ error: 'Read-only access.' });
    const year = yearOf(req.body?.year), bookId = req.book.id, row = await lastReview(bookId, year);
    if (!row) return res.status(404).json({ error: 'Run Claude\'s check first.' });
    const names = new Set((await all('SELECT name FROM categories WHERE book_id = $1', [bookId])).map(c => c.name));
    let moved = 0, fixes = 0;
    await tx(pool, async c => {
      for (const f of row.data.findings || []) {
        if (f.done || !f.suggested || !names.has(f.suggested) || !f.ids?.length) continue;
        const { rowCount } = await c.query("UPDATE transactions SET category = $1, source = 'manual', guess = NULL WHERE book_id = $2 AND id = ANY($3::text[])", [f.suggested, bookId, f.ids]);
        moved += rowCount; fixes++; f.done = 'fixed'; f.applied = true;
      }
      await c.query('UPDATE claude_reviews SET data = $3 WHERE book_id = $1 AND year = $2', [bookId, year, JSON.stringify(row.data)]);
    });
    res.json({ ok: true, moved, fixes });
  });
  // Mark a finding fixed or set aside, so the list only shows what's left.
  r.patch(`${B}/review/:i`, async (req, res) => {
    if (!can(req.role, 'write')) return res.status(403).json({ error: 'Read-only access.' });
    const year = yearOf(req.body?.year), i = Number(req.params.i), done = ['fixed', 'dismissed', ''].includes(req.body?.done) ? req.body.done : null;
    const row = await lastReview(req.book.id, year);
    if (!row || !row.data.findings?.[i] || done === null) return res.status(404).json({ error: 'Not found' });
    row.data.findings[i].done = done;
    await pool.query('UPDATE claude_reviews SET data = $3 WHERE book_id = $1 AND year = $2', [req.book.id, year, JSON.stringify(row.data)]);
    res.json({ ok: true });
  });

  const sheet1099 = (rep, rows, cols) => ({ name: `1099s ${rep.year}`, rows,
    columns: cols.map(([header, key, width]) => ({ header, key, width, money: ['nec', 'misc', 'app', 'card'].includes(key) })) });

  // What could be written off this year, and what needs a second look.
  async function writeOffs(book, year) {
    const [rows, cats] = await Promise.all([
      all(`SELECT id, date::text, description, payee, amount::float, category, guess, account, note, wo_decision FROM transactions
        WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND NOT voided AND amount < 0 ORDER BY date`, [book.id, `${year}-01-01`, `${year}-12-31`]),
      all('SELECT name, kind, tax_line FROM categories WHERE book_id = $1', [book.id]),
    ]);
    const catOf = Object.fromEntries(cats.map(c => [c.name, c]));
    const totals = {}, check = [];
    let deductible = 0, decided = 0;
    for (const t of rows) {
      const w = writeOff(t, catOf[t.category], book.kind);
      if (!w) continue;
      const k = w.k === 'part' ? 'part' : w.k;
      totals[k] ??= { k, label: k === 'part' ? WRITEOFF_LABELS.part : w.label, count: 0, total: 0 };
      totals[k].count++; totals[k].total = r2(totals[k].total - t.amount);
      if (w.share) deductible += -t.amount * w.share;
      if (w.by) decided++;
      // Open questions, things that aren't write-offs, and every decision, so they can be checked.
      if (OPEN.has(w.k) || ['no', 'sort'].includes(w.k) || w.by) check.push({ ...t, wo_decision: undefined, wo: w });
    }
    const order = { maybe: 0, personal: 0, sort: 1, part: 2, no: 2, yes: 3, half: 3 };
    return { year, totals: Object.values(totals), deductible: r2(deductible), decided, open: rows.length ? check.filter(t => OPEN.has(t.wo.k)).length : 0,
      check: check.sort((a, b) => (order[a.wo.k] ?? 4) - (order[b.wo.k] ?? 4) || a.amount - b.amount) };
  }

  r.get(`${B}/reports/writeoffs`, async (req, res) => {
    const rep = await writeOffs(req.book, yearOf(req.query.year));
    if (req.query.format === 'xlsx') {
      return sendXLSX(res, `${req.book.name} write-offs ${rep.year}.xlsx`, [{ name: `To check ${rep.year}`,
        rows: rep.check.map(t => ({ ...t, label: t.wo.label, why: t.wo.why })),
        columns: [['Date', 'date', 13], ['Description', 'description', 40], ['Amount', 'amount', 14], ['Category', 'category', 22], ['Write-off?', 'label', 17], ['Why', 'why', 60], ['Note', 'note', 30]]
          .map(([header, key, width]) => ({ header, key, width, money: key === 'amount', date: key === 'date' })) }]);
    }
    res.json({ ...rep, check: rep.check.slice(0, 300), checkCount: rep.check.length, labels: WRITEOFF_LABELS });
  });

  // Mark a payee as needing a 1099 (track), not needing one (exempt), and whether the W-9 is in.
  r.post(`${B}/vendors`, async (req, res) => {
    const key = String(req.body?.key || '').trim().slice(0, 80);
    if (!key) return res.status(400).json({ error: 'Which payee?' });
    const status = ['auto', 'track', 'exempt'].includes(req.body?.status) ? req.body.status : null;
    const w9 = typeof req.body?.w9 === 'boolean' ? req.body.w9 : null;
    await pool.query(`INSERT INTO vendors (book_id, key, status, w9) VALUES ($1, $2, COALESCE($3, 'auto'), COALESCE($4, false))
      ON CONFLICT (book_id, key) DO UPDATE SET status = COALESCE($3, vendors.status), w9 = COALESCE($4, vendors.w9), updated_at = now()`,
    [req.book.id, key, status, w9]);
    // For the 1099 itself: mailing address, and only the last 4 digits of their tax ID.
    const b = req.body || {};
    if (b.address !== undefined || b.tin !== undefined || b.tin_kind !== undefined) {
      const address = b.address === undefined ? null : String(b.address).replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 4).join('\n').slice(0, 300);
      const digits = b.tin === undefined ? null : String(b.tin).replace(/\D/g, '');
      if (digits && digits.length < 4) return res.status(400).json({ error: 'Type at least the last 4 digits of their tax ID.' });
      const kind = ['ssn', 'ein'].includes(b.tin_kind) ? b.tin_kind : null;
      await pool.query(`UPDATE vendors SET address = COALESCE($3, address), tin_last4 = CASE WHEN $4::text IS NULL THEN tin_last4 ELSE NULLIF($4, '') END,
        tin_kind = COALESCE($5, tin_kind), updated_at = now() WHERE book_id = $1 AND key = $2`,
        [req.book.id, key, address, digits === null ? null : digits.slice(-4), kind]);
    }
    res.json({ ok: true });
  });

  // Your contractors: add names once, then pick them while sorting. Each one gets a rule
  // (their payments file themselves under their kind of work) and is always on the 1099 list.
  const contractors = bookId => all('SELECT key, name, category, w9 FROM vendors WHERE book_id = $1 AND listed ORDER BY lower(name)', [bookId]);
  r.get(`${B}/contractors`, async (req, res) => res.json({ contractors: await contractors(req.book.id) }));
  r.post(`${B}/contractors`, async (req, res) => {
    const bookId = req.book.id;
    const names = (Array.isArray(req.body?.names) ? req.body.names : [req.body?.name]).map(n => String(n || '').trim().replace(/\s+/g, ' ').slice(0, 120)).filter(Boolean).slice(0, 500);
    if (!names.length) return res.status(400).json({ error: 'Type a name.' });
    const cats = (await all("SELECT name FROM categories WHERE book_id = $1 AND kind = 'spend'", [bookId])).map(c => c.name);
    const category = cats.includes(req.body?.category) ? req.body.category : cats.includes('Contract labor') ? 'Contract labor' : null;
    const skipped = [];
    for (const name of names) {
      const key = merchantKey(name);
      if (key.length < 2) { skipped.push(name); continue; }
      await pool.query(`INSERT INTO vendors (book_id, key, status, name, category, listed) VALUES ($1, $2, 'track', $3, $4, true)
        ON CONFLICT (book_id, key) DO UPDATE SET status = CASE WHEN vendors.status = 'exempt' THEN 'exempt' ELSE 'track' END, name = $3, category = $4, listed = true, updated_at = now()`,
      [bookId, key, name, category]);
      if (category) await ledger.learnPayee(bookId, name, category, 'you'); // set up on purpose: files by itself
    }
    res.json({ contractors: await contractors(bookId), skipped });
  });
  r.delete(`${B}/contractors/:key`, async (req, res) => {
    await pool.query("UPDATE vendors SET listed = false, status = CASE WHEN status = 'track' THEN 'auto' ELSE status END, updated_at = now() WHERE book_id = $1 AND key = $2", [req.book.id, String(req.params.key)]);
    res.json({ contractors: await contractors(req.book.id) });
  });

  // What still needs doing before the books go to the accountant.
  async function readiness(bookId, year, kind = 'business') {
    const from = `${year}-01-01`, to = `${year}-12-31`;
    await fillStatementInfo(pool, bookId).catch(e => console.error('statement info', e));
    const [{ profile: rawProfile } = {}] = await all('SELECT profile FROM books WHERE id = $1', [bookId]);
    const gaps = kind === 'personal' ? [] : profileGaps(cleanProfile(rawProfile || {}));
    const [counts] = await all(`SELECT COUNT(*)::int n FROM transactions WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND NOT voided`, [bookId, from, to]);
    const wo = kind === 'personal' ? { open: 0, check: [] } : await writeOffs({ id: bookId, kind }, year);
    const [[unc], [outst], bank, [noRcpt], accts, invs, v] = await Promise.all([
      all(`SELECT COUNT(*)::int n, COALESCE(SUM(ABS(amount)), 0)::float total FROM transactions
        WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND NOT voided
          AND category IN ('Uncategorized', 'Checks & payments to review', 'Large items to sort')`, [bookId, from, to]),
      all(`SELECT COUNT(*)::int n, COALESCE(SUM(-amount), 0)::float total FROM transactions
        WHERE book_id = $1 AND check_no IS NOT NULL AND cleared_on IS NULL AND NOT voided AND date <= $2`, [bookId, to]),
      all(`SELECT description, category FROM transactions WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND check_no IS NULL AND COALESCE(payee, '') = '' AND amount < 0 AND NOT voided`, [bookId, from, to]),
      all(`SELECT COUNT(*)::int n FROM transactions t WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND amount <= -75 AND NOT voided
        AND category NOT IN ('Transfers', 'Wages', 'Taxes & licenses', 'Bank fees')
        AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.book_id = t.book_id AND a.transaction_id = t.id)`, [bookId, from, to]),
      all(`SELECT account, ARRAY_AGG(DISTINCT EXTRACT(MONTH FROM date)::int) months, COUNT(*)::int n FROM transactions
        WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND NOT voided GROUP BY account ORDER BY account`, [bookId, from, to]),
      all(`SELECT i.status, i.due_date::text, COALESCE((SELECT SUM(quantity * unit_price) FROM invoice_lines l WHERE l.invoice_id = i.id), 0)::float total,
        COALESCE((SELECT SUM(amount) FROM invoice_payments p WHERE p.invoice_id = i.id), 0)::float paid
        FROM invoices i WHERE i.book_id = $1 AND i.issue_date <= $2 AND i.status <> 'void'`, [bookId, to]),
      vendors1099(bookId, year),
    ]);
    const unkeyed = bank.filter(t => checkNumber(t.description)).length;
    const now = new Date(), cur = String(now.getFullYear());
    const lastMonth = year < cur ? 12 : year === cur ? now.getMonth() : 0; // this month's statement isn't out yet
    // Statements filed under a date instead of an account ("1/2025", "3/2025") are really one
    // account's months: check them together, and say they need a real account name.
    // Which months each account has, going by the statements themselves: the period printed on
    // each statement counts (even a month with no transactions), and statements that show the
    // same account number are one account, whatever they're called.
    const stmts = await all(`SELECT account, period_from::text AS pf, period_to::text AS pt, acct_last4 FROM imports WHERE book_id = $1`, [bookId]);
    const last4Of = {};
    for (const s of stmts) if (s.acct_last4) (last4Of[s.account] ??= new Set()).add(s.acct_last4);
    const keyOfAcct = a => last4Of[a]?.size === 1 ? `L${[...last4Of[a]][0]}` : unclearAccount(a) ? 'DATED' : `A${a}`;
    const groups = new Map();
    const group = a => {
      const k = keyOfAcct(a);
      if (!groups.has(k)) groups.set(k, { key: k, names: new Set(), months: new Set(), byPeriod: new Set(), n: 0, last4: k.startsWith('L') ? k.slice(1) : null });
      const g = groups.get(k); g.names.add(a); return g;
    };
    for (const a of accts) { const g = group(a.account); a.months.forEach(m => g.months.add(m)); g.n += a.n; }
    for (const s of stmts) {
      if (!s.pf || !s.pt || s.pt < from || s.pf > to) continue;
      const g = group(s.account);
      const [y1, m1] = s.pf.split('-').map(Number), [y2, m2] = s.pt.split('-').map(Number);
      for (let y = y1, m = m1; y < y2 || (y === y2 && m <= m2); m === 12 ? (y++, m = 1) : m++)
        if (String(y) === String(year)) { g.months.add(m); g.byPeriod.add(m); }
    }
    const anyMonth = new Set([...groups.values()].flatMap(g => [...g.months]));
    const accounts = [...groups.values()].filter(g => g.months.size).map(g => {
      const names = [...g.names], real = names.filter(a => !unclearAccount(a) && a !== 'Bank account');
      const dated = names.filter(a => unclearAccount(a));
      const months = [...g.months].sort((x, y) => x - y);
      const missing = [];
      // Statements with no account number and only a date for a name could belong to any account.
      for (let m = months[0]; m <= lastMonth; m++) if (!g.months.has(m) && (g.key !== 'DATED' || !anyMonth.has(m))) missing.push(m);
      const account = real.length ? real.join(' + ') : g.last4 ? `Account ending ${g.last4}` : 'Statements named by date';
      return { account, count: g.n, months, missing, dated: dated.length ? dated : null, last4: g.last4, byPeriod: g.byPeriod.size > 0 };
    });
    const dated = accounts.filter(a => a.dated);
    // "Jan–Jun, Aug" rather than a long list.
    const span = ms => { const out = []; for (let i = 0; i < ms.length; i++) { let j = i; while (j + 1 < ms.length && ms[j + 1] === ms[j] + 1) j++; out.push(j - i >= 2 ? `${MON[ms[i] - 1]}–${MON[ms[j] - 1]}` : ms.slice(i, j + 1).map(m => MON[m - 1]).join(', ')); i = j; } return out.join(', '); };
    const open = invs.filter(i => i.total - i.paid > 0.004);
    const items = [
      { key: 'uncategorized', ok: !unc.n, title: unc.n ? `${unc.n} transaction${unc.n === 1 ? ' still needs' : 's still need'} sorting` : 'Every transaction has a category',
        detail: unc.n ? `${usd(unc.total)} in total: uncategorized items, unnamed checks and payments, and large items. They count as expenses but aren't on a tax line yet.` : '', link: '#overview' },
      { key: 'statements', ok: accounts.every(a => !a.missing.length) && accounts.length > 0 && !dated.length,
        title: !accounts.length ? 'No statements for this year yet'
          : accounts.some(a => a.missing.length) ? `Missing: ${accounts.filter(a => a.missing.length).map(a => `${span(a.missing)} ${year}${accounts.length > 1 ? ` (${a.account})` : ''}`).join('; ')}`
          : dated.length ? 'Every month is here; some statements need an account name' : 'Every account has every month',
        detail: [
          ...accounts.map(a => `${a.account}${a.dated ? ` (statements saved as ${a.dated.join(', ')})` : ''}: has ${span(a.months)}${a.missing.length ? `; missing ${span(a.missing)}` : '; nothing missing'}`),
          accounts.some(a => a.byPeriod) ? 'Months come from the period printed on each statement and the dates of its transactions' : '',
          dated.some(a => a.last4) ? `The statements saved under a date show account number ending ${[...new Set(dated.filter(a => a.last4).map(a => a.last4))].join(', ')}: click Fix to put them under that account's name` : '',
          dated.some(a => !a.last4) ? `${dated.filter(a => !a.last4).flatMap(a => a.dated).join(', ')}: no account number could be read, so they're counted together. Click Fix to say which account they are` : '',
        ].filter(Boolean).join('. '), link: dated.length ? '#overview/accounts' : '#overview/months' },
      ...(kind === 'personal' ? [] : [{ key: 'profile', soft: true, ok: !gaps.length,
        title: gaps.length ? 'Business profile for your CPA is missing details' : 'Business profile is filled in (EIN, owners, type of business)',
        detail: gaps.length ? `Still to add: ${gaps.join('; ')}. It goes in the package so your CPA has it.` : '', link: '#cpa/profile' }]),
      { key: 'checks', ok: !unkeyed, title: unkeyed ? `${unkeyed} check${unkeyed === 1 ? '' : 's'} on bank statements with no payee` : 'Every check has a payee',
        detail: unkeyed ? 'The bank only shows the check number. Key in who it was written to so it lands in the right category and on the 1099 list.' : '', link: '#checks' },
      { key: 'outstanding', ok: !outst.n, info: true, title: outst.n ? `${outst.n} check${outst.n === 1 ? '' : 's'} written but not cashed by Dec 31` : 'No uncashed checks',
        detail: outst.n ? `${usd(outst.total)}. Your accountant will want this for the bank reconciliation.` : '', link: '#checks' },
      { key: '1099', ok: !v.missingW9, title: v.needCount ? `${v.needCount} payee${v.needCount === 1 ? ' needs' : 's need'} a 1099${v.missingW9 ? `, ${v.missingW9} without a W-9 yet` : ''}` : 'No one needs a 1099 so far',
        detail: v.needCount ? `1099s are due to the payee and the IRS by January 31. Threshold for ${year}: $${v.threshold.toLocaleString()}.` : '', link: '#reports/1099' },
      ...(kind === 'personal' ? [] : [{ key: 'writeoffs', ok: !wo.open, title: wo.open ? `${wo.open} write-off question${wo.open === 1 ? '' : 's'} to decide` : 'Every write-off question is decided',
        detail: wo.open ? 'Expenses that may or may not be deductible: income tax, loan payments, equipment, personal-looking spending. Claude can decide them for you.' : '', link: '#yearend' }]),
      { key: 'receipts', ok: !noRcpt.n, info: true, title: noRcpt.n ? `${noRcpt.n} expense${noRcpt.n === 1 ? '' : 's'} of $75 or more without a receipt` : 'Receipts are attached to every expense of $75 or more',
        detail: noRcpt.n ? 'Not required for every expense, but receipts back up meals, travel, gifts and anything an auditor might ask about.' : '', link: '#documents' },
      { key: 'invoices', ok: true, info: true, title: open.length ? `${open.length} invoice${open.length === 1 ? '' : 's'} not fully paid` : 'No unpaid invoices',
        detail: open.length ? `${usd(open.reduce((s, i) => s + i.total - i.paid, 0))} owed to you.` : '', link: '#invoices' },
    ];
    // How far along the year is: every transaction sorted and every write-off question decided.
    // A bare check usually also sits in a sorting bucket: count it once.
    const unkeyedSorted = bank.filter(t => checkNumber(t.description) && !SORT_BUCKETS.includes(t.category)).length;
    const left = unc.n + wo.open + unkeyedSorted;
    const claudeCan = left - unkeyed; // Claude can't know who a bare check was written to
    const total = counts.n;
    const percent = total ? Math.max(0, Math.min(100, Math.floor(((total - Math.min(total, left)) / total) * 100))) : 0;
    const ready = items.filter(i => !i.info && !i.soft).every(i => i.ok);
    const over = `${year}-12-31` < new Date().toISOString().slice(0, 10);
    const todo = items.filter(i => !i.info && !i.ok).length;
    const stage = !total ? 'empty' : ready && over ? 'completed' : ready || left <= Math.max(10, total * 0.05) || (percent >= 95 && todo <= 2) ? 'almost' : 'progress';
    return { year, items, accounts, ready, over, total, left, percent, stage, sorted: total - unc.n, open: wo.open, decided: wo.decided || 0, unnamedChecks: unkeyed, claudeCan: Math.max(0, claudeCan) };
  }

  // Every year in the books, with how far along it is.
  r.get(`${B}/yearend`, async (req, res) => {
    const years = (await all(`SELECT DISTINCT EXTRACT(YEAR FROM date)::int y FROM transactions WHERE book_id = $1 AND NOT voided ORDER BY 1 DESC`, [req.book.id])).map(x => String(x.y));
    const [b] = await all('SELECT closed_through::text AS closed FROM books WHERE id = $1', [req.book.id]);
    const out = [];
    for (const y of years.slice(0, 8)) {
      const r0 = await readiness(req.book.id, y, req.book.kind);
      const closed = !!b.closed && b.closed >= `${y}-12-31`;
      out.push({ year: y, stage: closed ? 'closed' : r0.stage, percent: r0.percent, left: r0.left, total: r0.total, over: r0.over, closed });
    }
    res.json({ years: out, ai: aiEnabled() });
  });

  // "Finish it for me": Claude sorts what's left in the year and decides every open write-off question.
  // Bank checks with no payee can't be sorted by anyone but the owner; they're left in the list.
  // Claude sorts what's left in a year and decides its write-off questions. `upTo` leaves
  // anything that size or bigger for the owner (used by "Let Claude do it").
  async function finishYear(book, year, { upTo = Infinity } = {}) {
    const from = `${year}-01-01`, to = `${year}-12-31`, bookId = book.id;
    // 1. Whatever rules and keywords couldn't place.
    const sorted = await ledger.sortWithClaude(book).catch(e => { console.error(e); return { sorted: 0 }; });
    // 2. Large items and named payments still waiting in a bucket: Claude picks the final category.
    const names = (await all('SELECT name FROM categories WHERE book_id = $1 ORDER BY sort', [bookId])).map(c => c.name)
      .filter(c => !['Checks & payments to review', LARGE_CAT, 'Uncategorized'].includes(c));
    const waiting = await all(`SELECT id, description, payee, amount::float, guess, check_no FROM transactions WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND NOT voided
      AND category IN ('Uncategorized', 'Checks & payments to review', '${LARGE_CAT}')`, [bookId, from, to]);
    const canSort = waiting.filter(t => (t.payee || !checkNumber(t.description)) && Math.abs(t.amount) < upTo);
    const tooBig = waiting.filter(t => Math.abs(t.amount) >= upTo).length;
    let placed = 0, unsure = 0;
    if (canSort.length) {
      const cats = await categorizeWithClaude(canSort.map(t => ({ amount: t.amount, description: `${t.payee ? `${t.payee} / ` : ''}${t.description}${t.guess && t.guess !== 'Uncategorized' ? ` (Ledger's guess: ${t.guess})` : ''}` })), names, 'business', await ledger.sortingContext(bookId));
      const ids = [], cs = [];
      // File what Claude is sure of; show its guess on the rest for the owner to confirm.
      const gids = [], gs = [];
      canSort.forEach((t, i) => { if (cats[i]?.sure) { ids.push(t.id); cs.push(cats[i].category); } else if (cats[i]) { gids.push(t.id); gs.push(cats[i].category); } });
      if (ids.length) {
        await pool.query(`UPDATE transactions t SET category = v.c, source = 'final' FROM unnest($2::text[], $3::text[]) AS v(id, c) WHERE t.book_id = $1 AND t.id = v.id`, [bookId, ids, cs]);
        placed = ids.length;
      }
      if (gids.length) await pool.query(`UPDATE transactions t SET guess = v.g FROM unnest($2::text[], $3::text[]) AS v(id, g) WHERE t.book_id = $1 AND t.id = v.id`, [bookId, gids, gs]);
      unsure = gids.length;
    }
    // 3. Every open write-off question.
    const wo = await writeOffs(book, year);
    const open = wo.check.filter(t => OPEN.has(t.wo.k));
    let decided = 0;
    if (open.length) {
      const answers = await decideWriteOffs(open.map(t => ({ date: t.date, amount: t.amount, category: t.category, payee: t.payee, description: t.description, note: t.note, why: t.wo.why })),
        { name: book.legal_name || book.name, industry: cleanProfile(book.profile || {}).activity });
      const ids = [], ds = [];
      open.forEach((t, i) => { if (answers[i]) { ids.push(t.id); ds.push(JSON.stringify(answers[i])); } });
      if (ids.length) {
        await pool.query(`UPDATE transactions t SET wo_decision = v.d::jsonb FROM unnest($2::text[], $3::text[]) AS v(id, d) WHERE t.book_id = $1 AND t.id = v.id`, [bookId, ids, ds]);
        decided = ids.length;
      }
    }
    const after = await readiness(bookId, year, book.kind);
    const unnamed = waiting.length - canSort.length - tooBig;
    return { sorted: (sorted.sorted || 0) + placed, unsure, decided, unnamedChecks: unnamed, tooBig, stage: after.stage, percent: after.percent, left: after.left };
  }
  r.post(`${B}/yearend/finish`, async (req, res) => {
    if (!aiEnabled()) return res.status(400).json({ error: 'Claude is not set up on this server. Add ANTHROPIC_API_KEY on Render to turn it on.' });
    const year = yearOf(req.body?.year);
    const [b] = await all('SELECT closed_through::text AS closed FROM books WHERE id = $1', [req.book.id]);
    if (b.closed && b.closed >= `${year}-12-31`) return res.status(409).json({ error: `${year} is closed. Reopen it first.` });
    res.json(await finishYear(req.book, year));
  });

  // "Let Claude do it": the whole job in one click. Claude reads the statements again, sorts
  // everything under $25,000, decides the write-off questions in every open year, then checks
  // the latest year for anything that still looks wrong. It is one change in History.
  r.post(`${B}/autopilot`, async (req, res) => {
    if (!can(req.role, 'write')) return res.status(403).json({ error: 'Only people who can edit the books can do this.' });
    if (!aiEnabled()) return res.status(400).json({ error: 'Claude is not set up on this server. Add ANTHROPIC_API_KEY on Render to turn it on.' });
    const book = req.book, bookId = book.id, BIG = 25000;
    await aiReady();                                  // stop early, with a clear reason, if Claude can't answer
    const fixed = await ledger.repair(bookId);
    const [b] = await all('SELECT closed_through::text AS closed FROM books WHERE id = $1', [bookId]);
    // Money in vs. money out: switch a line only when the statement then adds up exactly AND the
    // line's own wording says so. Anything less certain is left in the list for the owner.
    let switched = 0;
    const imps = await all('SELECT id, account, stated, skipped FROM imports WHERE book_id = $1 AND stated IS NOT NULL AND NOT (skipped > 0)', [bookId]);
    for (const imp of imps) {
      for (let pass = 0; pass < 5; pass++) {
        const lines = await all('SELECT id, date::text, description, amount::float, source FROM transactions WHERE book_id = $1 AND import_id = $2 AND NOT voided', [bookId, imp.id]);
        const check = balanceCheck(imp.stated, lines.reduce((a, t) => a + t.amount, 0));
        if (!check || check.ok) break;
        const t = sureFlip(check, lines, { card: isCard(imp.account) });
        if (!t || (b.closed && t.date <= b.closed)) break;
        await pool.query(`UPDATE transactions SET amount = -amount,
          category = CASE WHEN source IN ('manual', 'final') THEN category ELSE 'Uncategorized' END,
          source = CASE WHEN source IN ('manual', 'final') THEN source ELSE 'auto' END, guess = NULL
          WHERE book_id = $1 AND id = $2`, [bookId, t.id]);
        switched++;
      }
    }
    if (switched) await ledger.sortWithClaude(book).catch(e => console.error(e));
    const years = (await all(`SELECT DISTINCT EXTRACT(YEAR FROM date)::int AS y FROM transactions WHERE book_id = $1 AND NOT voided ORDER BY y`, [bookId]))
      .map(r => String(r.y)).filter(y => !b.closed || b.closed < `${y}-12-31`);
    const done = { sorted: 0, unsure: 0, decided: 0, unnamedChecks: 0, tooBig: 0 };
    for (const y of years) {
      const x = await finishYear(book, y, { upTo: BIG });
      for (const k of Object.keys(done)) done[k] += x[k] || 0;
    }
    // Statements that still don't add up after the re-read.
    const sums = await all(`SELECT i.stated, i.skipped, i.read_net::float AS read_net, COALESCE(SUM(t.amount), 0)::float AS net FROM imports i
      LEFT JOIN transactions t ON t.import_id = i.id AND t.book_id = i.book_id WHERE i.book_id = $1 GROUP BY i.id`, [bookId]);
    const offLeft = sums.filter(i => { const c = balanceCheck(i.stated, i.skipped && i.read_net !== null ? i.read_net : i.net); return c && !c.ok; }).length;
    res.json({ reread: fixed.reread, switched, removed: fixed.removed.length, junk: fixed.junk, dups: fixed.dups, years, ...done, offLeft, big: BIG });
  });

  // The owner's own answer to "is this a write-off?" (or clear it to go back to Ledger's first answer).
  r.post(`${B}/transactions/:id/writeoff`, async (req, res) => {
    const k = String(req.body?.k || '');
    const d = k === 'clear' ? null : ['yes', 'half', 'no', 'part'].includes(k)
      ? { k, share: k === 'part' ? Math.min(1, Math.max(0, Number(req.body?.share) || 0)) : undefined, by: 'you', why: String(req.body?.why || '').slice(0, 300) }
      : undefined;
    if (d === undefined) return res.status(400).json({ error: 'Pick yes, 50%, part or no.' });
    const { rowCount } = await pool.query('UPDATE transactions SET wo_decision = $3 WHERE book_id = $1 AND id = $2', [req.book.id, String(req.params.id), d && JSON.stringify(d)]);
    if (!rowCount) return res.status(404).json({ error: 'Transaction not found.' });
    res.json({ ok: true });
  });

  // Balance sheet and trial balance at Dec 31 (one Excel file, or JSON for the page).
  r.get(`${B}/reports/balance`, async (req, res) => {
    const year = yearOf(req.query.year), b = await balanceReport(pool, req.book.id, year);
    if (req.query.format !== 'xlsx') return res.json(b);
    const sheets = balanceSheets(b, req.book.legal_name || req.book.name);
    const only = { balance: 0, trial: 1 }[req.query.only];
    sendXLSX(res, `${req.book.name} ${only === 1 ? 'trial balance' : only === 0 ? 'balance sheet' : 'balance sheet and trial balance'} ${year}.xlsx`, only === undefined ? sheets : [sheets[only]]);
  });

  // The year's statements, for a CPA portal that won't take a ZIP: listed one by one, or all in one PDF.
  const statementsFor = async (bookId, year) => all(`SELECT a.id, a.filename, a.statement_account AS account, a.mime, a.size,
      COALESCE(i.period_to, (SELECT MAX(date) FROM transactions t WHERE t.import_id = i.id))::text AS through
    FROM attachments a
    LEFT JOIN LATERAL (SELECT * FROM imports i WHERE i.book_id = a.book_id AND lower(i.account) = lower(a.statement_account) AND i.filename = a.filename ORDER BY i.id DESC LIMIT 1) i ON true
    WHERE a.book_id = $1 AND a.statement_account IS NOT NULL
      AND COALESCE(EXTRACT(YEAR FROM COALESCE(i.period_to, (SELECT MAX(date) FROM transactions t WHERE t.import_id = i.id)))::int, a.statement_year) = $2
    ORDER BY lower(a.statement_account), 6 NULLS LAST, a.filename`, [bookId, Number(year)]);
  r.get(`${B}/reports/statements`, async (req, res) => res.json({ year: yearOf(req.query.year), statements: await statementsFor(req.book.id, yearOf(req.query.year)) }));
  r.get(`${B}/reports/statements.pdf`, async (req, res) => {
    const year = yearOf(req.query.year), list = (await statementsFor(req.book.id, year)).filter(s => /pdf/i.test(s.mime) || /\.pdf$/i.test(s.filename));
    if (!list.length) return res.status(404).json({ error: `No PDF statements kept for ${year}.` });
    const out = await PDFDocument.create();
    const skipped = [];
    for (const s of list) {
      const [{ data }] = await all('SELECT data FROM attachments WHERE id = $1 AND book_id = $2', [s.id, req.book.id]);
      try {
        const src = await PDFDocument.load(data, { ignoreEncryption: true });
        for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
      } catch { skipped.push(s.filename); }
    }
    const bytes = await out.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${`${req.book.name} statements ${year}.pdf`.replace(/[^\w .-]+/g, '_')}"`);
    if (skipped.length) res.setHeader('X-Skipped', String(skipped.length));
    res.end(Buffer.from(bytes));
  });

  r.get(`${B}/reports/year-end`, async (req, res) => {
    const year = yearOf(req.query.year);
    if (req.query.format === 'xlsx') {
      const p = await buildPackage(req, year);
      return sendXLSX(res, `${req.book.name} year-end ${year}.xlsx`, p.sheets);
    }
    if (req.query.format === 'zip') return packageZip(req, res, year);
    const [b] = await all('SELECT closed_through::text AS closed, closed_at, u.email AS closed_by FROM books b LEFT JOIN users u ON u.id = b.closed_by WHERE b.id = $1', [req.book.id]);
    res.json({ ...(await readiness(req.book.id, year, req.book.kind)), closed: b.closed && b.closed >= `${year}-12-31` ? b : null, closedThrough: b.closed });
  });

  // Close the year: from now on nothing dated on or before Dec 31 of it can change
  // (the database enforces it). Reopening is one click for an owner or manager.
  r.post(`${B}/close`, need('settings'), async (req, res) => {
    const year = yearOf(req.body?.year);
    if (`${year}-12-31` >= new Date().toISOString().slice(0, 10)) return res.status(400).json({ error: `${year} isn't over yet.` });
    await pool.query(`UPDATE books SET prior_closed = CASE WHEN closed_through < $2::date THEN closed_through ELSE prior_closed END,
      closed_through = GREATEST(COALESCE(closed_through, $2::date), $2::date), closed_at = now(), closed_by = $3 WHERE id = $1`,
    [req.book.id, `${year}-12-31`, req.user.id]);
    res.json({ ok: true });
  });
  r.post(`${B}/reopen`, need('settings'), async (req, res) => {
    const year = yearOf(req.body?.year);
    // Reopening a year also reopens the years after it; an earlier close stays.
    await pool.query(`UPDATE books SET closed_through = CASE WHEN prior_closed < $2::date THEN prior_closed END, prior_closed = NULL
      WHERE id = $1 AND closed_through >= $2::date`, [req.book.id, `${year}-01-01`]);
    res.json({ ok: true });
  });

  // A W-9 for a payee on the 1099 list. Not sent to Claude: it holds a tax ID.
  const w9upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1 } });
  r.post(`${B}/vendors/w9`, w9upload.single('file'), async (req, res) => {
    const key = String(req.body?.key || '').trim().slice(0, 80);
    if (!key || !req.file) return res.status(400).json({ error: 'Pick the W-9 file.' });
    const filename = Buffer.from(req.file.originalname, 'latin1').toString('utf8').slice(0, 200) || 'W-9';
    await pool.query(`INSERT INTO attachments (book_id, kind, filename, mime, size, data, note, uploaded_by, vendor_key)
      VALUES ($1, 'document', $2, $3, $4, $5, $6, $7, $8)`,
    [req.book.id, filename, req.file.mimetype || 'application/octet-stream', req.file.size, req.file.buffer, `W-9: ${String(req.body?.name || key).slice(0, 100)}`, req.user.id, key]);
    await pool.query(`INSERT INTO vendors (book_id, key, w9) VALUES ($1, $2, true)
      ON CONFLICT (book_id, key) DO UPDATE SET w9 = true, updated_at = now()`, [req.book.id, key]);
    res.json({ ok: true });
  });

  // Owners' personal returns (Form 1040): a checklist and documents per owner and tax year,
  // with what the business paid each owner. Owners and managers only: these are personal papers.
  const ownerUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 10 } });
  const ownersOf = book => cleanProfile(book.profile || {}).owners;
  async function ownersTax(book, year) {
    const owners = ownersOf(book);
    const [rows, docs, draws, tax] = await Promise.all([
      all('SELECT owner, data FROM owner_tax WHERE book_id = $1 AND year = $2', [book.id, Number(year)]),
      all('SELECT id, filename, owner_doc, owner_type FROM attachments WHERE book_id = $1 AND owner_year = $2 AND owner_doc IS NOT NULL ORDER BY id', [book.id, Number(year)]),
      all(`SELECT payee, description, -amount::float AS paid FROM transactions WHERE book_id = $1 AND category = 'Owner draw' AND amount < 0
        AND date BETWEEN $2 AND $3 AND NOT voided`, [book.id, `${year}-01-01`, `${year}-12-31`]),
      reports.taxSummary(book.id, year),
    ]);
    // Owner draws go to the owner whose name is on the line; with one owner, all of them are theirs.
    const norm = s => String(s || '').toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const per = owners.map(() => 0);
    let unassigned = 0;
    for (const d of draws) {
      const text = ` ${norm(`${d.payee} ${d.description}`)} `;
      const i = owners.findIndex(o => { const w = norm(o.name).split(' ').filter(x => x.length > 1); return w.length && w.every(x => text.includes(` ${x} `)); });
      if (i >= 0) per[i] += d.paid; else unassigned += d.paid;
    }
    if (owners.length === 1) { per[0] += unassigned; unassigned = 0; }
    return {
      year, groups: OWNER_ITEMS, filing: FILING, netProfit: tax.netProfit, unassignedDraws: r2(unassigned), entity: cleanProfile(book.profile || {}).entity || '',
      owners: owners.map((o, i) => {
        const d = cleanOwnerTax(rows.find(x => x.owner === o.name)?.data || {});
        return { name: o.name, pct: o.pct, data: d, progress: ownerProgress(d),
          docs: docs.filter(x => x.owner_doc === o.name).map(x => ({ id: x.id, filename: x.filename, type: x.owner_type })),
          fromBooks: { share: o.pct != null ? r2(tax.netProfit * o.pct / 100) : null, draws: r2(per[i]) } };
      }),
    };
  }
  const ownerNamed = (book, name) => ownersOf(book).find(o => o.name === String(name || ''));

  r.get(`${B}/owners/tax`, need('settings'), async (req, res) => res.json(await ownersTax(req.book, yearOf(req.query.year))));

  r.put(`${B}/owners/tax`, need('settings'), async (req, res) => {
    const year = Number(yearOf(req.body?.year)), owner = ownerNamed(req.book, req.body?.owner);
    if (!owner) return res.status(400).json({ error: 'Add this owner to the business profile first.' });
    const data = cleanOwnerTax(req.body?.data || {});
    await pool.query(`INSERT INTO owner_tax (book_id, year, owner, data) VALUES ($1, $2, $3, $4)
      ON CONFLICT (book_id, year, owner) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [req.book.id, year, owner.name, JSON.stringify(data)]);
    res.json({ ok: true, data, progress: ownerProgress(data) });
  });

  r.post(`${B}/owners/docs`, need('settings'), ownerUpload.array('files'), async (req, res) => {
    const year = Number(yearOf(req.body?.year)), owner = ownerNamed(req.book, req.body?.owner);
    if (!owner) return res.status(400).json({ error: 'Add this owner to the business profile first.' });
    if (!req.files?.length) return res.status(400).json({ error: 'Pick a file.' });
    const type = ITEM_KEYS.includes(req.body?.type) ? req.body.type : 'other';
    for (const f of req.files) {
      const filename = Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 200) || 'document';
      await pool.query(`INSERT INTO attachments (book_id, kind, filename, mime, size, data, note, uploaded_by, owner_doc, owner_year, owner_type)
        VALUES ($1, 'document', $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [req.book.id, filename, f.mimetype || 'application/octet-stream', f.size, f.buffer, `1040 ${year}: ${owner.name}`, req.user.id, owner.name, year, type]);
    }
    res.json({ ok: true, added: req.files.length });
  });

  // The original statement files from an import, kept for the package. Same file twice is kept once.
  const stmtUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 10 } });
  r.post(`${B}/statements`, stmtUpload.array('files'), async (req, res) => {
    const account = String(req.body?.account || '').trim().slice(0, 80);
    const year = /^\d{4}$/.test(String(req.body?.year)) ? Number(req.body.year) : new Date().getFullYear();
    if (!account) return res.status(400).json({ error: 'Which account?' });
    let kept = 0;
    for (const f of req.files || []) {
      const filename = Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 200) || 'statement';
      const { rowCount } = await pool.query(`INSERT INTO attachments (book_id, kind, filename, mime, size, data, note, uploaded_by, statement_account, statement_year)
        SELECT $1, 'document', $2, $3, $4, $5, $6, $7, $8, $9
        WHERE NOT EXISTS (SELECT 1 FROM attachments WHERE book_id = $1 AND statement_account = $8 AND filename = $2 AND size = $4)`,
      [req.book.id, filename, f.mimetype || 'application/octet-stream', f.size, f.buffer, `Statement: ${account}`, req.user.id, account, year]);
      kept += rowCount;
    }
    res.json({ kept });
  });

  // Everything for the accountant in one ZIP: the workbook, receipts by month, statements,
  // W-9s, a 1099 list for tax software and a cover note.
  async function packageZip(req, res, year) {
    const p = await buildPackage(req, year);
    const b = req.book, bookId = b.id;
    const [[bk], files] = await Promise.all([
      all('SELECT closed_through::text AS closed FROM books WHERE id = $1', [bookId]),
      all(`SELECT a.id, a.filename, a.kind, a.vendor_key, a.statement_account, a.note, a.created_at, t.date::text AS tx_date, t.description AS tx, t.payee, t.amount::float AS tx_amount
        FROM attachments a LEFT JOIN transactions t ON t.book_id = a.book_id AND t.id = a.transaction_id
        WHERE a.book_id = $1 AND (t.date BETWEEN $2 AND $3 OR a.vendor_key IS NOT NULL
          OR (t.id IS NULL AND a.statement_account IS NOT NULL AND a.statement_year = $4)
          OR (t.id IS NULL AND a.vendor_key IS NULL AND a.statement_account IS NULL AND a.owner_doc IS NULL AND EXTRACT(YEAR FROM a.created_at) = $4))
        ORDER BY COALESCE(t.date, a.created_at::date), a.id`, [bookId, `${year}-01-01`, `${year}-12-31`, Number(year)]),
    ]);
    const need99 = new Set(p.v.vendors.filter(x => x.needs || x.w9).map(x => x.key));
    const closed = bk.closed && bk.closed >= `${year}-12-31`;
    const base = safeName(`${b.name} ${year}`);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${base.replace(/[^\w .-]+/g, '_')} CPA package.zip"`);
    const z = zipStream(res);
    const ext = f => (f.filename.match(/\.[a-z0-9]{1,5}$/i) || [''])[0].toLowerCase();
    const counts = { receipts: 0, statements: 0, w9: 0, other: 0 };
    const placed = [];
    for (const f of files) {
      let name;
      if (f.vendor_key) {
        if (!need99.has(f.vendor_key)) continue;
        const v = p.v.vendors.find(x => x.key === f.vendor_key);
        name = `W-9s/${safeName(v?.name || f.vendor_key)}${ext(f)}`; counts.w9++;
      } else if (f.tx_date) {
        name = `Receipts/${f.tx_date.slice(0, 7)}/${f.tx_date} ${safeName(f.payee || f.tx).slice(0, 50)} ${Math.abs(f.tx_amount).toFixed(2)}${ext(f)}`; counts.receipts++;
      } else if (f.statement_account) {
        name = `Statements/${safeName(f.statement_account)}/${safeName(f.filename)}`; counts.statements++;
      } else {
        name = `Other documents/${safeName(f.filename)}`; counts.other++;
      }
      const [{ data }] = await all('SELECT data FROM attachments WHERE id = $1', [f.id]); // one at a time, to keep memory low
      placed.push(await z.add(name, data, new Date(f.created_at)));
    }
    // Each owner's personal-return papers and checklist (owners and managers only).
    const ownerPack = can(req.role, 'settings') && b.kind !== 'personal' ? await ownersTax(b, year) : null;
    for (const o of ownerPack?.owners || []) {
      const dir = `Owners/${safeName(o.name)}`;
      for (const d of o.docs) {
        const [{ data }] = await all('SELECT data FROM attachments WHERE id = $1', [d.id]);
        await z.add(`${dir}/${safeName(d.filename)}`, data);
      }
      await z.add(`${dir}/1040 checklist ${year}.txt`, ownerChecklistText(o, year, o.data, o.docs,
        { share: o.fromBooks.share != null ? usd(o.fromBooks.share) : null, draws: usd(o.fromBooks.draws),
          drawsNote: ownerPack.unassignedDraws ? `${usd(ownerPack.unassignedDraws)} more in owner draws has no owner's name on it` : '' }));
    }
    const forms = p.v.vendors.filter(x => x.needs);
    const csvCell = s => /[",\n]/.test(String(s)) ? `"${String(s).replace(/"/g, '""')}"` : String(s);
    const csv = [['Payee', 'Form', 'Box', 'Amount', 'Paid by check, Zelle or bank', 'Paid by Cash App, Venmo or PayPal', 'W-9 on file', 'Categories'],
      ...forms.flatMap(x => [
        ...(x.forms.includes('1099-NEC') ? [[x.name, '1099-NEC', '1 Nonemployee compensation', r2(x.nec + x.app).toFixed(2), x.nec.toFixed(2), x.app.toFixed(2), x.w9 ? 'Yes' : 'No', x.categories.join('; ')]] : []),
        ...(x.forms.includes('1099-MISC') ? [[x.name, '1099-MISC', '1 Rents', x.misc.toFixed(2), x.misc.toFixed(2), '0.00', x.w9 ? 'Yes' : 'No', x.categories.join('; ')]] : []),
      ])].map(r => r.map(csvCell).join(',')).join('\r\n');
    const todo = p.ready.items.filter(i => !i.ok && !i.info);
    const notes = p.ready.items.filter(i => i.info && !i.ok);
    const undecided = p.toCheck.filter(t => OPEN.has(t.woK));
    const byClaude = p.toCheck.filter(t => t.woBy === 'claude'), byYou = p.toCheck.filter(t => t.woBy === 'you');
    const ded = list => usd(list.reduce((s, t) => s - t.amount * (t.share || 0), 0));
    const line = '-'.repeat(64);
    const loans = await all(`SELECT category, COALESCE(SUM(-amount) FILTER (WHERE amount < 0), 0)::float AS out, COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0)::float AS in
      FROM transactions WHERE book_id = $1 AND category IN ('Loans to others', 'Loans received', 'Deposits & escrow') AND date BETWEEN $2 AND $3 AND NOT voided GROUP BY category ORDER BY category`,
    [bookId, `${year}-01-01`, `${year}-12-31`]);
    const assets = await all(`SELECT date::text, NULLIF(payee, '') AS payee, description, -amount::float AS paid, note FROM transactions
      WHERE book_id = $1 AND category = 'Property & equipment purchases' AND amount < 0 AND date BETWEEN $2 AND $3 AND NOT voided ORDER BY date`, [bookId, `${year}-01-01`, `${year}-12-31`]);
    const giftRows = await all(`SELECT NULLIF(payee, '') AS payee, description, -amount::float AS paid FROM transactions
      WHERE book_id = $1 AND category = 'Charitable donations' AND amount < 0 AND date BETWEEN $2 AND $3 AND NOT voided`, [bookId, `${year}-01-01`, `${year}-12-31`]);
    const giftMap = new Map();
    for (const g of giftRows) {
      const k = merchantKey(g.payee || g.description) || g.description;
      const x = giftMap.get(k) || { who: g.payee || payeeName(g.description) || g.description, total: 0, n: 0, big: 0 };
      x.total += g.paid; x.n++; if (g.paid >= 250) x.big++;
      giftMap.set(k, x);
    }
    const gifts = [...giftMap.values()].sort((a, b) => b.total - a.total);
    const prof = cleanProfile(b.profile || {}), profGaps = profileGaps(prof);
    const readme = [
      `${b.legal_name || b.name}`, `Books for ${year}, prepared with Ledger on ${new Date().toISOString().slice(0, 10)}`,
      ...(b.address ? [b.address.replace(/\n/g, ', ')] : []), line,
      'BUSINESS PROFILE', line, ...profileRows(b, prof).map(([k, v]) => `${(k + ':').padEnd(26)} ${v}`),
      ...(prof.entity && !['sole', 'smllc'].includes(prof.entity) ? [`Note: the tax totals below use Schedule C lines; for a ${ENTITIES[prof.entity].replace(/ \(.*\)$/, '')} they map to that return.`] : []),
      ...(profGaps.length ? [`Not filled in yet: ${profGaps.join('; ')}.`] : []),
      ...(prof.notes ? ['', 'NOTES AND QUESTIONS FROM THE OWNER', line, ...prof.notes.split(/\r?\n/)] : []), line,
      closed ? `These books are CLOSED through ${bk.closed}: the figures can't change unless the owner reopens the year.`
        : 'These books are NOT closed yet, so figures may still change. Ask the owner to close the year once you have what you need.',
      '', `Gross income:   ${usd(p.tax.grossIncome)}`, `Deductions:     ${usd(p.tax.deductions)}   (meals at 50%)`, `Net profit:     ${usd(p.tax.netProfit)}`,
      '', 'IN THIS PACKAGE', line,
      `${base} books.xlsx`, '  Summary, profit & loss by month, Schedule C totals by line, every transaction (category, tax line,',
      '  write-off note, receipt), items still to sort, items to check, check register, invoices, 1099 list, file list.',
      `Receipts/          ${counts.receipts} file(s), one folder per month, named date, payee, amount.`,
      `Statements/        ${counts.statements} bank and card statement file(s) uploaded to Ledger, by account.`,
      `W-9s/              ${counts.w9} W-9 form(s) for payees on the 1099 list.`,
      `1099s.csv          ${forms.length} payee(s) at or over the $${p.v.threshold.toLocaleString()} threshold, with form, box and amount.`,
      ...(ownerPack?.owners.length ? [`Owners/            each owner's personal-return (1040) checklist and the documents they uploaded.`] : []),
      ...(counts.other ? [`Other documents/   ${counts.other} other file(s) uploaded in ${year}.`] : []),
      '', 'ACCOUNTS', line, ...p.ready.accounts.map(a => `${a.account}: ${a.count} transactions${a.missing.length ? `; NO TRANSACTIONS in ${a.missing.map(m => MON[m - 1]).join(', ')}` : ', every month'}`),
      ...(ownerPack?.owners.length ? ['', "OWNERS' PERSONAL RETURNS (Form 1040)", line,
        ...ownerPack.owners.map(o => `- ${o.name}${o.pct != null ? ` (${o.pct}%)` : ''}: share of net profit ${o.fromBooks.share != null ? usd(o.fromBooks.share) : 'n/a'}, owner draws ${usd(o.fromBooks.draws)}; checklist ${o.progress.done} of ${o.progress.total} answered${o.progress.unsure ? `, ${o.progress.unsure} marked not sure` : ''}; ${o.docs.length} file(s).`),
        ...(ownerPack.unassignedDraws ? [`- ${usd(ownerPack.unassignedDraws)} in owner draws has no owner's name on it: ask the owners who received it.`] : [])] : []),
      '', 'STILL OPEN', line, ...(todo.length ? todo.map(i => `- ${i.title}${i.detail ? `. ${i.detail}` : ''}`) : ['- Nothing: every checklist item is done.']),
      ...notes.map(i => `- Note: ${i.title}${i.detail ? `. ${i.detail}` : ''}`),
      ...(assets.length ? ['', 'PROPERTY AND EQUIPMENT BOUGHT (not expensed here: to depreciate, or expense under Section 179 / bonus depreciation)', line,
        ...assets.map(x => `- ${x.date}  ${usd(x.paid)}  ${x.payee || x.description}${x.note ? `  (${x.note})` : ''}`),
        `  Total: ${usd(assets.reduce((s, x) => s + x.paid, 0))}. Land is never depreciated; buildings, vehicles and equipment are.`] : []),
      ...(loans.length ? ['', 'LOANS, DEPOSITS AND ESCROW (not income or expenses; for the balance sheet)', line,
        ...loans.map(x => `- ${x.category}: ${usd(x.out)} out, ${usd(x.in)} in during ${year}. Every line is on the Transactions sheet.`)] : []),
      ...(gifts.length ? ['', 'CHARITABLE DONATIONS (not on Schedule C: for Schedule A, or the K-1 for an S-corp or partnership)', line,
        ...gifts.map(x => `- ${x.who}: ${usd(x.total)} in ${x.n} gift${x.n === 1 ? '' : 's'}${x.big ? ` (${x.big} of $250 or more: a written acknowledgment from the charity is needed)` : ''}`),
        `  Total: ${usd(gifts.reduce((s, x) => s + x.total, 0))}`] : []),
      '', 'WRITE-OFF DECISIONS', line,
      `- ${byClaude.length} decided by Claude (${usd(byClaude.reduce((s, t) => s - t.amount, 0))} spent, ${ded(byClaude)} counted as deductible).`,
      `- ${byYou.length} decided by the owner (${usd(byYou.reduce((s, t) => s - t.amount, 0))} spent, ${ded(byYou)} counted as deductible).`,
      undecided.length ? `- ${undecided.length} still undecided (${usd(undecided.reduce((s, t) => s - t.amount, 0))}).` : '- None left undecided.',
      '  Each one is on the "Write-offs to check" sheet with the reason.',
      '- Card and payment-app processors report their own payments (1099-K); see the 1099s sheet for how each payee was paid.',
      '', 'Ledger keeps the books; it does not prepare or file tax returns or 1099s.',
    ].join('\r\n');
    await z.add('Read me first.txt', readme);
    await z.add(`${base} books.xlsx`, await buildXLSX(p.sheets));
    await z.add('1099s.csv', '\ufeff' + csv);
    await z.end();
  }

  // One workbook with everything the accountant usually asks for.
  async function buildPackage(req, year) {
    const bookId = req.book.id, from = `${year}-01-01`, to = `${year}-12-31`;
    const [ready, pnl, tax, v, txs, checks, invoices, files, cats] = await Promise.all([
      readiness(bookId, year, req.book.kind), reports.pnl(bookId, from, to, 'month'), reports.taxSummary(bookId, year), vendors1099(bookId, year),
      all(`SELECT t.date::text, t.description, t.payee, t.amount::float, t.category, t.guess, t.account, t.check_no, t.note, t.wo_decision,
          (SELECT string_agg(a.filename, ', ') FROM attachments a WHERE a.book_id = t.book_id AND a.transaction_id = t.id) AS receipt
        FROM transactions t WHERE t.book_id = $1 AND t.date BETWEEN $2 AND $3 AND NOT t.voided ORDER BY t.date, t.created_at`, [bookId, from, to]),
      all(`SELECT check_no, date::text, payee, -amount::float AS amount, category, note, account, cleared_on::text AS cleared,
          CASE WHEN voided THEN 'Void' WHEN cleared_on IS NOT NULL THEN 'Cleared' ELSE 'Outstanding' END AS status
        FROM transactions WHERE book_id = $1 AND check_no IS NOT NULL AND (date BETWEEN $2 AND $3 OR (cleared_on IS NULL AND date <= $3 AND NOT voided)) ORDER BY date, check_no`, [bookId, from, to]),
      all(`SELECT i.*, i.issue_date::text, i.due_date::text, c.name AS customer,
          COALESCE((SELECT SUM(quantity * unit_price) FROM invoice_lines l WHERE l.invoice_id = i.id), 0)::float AS total,
          COALESCE((SELECT SUM(amount) FROM invoice_payments p WHERE p.invoice_id = i.id AND p.date <= $3), 0)::float AS paid
        FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.book_id = $1 AND i.issue_date <= $3
          AND (i.issue_date >= $2 OR i.status <> 'void') ORDER BY i.issue_date, i.number`, [bookId, from, to]),
      all(`SELECT a.filename, a.kind, a.created_at::date::text AS uploaded, t.date::text AS tx_date, t.description AS tx, t.amount::float AS tx_amount
        FROM attachments a LEFT JOIN transactions t ON t.book_id = a.book_id AND t.id = a.transaction_id
        WHERE a.book_id = $1 AND (t.date BETWEEN $2 AND $3 OR (t.id IS NULL AND EXTRACT(YEAR FROM a.created_at) = $4))
        ORDER BY COALESCE(t.date, a.created_at::date)`, [bookId, from, to, Number(year)]),
      all('SELECT name, kind, tax_line FROM categories WHERE book_id = $1', [bookId]),
    ]);
    const taxLine = Object.fromEntries(cats.map(c => [c.name, c.tax_line]));
    const catOf = Object.fromEntries(cats.map(c => [c.name, c]));
    for (const t of txs) {
      const w = writeOff(t, catOf[t.category], req.book.kind);
      t.month = t.date.slice(0, 7); t.wo = w?.label || ''; t.why = w?.why || ''; t.woK = w?.k; t.woBy = w?.by; t.share = w?.share;
    }
    const toCheck = txs.filter(t => t.amount < 0 && (OPEN.has(t.woK) || ['no', 'sort', 'part'].includes(t.woK) || t.woBy));
    const b = req.book;
    const months = pnl.periods;
    const pl = (label, values, bold) => ({ label, _bold: bold, ...Object.fromEntries([...months, 'total'].map(k => [k, values[k] ?? 0])) });
    const openInv = invoices.filter(i => i.status !== 'void' && i.total - i.paid > 0.004);
    const sheets = [
      { name: 'Summary', columns: [{ header: `${b.legal_name || b.name}: year-end package for ${year}`, key: 'a', width: 46 }, { header: '', key: 'b', width: 60 }],
        rows: [
          ...profileRows(b, cleanProfile(b.profile || {})).map(([a, v]) => ({ a, b: v })),
          ...(cleanProfile(b.profile || {}).notes ? [{}, { a: 'Notes and questions from the owner', b: cleanProfile(b.profile || {}).notes, _bold: true }] : []),
          { a: 'Tax year', b: year }, { a: 'Prepared', b: `${new Date().toISOString().slice(0, 10)} by Ledger. Figures are from the books as kept; not a tax return.` }, {},
          { a: 'Gross income', b: usd(tax.grossIncome), _bold: true }, { a: 'Deductions (meals at 50%)', b: usd(tax.deductions), _bold: true },
          { a: 'Net profit', b: usd(tax.netProfit), _bold: true }, {},
          { a: 'Accounts in these books', _bold: true }, ...ready.accounts.map(a => ({ a: a.account, b: `${a.count} transactions${a.missing.length ? `; nothing in ${a.missing.map(m => MON[m - 1]).join(', ')}` : ''}` })), {},
          { a: 'Checklist', _bold: true }, ...ready.items.map(i => ({ a: `${i.ok ? 'Done' : i.info ? 'Note' : 'To do'}: ${i.title}`, b: i.detail })), {},
          { a: 'Sheets in this file', _bold: true },
          ...[['Profit & loss', 'Income and expenses by month'], ['Schedule C', 'Totals by tax form line'], ['Transactions', `Every transaction in ${year}, with category and receipt`],
            ['Uncategorized', 'Transactions still to sort'], ['Write-offs to check', 'Write-off decisions (by Claude or the owner), items not deductible, and any still undecided'], ['Checks', 'Check register, including checks not yet cashed'], ['Invoices', 'Invoices and what was paid by Dec 31'],
            ['Balance sheet', 'Assets, liabilities and equity at Dec 31 (cash basis)'], ['Trial balance', 'Every account\'s debit or credit balance at Dec 31'],
            ['1099s', 'Payees who may need a 1099-NEC or 1099-MISC'], ['Receipts', 'Receipt and document files']].map(([a, d]) => ({ a, b: d })),
        ] },
      { name: 'Profit & loss', columns: [{ header: `${b.name}: ${year}`, key: 'label', width: 30 }, ...months.map(k => ({ header: MON[+k.slice(5) - 1], key: k, money: true, width: 12 })), { header: 'Total', key: 'total', money: true }],
        rows: [{ label: 'Income', _bold: true }, ...pnl.income.map(c => pl(c.name, { ...c.values, total: c.total })), pl('Total income', pnl.totals.income, true), {},
          { label: 'Expenses', _bold: true }, ...pnl.expenses.map(c => pl(c.name, { ...c.values, total: c.total })), pl('Total expenses', pnl.totals.expenses, true), {},
          pl('Net profit', pnl.totals.net, true)] },
      { name: 'Schedule C', columns: [{ header: 'Schedule C line', key: 'line', width: 44 }, { header: 'Categories', key: 'cats', width: 40 }, { header: 'Amount', key: 'amount', money: true }, { header: 'Deductible', key: 'deductible', money: true }],
        rows: [...tax.lines.map(l => ({ line: l.line, cats: l.categories.join(', '), amount: l.amount, deductible: l.kind === 'income' ? null : l.deductible })), {},
          { line: 'Gross income', amount: tax.grossIncome, _bold: true }, { line: 'Deductions', deductible: tax.deductions, _bold: true }, { line: 'Net profit', amount: tax.netProfit, _bold: true }] },
      txSheet('Transactions', txs, taxLine),
      txSheet('Uncategorized', txs.filter(t => ['Uncategorized', 'Checks & payments to review', 'Large items to sort'].includes(t.category)), taxLine),
      txSheet('Write-offs to check', toCheck, taxLine),
      { name: 'Checks', rows: checks, columns: [['Check #', 'check_no', 10], ['Date', 'date', 13], ['Pay to', 'payee', 30], ['Amount', 'amount', 14], ['Category', 'category', 24],
        ['Memo', 'note', 28], ['Account', 'account', 16], ['Status', 'status', 13], ['Cleared', 'cleared', 13]].map(([header, key, width]) => ({ header, key, width, money: key === 'amount', date: key === 'date' || key === 'cleared' })) },
      { name: 'Invoices', rows: [...invoices.map(i => ({ ...i, balance: r2(i.total - i.paid), state: STATE[invoiceStatus(i, i.total, i.paid)] })), {},
        { number: 'Owed to you at Dec 31', balance: r2(openInv.reduce((s, i) => s + i.total - i.paid, 0)), _bold: true }],
        columns: [['Invoice #', 'number', 22], ['Customer', 'customer', 28], ['Issued', 'issue_date', 13], ['Due', 'due_date', 13], ['Status', 'state', 12],
          ['Total', 'total', 14], ['Paid by Dec 31', 'paid', 15], ['Balance', 'balance', 14]].map(([header, key, width]) => ({ header, key, width, money: ['total', 'paid', 'balance'].includes(key), date: key.endsWith('_date') })) },
      { name: '1099s', rows: [...v.vendors.map(x => ({ ...x, form: x.forms.join(', ') || (x.status === 'exempt' ? 'Not needed' : `Under $${v.threshold.toLocaleString()}`), w9text: x.w9 ? 'Yes' : 'No', cats: x.categories.join(', '), how: x.methods.join(', ') })),
        ...(v.unnamedChecks.count ? [{}, { name: `${v.unnamedChecks.count} check(s) with no payee keyed in`, nec: v.unnamedChecks.total }] : []), {},
        { name: `Threshold for ${year}: $${v.threshold.toLocaleString()}. Card payments are reported by the card company (1099-K).` }],
        columns: [['Paid to', 'name', 34], ['Form', 'form', 20], ['Check, Zelle & bank', 'nec', 16], ['Rent (MISC)', 'misc', 14], ['Cash App, Venmo, PayPal', 'app', 16], ['Paid by card', 'card', 14],
          ['Paid by', 'how', 16], ['W-9 received', 'w9text', 12], ['Categories', 'cats', 34]]
          .map(([header, key, width]) => ({ header, key, width, money: ['nec', 'misc', 'app', 'card'].includes(key) })) },
      { name: 'Receipts', rows: files, columns: [['File', 'filename', 34], ['Type', 'kind', 10], ['Uploaded', 'uploaded', 13], ['Transaction date', 'tx_date', 15], ['Transaction', 'tx', 40], ['Amount', 'tx_amount', 14]]
        .map(([header, key, width]) => ({ header, key, width, money: key === 'tx_amount', date: key === 'uploaded' || key === 'tx_date' })) },
    ];
    try { sheets.splice(3, 0, ...balanceSheets(await balanceReport(pool, bookId, year), b.legal_name || b.name)); } catch (e) { console.error('balance sheet', e); }
    return { sheets, ready, tax, v, toCheck };
  }

  const txSheet = (name, rows, taxLine) => ({ name, rows: rows.map(t => ({ ...t, line: taxLine[t.category] || '' })),
    columns: [['Date', 'date', 13], ['Month', 'month', 9], ['Description', 'description', 42], ['Pay to', 'payee', 22], ['Amount', 'amount', 14], ['Category', 'category', 24], ['Tax line', 'line', 30],
      ['Write-off?', 'wo', 17], ['Why', 'why', 50], ['Account', 'account', 18], ['Check #', 'check_no', 9], ['Note', 'note', 24], ['Receipt', 'receipt', 26]].map(([header, key, width]) => ({ header, key, width, money: key === 'amount', date: key === 'date' })) });

  return r;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STATE = { draft: 'Draft', sent: 'Sent', partial: 'Partly paid', overdue: 'Overdue', paid: 'Paid', void: 'Void' };
