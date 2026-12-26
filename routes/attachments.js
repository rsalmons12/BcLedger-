// Receipts, checks and other documents: stored in Postgres, read by Claude
// when it's set up, and matched to bank transactions.
import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { aiEnabled, canRead, readDocument } from '../lib/ai.js';
import { readTable } from '../lib/table.js';
import { can } from '../lib/access.js';

const MAX = 15 * 1024 * 1024;
const INLINE = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];
const KINDS = ['receipt', 'check', 'document'];
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Work out the real type from the first bytes; never trust the browser's label.
// Office and text files are labelled from their name; they're always served as downloads.
const BY_EXT = {
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.xls': 'application/vnd.ms-excel', '.doc': 'application/msword',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.txt': 'text/plain', '.zip': 'application/zip',
};
export const isSpreadsheet = (mime, name = '') => /spreadsheetml|text\/csv|tab-separated/.test(mime) || /\.(csv|tsv|xlsx)$/i.test(name);

export function sniff(buf, fallback, filename = '') {
  const ext = (String(filename).match(/\.[a-z0-9]+$/i) || [''])[0].toLowerCase();
  const h = buf.subarray(0, 12);
  if (h[0] === 0xff && h[1] === 0xd8) return 'image/jpeg';
  if (h.subarray(0, 4).toString('hex') === '89504e47') return 'image/png';
  if (h.subarray(0, 3).toString() === 'GIF') return 'image/gif';
  if (h.subarray(0, 4).toString() === 'RIFF' && h.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (h.subarray(0, 4).toString() === '%PDF') return 'application/pdf';
  if (/^image\/hei[cf]$/.test(fallback)) return fallback;
  if (BY_EXT[ext]) return BY_EXT[ext];
  return 'application/octet-stream';
}

export function attachmentsRoutes(pool, ledger) {
  const r = Router();
  const B = '/api/b/:bookId';
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX, files: 20 } });
  const LIST = `SELECT a.id, a.kind, a.filename, a.mime, a.size, a.transaction_id, a.invoice_id, a.extracted, a.note, a.created_at,
      u.email AS uploaded_by, t.date::text AS tx_date, t.description AS tx_description, t.amount::float AS tx_amount
    FROM attachments a LEFT JOIN users u ON u.id = a.uploaded_by
    LEFT JOIN transactions t ON t.book_id = a.book_id AND t.id = a.transaction_id`;

  // Transactions that look like this receipt or check: same amount, near the
  // date, nothing attached yet. A check number in the description wins.
  async function suggest(bookId, ex) {
    if (!ex || !(ex.total > 0)) return [];
    const params = [bookId, ex.total];
    let dateCond = '';
    if (ex.date) { params.push(addDays(ex.date, -5), addDays(ex.date, ex.kind === 'check' ? 45 : 7)); dateCond = 'AND t.date BETWEEN $3 AND $4'; }
    const { rows } = await pool.query(`SELECT t.id, t.date::text, t.description, t.amount::float, t.account, t.category FROM transactions t
      WHERE t.book_id = $1 AND abs(t.amount) = $2 ${dateCond}
        AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.book_id = t.book_id AND a.transaction_id = t.id)
      ORDER BY t.date LIMIT 20`, params);
    const num = (ex.check_number || '').replace(/\D/g, '');
    const vendor = (ex.vendor || '').toLowerCase().split(/\W+/).filter(w => w.length > 2);
    const score = t => {
      const d = t.description.toLowerCase();
      let s = 0;
      if (num && new RegExp(`\\b0*${num}\\b`).test(d)) s += 10;
      if (vendor.some(w => d.includes(w))) s += 5;
      if (t.amount < 0) s += 1;
      if (ex.date) s -= Math.abs(Date.parse(t.date) - Date.parse(ex.date)) / 864e5 / 10;
      return s;
    };
    return rows.map(t => ({ ...t, score: score(t) })).sort((a, b) => b.score - a.score).slice(0, 5);
  }

  async function linkable(bookId, txId) {
    if (!txId) return null;
    const { rows: [t] } = await pool.query('SELECT id FROM transactions WHERE book_id = $1 AND id = $2', [bookId, String(txId)]);
    return t ? t.id : null;
  }

  r.get(`${B}/attachments`, async (req, res) => {
    const params = [req.book.id];
    // Statement files kept for the accountant's package aren't listed with receipts.
    // Owners' personal tax papers are kept apart, on the CPA review tab.
    let where = (req.query.statements === '1' ? 'a.book_id = $1 AND a.statement_account IS NOT NULL' : 'a.book_id = $1 AND a.statement_account IS NULL') + ' AND a.owner_doc IS NULL';
    if (req.query.transaction_id) { params.push(String(req.query.transaction_id)); where += ` AND a.transaction_id = $${params.length}`; }
    if (KINDS.includes(req.query.kind)) { params.push(req.query.kind); where += ` AND a.kind = $${params.length}`; }
    if (req.query.unlinked === '1') where += ' AND a.transaction_id IS NULL';
    const { rows } = await pool.query(`${LIST} WHERE ${where} ORDER BY a.created_at DESC, a.id DESC LIMIT 500`, params);
    res.json({ attachments: rows, ai: aiEnabled() });
  });

  r.post(`${B}/attachments`, upload.array('files'), async (req, res) => {
    const bookId = req.book.id;
    const txId = await linkable(bookId, req.body?.transaction_id);
    const { rows: catRows } = await pool.query('SELECT name FROM categories WHERE book_id = $1 ORDER BY sort', [bookId]);
    const categories = catRows.map(c => c.name);
    const out = [];
    for (const f of req.files || []) {
      const filename = Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 200) || 'file';
      const mime = sniff(f.buffer, f.mimetype, filename);
      let extracted = null, readError = null;
      if (aiEnabled() && canRead(mime)) {
        try { extracted = await readDocument(f.buffer, mime, categories); }
        catch (e) { console.warn('Could not read attachment:', e.message); readError = 'Claude could not read this one. You can still link it by hand.'; }
      }
      const kind = KINDS.includes(req.body?.kind) && req.body.kind !== 'document' ? req.body.kind : (extracted?.kind || req.body?.kind || 'document');
      const { rows: [a] } = await pool.query(
        `INSERT INTO attachments (book_id, kind, filename, mime, size, data, transaction_id, extracted, note, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [bookId, KINDS.includes(kind) ? kind : 'document', filename, mime, f.size, f.buffer, txId, extracted, String(req.body?.note || '').slice(0, 500), req.user.id]);
      const ex = extracted ? { ...extracted, kind } : null;
      let linked = txId, matches = txId ? [] : await suggest(bookId, ex), named = null;
      // A check whose number and amount match exactly one bank line: attach it there.
      const sure = matches.filter(m => m.score >= 10);
      if (!linked && kind === 'check' && sure.length === 1) {
        linked = sure[0].id; matches = [];
        await pool.query('UPDATE attachments SET transaction_id = $2 WHERE id = $1', [a.id, linked]);
      }
      if (linked && kind === 'check' && extracted?.vendor) named = await ledger?.nameCheck(bookId, linked, extracted.vendor, extracted.memo);
      out.push({ id: a.id, filename, kind, extracted, readError, transaction_id: linked, autoLinked: linked && !txId, named, matches });
    }
    res.json({ uploaded: out });
  });

  r.get(`${B}/attachments/:id/matches`, async (req, res) => {
    const { rows: [a] } = await pool.query('SELECT kind, extracted FROM attachments WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, req.book.id]);
    if (!a) return res.status(404).json({ error: 'File not found.' });
    res.json({ matches: await suggest(req.book.id, a.extracted ? { ...a.extracted, kind: a.kind } : null) });
  });

  // Look inside a spreadsheet without downloading it.
  r.get(`${B}/attachments/:id/table`, async (req, res) => {
    const { rows: [a] } = await pool.query('SELECT filename, mime, data FROM attachments WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, req.book.id]);
    if (!a) return res.status(404).json({ error: 'File not found.' });
    if (!isSpreadsheet(a.mime, a.filename)) return res.status(400).json({ error: 'Only spreadsheets can be previewed.' });
    const table = await readTable(a.data, a.filename).catch(() => null);
    if (!table) return res.status(400).json({ error: 'This spreadsheet could not be read.' });
    const width = Math.min(30, Math.max(0, ...table.slice(0, 200).map(r => r.length)));
    res.json({ rows: table.slice(0, 200).map(r => Array.from({ length: width }, (_, i) => String(r[i] ?? '').slice(0, 80))), total: table.length });
  });

  r.get(`${B}/attachments/:id/file`, async (req, res) => {
    const { rows: [a] } = await pool.query('SELECT filename, mime, data, owner_doc FROM attachments WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, req.book.id]);
    if (!a || (a.owner_doc && !can(req.role, 'settings'))) return res.status(404).send('Not found');
    const inline = INLINE.includes(a.mime) && req.query.download !== '1';
    res.set({
      'Content-Type': INLINE.includes(a.mime) ? a.mime : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    });
    // Images get a locked-down page; PDFs need the browser's own viewer.
    if (a.mime !== 'application/pdf') res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.send(a.data);
  });

  r.patch(`${B}/attachments/:id`, async (req, res) => {
    const bookId = req.book.id, id = Number(req.params.id) || 0;
    const { rows: [a] } = await pool.query('SELECT id FROM attachments WHERE id = $1 AND book_id = $2', [id, bookId]);
    if (!a) return res.status(404).json({ error: 'File not found.' });
    if (req.body?.transaction_id !== undefined) {
      const txId = req.body.transaction_id ? await linkable(bookId, req.body.transaction_id) : null;
      if (req.body.transaction_id && !txId) return res.status(400).json({ error: 'That transaction was not found.' });
      await pool.query('UPDATE attachments SET transaction_id = $2 WHERE id = $1', [id, txId]);
      const { rows: [x] } = await pool.query('SELECT kind, extracted FROM attachments WHERE id = $1', [id]);
      if (txId && x.kind === 'check' && x.extracted?.vendor) {
        const named = await ledger?.nameCheck(bookId, txId, x.extracted.vendor, x.extracted.memo);
        return res.json({ ok: true, named });
      }
    }
    if (KINDS.includes(req.body?.kind)) await pool.query('UPDATE attachments SET kind = $2 WHERE id = $1', [id, req.body.kind]);
    if (req.body?.note !== undefined) await pool.query('UPDATE attachments SET note = $2 WHERE id = $1', [id, String(req.body.note).slice(0, 500)]);
    res.json({ ok: true });
  });

  // A cash receipt with no bank line: turn it into a transaction and attach it.
  r.post(`${B}/attachments/:id/transaction`, async (req, res) => {
    const bookId = req.book.id, id = Number(req.params.id) || 0;
    const { rows: [a] } = await pool.query('SELECT * FROM attachments WHERE id = $1 AND book_id = $2', [id, bookId]);
    if (!a) return res.status(404).json({ error: 'File not found.' });
    const ex = a.extracted || {};
    const date = ISO.test(String(req.body?.date)) ? req.body.date : ex.date;
    const total = Math.abs(Number(req.body?.amount ?? ex.total));
    if (!ISO.test(String(date)) || !(total > 0)) return res.status(400).json({ error: 'Enter the date and amount.' });
    const description = String(req.body?.description || [ex.vendor, ex.check_number && `check ${ex.check_number}`].filter(Boolean).join(' ') || a.filename).slice(0, 300);
    const { rows: cats } = await pool.query('SELECT name FROM categories WHERE book_id = $1', [bookId]);
    const names = cats.map(c => c.name);
    const category = [req.body?.category, ex.category_hint].find(c => c && names.includes(c)) || 'Uncategorized';
    const txId = 'm' + crypto.randomBytes(9).toString('hex');
    await pool.query(`INSERT INTO transactions (book_id, id, account, date, description, amount, category, source, note)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'manual',$8)`,
      [bookId, txId, String(req.body?.account || (a.kind === 'check' ? 'Checks' : 'Cash')).slice(0, 80), date, description, -total, category, ex.memo || '']);
    await pool.query('UPDATE attachments SET transaction_id = $2 WHERE id = $1', [id, txId]);
    res.json({ ok: true, transaction_id: txId, category });
  });

  r.delete(`${B}/attachments/:id`, async (req, res) => {
    await pool.query(`DELETE FROM attachments WHERE id = $1 AND book_id = $2 AND (owner_doc IS NULL OR $3)`, [Number(req.params.id) || 0, req.book.id, can(req.role, 'settings')]);
    res.json({ ok: true });
  });

  return r;
}
