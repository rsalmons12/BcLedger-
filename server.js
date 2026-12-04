import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate, tx } from './lib/db.js';
import { authRoutes } from './lib/auth.js';
import { categorize, merchantKey, normalize } from './lib/categorize.js';
import { parseCSV, parseOFX, parsePDFLines, pdfToLines, guessFlip } from './lib/parse.js';
import { aiEnabled, extractFromPDF, categorizeWithClaude } from './lib/ai.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, 'public');
const SOURCES = ['auto', 'rule', 'claude', 'manual'];

export function createApp(pool) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY !== '0') app.set('trust proxy', 1); // the host's HTTPS proxy sits in front
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 40 } });

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(express.json({ limit: '20mb' }));

  app.get('/healthz', async (req, res) => { await pool.query('SELECT 1'); res.send('ok'); });
  authRoutes(app, pool);

  // Pages: the app needs a session, the sign-in page doesn't.
  app.get(['/', '/index.html'], (req, res) => (req.user ? res.sendFile(path.join(pub, 'index.html')) : res.redirect('/login')));
  app.get(['/login', '/login.html'], (req, res) => (req.user ? res.redirect('/') : res.sendFile(path.join(pub, 'login.html'))));
  app.use(express.static(pub, { index: false }));

  const all = async (sql, params) => (await pool.query(sql, params)).rows;
  const categories = uid => all('SELECT name, kind FROM categories WHERE user_id = $1 ORDER BY sort, name', [uid]);
  const categoryNames = async uid => (await categories(uid)).map(c => c.name);
  const rulesFor = uid => all('SELECT id, pattern, category, origin, created_at FROM rules WHERE user_id = $1 ORDER BY created_at DESC, id DESC', [uid]);
  const orderedRules = async uid => (await rulesFor(uid)).sort((a, b) => (a.origin === b.origin ? b.pattern.length - a.pattern.length : a.origin === 'you' ? -1 : 1));

  function fileIt(desc, amount, rules) {
    const n = normalize(desc);
    const rule = rules.find(r => n.includes(r.pattern));
    if (rule) return { category: rule.category, source: rule.origin === 'claude' ? 'claude' : 'rule' };
    return { category: categorize(desc, amount, []), source: 'auto' };
  }

  // Re-file everything the user hasn't set by hand. Returns how many changed.
  async function refile(uid, db = pool) {
    const rules = await orderedRules(uid);
    const { rows } = await db.query("SELECT id, description, amount, category, source FROM transactions WHERE user_id = $1 AND source != 'manual'", [uid]);
    const ids = [], cats = [], srcs = [];
    for (const t of rows) {
      const r = fileIt(t.description, t.amount, rules);
      if (r.category !== t.category || r.source !== t.source) { ids.push(t.id); cats.push(r.category); srcs.push(r.source); }
    }
    if (ids.length) {
      await db.query(`UPDATE transactions t SET category = v.c, source = v.s
        FROM unnest($2::text[], $3::text[], $4::text[]) AS v(id, c, s) WHERE t.user_id = $1 AND t.id = v.id`, [uid, ids, cats, srcs]);
    }
    return ids.length;
  }

  app.get('/api/data', async (req, res) => {
    const uid = req.user.id;
    const [cats, rules, imports, transactions] = await Promise.all([
      categories(uid),
      rulesFor(uid),
      all(`SELECT i.id, i.filename, i.account, i.added, i.skipped, i.created_at,
             COUNT(t.id)::int AS remaining, MIN(t.date) AS first, MAX(t.date) AS last
           FROM imports i LEFT JOIN transactions t ON t.import_id = i.id AND t.user_id = i.user_id
           WHERE i.user_id = $1 GROUP BY i.id ORDER BY i.id DESC`, [uid]),
      all(`SELECT id, account, date, description, amount, category, source, note, import_id
           FROM transactions WHERE user_id = $1 ORDER BY date DESC, created_at DESC, id`, [uid]),
    ]);
    res.json({ email: req.user.email, ai: aiEnabled(), categories: cats, rules, imports, transactions });
  });

  // Step 1: read files and return what was found, so signs and account names can be checked.
  app.post('/api/preview', upload.array('files'), async (req, res) => {
    const results = [];
    for (const f of req.files || []) {
      const name = Buffer.from(f.originalname, 'latin1').toString('utf8');
      const ext = path.extname(name).toLowerCase();
      const account = path.basename(name, ext).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      try {
        let parsed, method;
        if (ext === '.pdf' || f.mimetype === 'application/pdf') {
          if (aiEnabled()) {
            try {
              parsed = { rows: await extractFromPDF(f.buffer, name), hasDebitCredit: true };
              method = 'Read by Claude';
            } catch (e) {
              console.warn('Claude PDF read failed, falling back to text:', e.message);
            }
          }
          if (!parsed || !parsed.rows.length) {
            parsed = parsePDFLines(await pdfToLines(f.buffer));
            method = 'Read from PDF text';
          }
        } else {
          const text = f.buffer.toString('utf8');
          if (/<STMTTRN>|<OFX>/i.test(text)) { parsed = parseOFX(text); method = 'OFX/QFX'; }
          else { parsed = parseCSV(text); method = 'CSV'; }
        }
        const rows = parsed.rows.filter(r => r.date && Number.isFinite(r.amount) && r.amount !== 0);
        results.push({ name, account, method, rows, flip: guessFlip(rows, parsed.hasDebitCredit), error: rows.length ? null : 'No transactions found in this file.' });
      } catch (e) {
        console.error(e);
        results.push({ name, account, rows: [], flip: false, error: 'Could not read this file.' });
      }
    }
    res.json({ files: results });
  });

  // Step 2: save the checked rows. Duplicates (same account, date, amount, description) are skipped.
  app.post('/api/import', async (req, res) => {
    const uid = req.user.id;
    const files = Array.isArray(req.body?.files) ? req.body.files.slice(0, 40) : [];
    const rules = await orderedRules(uid);
    const summary = await tx(pool, async c => {
      const out = [];
      for (const f of files) {
        const account = String(f.account || f.name || 'Account').trim().slice(0, 80) || 'Account';
        const { rows: [imp] } = await c.query('INSERT INTO imports (user_id, filename, account) VALUES ($1, $2, $3) RETURNING id', [uid, String(f.name || 'statement').slice(0, 200), account]);
        const seen = new Map(), cols = { id: [], date: [], description: [], amount: [], category: [], source: [] };
        for (const r of (Array.isArray(f.rows) ? f.rows : []).slice(0, 20000)) {
          const amount = Math.round((f.flip ? -r.amount : r.amount) * 100) / 100;
          const date = String(r.date).slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amount) || !amount) continue;
          const description = String(r.description || '').slice(0, 300);
          const base = `${account.toLowerCase()}|${date}|${amount.toFixed(2)}|${normalize(description)}`;
          const n = (seen.get(base) || 0) + 1; // two identical coffees on one day are both real
          seen.set(base, n);
          const filed = fileIt(description, amount, rules);
          cols.id.push(crypto.createHash('sha1').update(`${base}#${n}`).digest('hex').slice(0, 20));
          cols.date.push(date); cols.description.push(description); cols.amount.push(amount);
          cols.category.push(filed.category); cols.source.push(filed.source);
        }
        const ins = cols.id.length ? await c.query(
          `INSERT INTO transactions (user_id, id, import_id, account, date, description, amount, category, source)
           SELECT $1, v.id, $2, $3, v.d, v.descr, v.amt, v.cat, v.src
           FROM unnest($4::text[], $5::date[], $6::text[], $7::numeric[], $8::text[], $9::text[]) AS v(id, d, descr, amt, cat, src)
           ON CONFLICT (user_id, id) DO NOTHING`,
          [uid, imp.id, account, cols.id, cols.date, cols.description, cols.amount, cols.category, cols.source]) : { rowCount: 0 };
        const added = ins.rowCount, skipped = cols.id.length - added;
        if (added) await c.query('UPDATE imports SET added = $1, skipped = $2 WHERE id = $3', [added, skipped, imp.id]);
        else await c.query('DELETE FROM imports WHERE id = $1', [imp.id]);
        out.push({ name: f.name, account, added, skipped, importId: added ? imp.id : null });
      }
      return out;
    });
    res.json({ summary });
  });

  app.patch('/api/transactions/:id', async (req, res) => {
    const uid = req.user.id;
    const { category, note } = req.body || {};
    if (category !== undefined) {
      if (!(await categoryNames(uid)).includes(category)) return res.status(400).json({ error: 'Unknown category' });
      await pool.query("UPDATE transactions SET category = $1, source = 'manual' WHERE user_id = $2 AND id = $3", [category, uid, req.params.id]);
    }
    if (note !== undefined) await pool.query('UPDATE transactions SET note = $1 WHERE user_id = $2 AND id = $3', [String(note).slice(0, 500), uid, req.params.id]);
    res.json({ ok: true });
  });

  app.post('/api/transactions/bulk', async (req, res) => {
    const uid = req.user.id;
    const { category, remove } = req.body || {};
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).slice(0, 20000) : null;
    if (!ids) return res.status(400).json({ error: 'ids required' });
    if (remove) await pool.query('DELETE FROM transactions WHERE user_id = $1 AND id = ANY($2::text[])', [uid, ids]);
    else {
      if (!(await categoryNames(uid)).includes(category)) return res.status(400).json({ error: 'Unknown category' });
      await pool.query("UPDATE transactions SET category = $1, source = 'manual' WHERE user_id = $2 AND id = ANY($3::text[])", [category, uid, ids]);
    }
    res.json({ ok: true });
  });

  // Put back transactions exactly as they were (used by Undo).
  app.post('/api/transactions/restore', async (req, res) => {
    const uid = req.user.id;
    const cats = new Set(await categoryNames(uid));
    const ownImports = new Set((await all('SELECT id FROM imports WHERE user_id = $1', [uid])).map(r => r.id));
    const rows = (Array.isArray(req.body?.rows) ? req.body.rows : []).slice(0, 20000)
      .filter(r => /^\d{4}-\d{2}-\d{2}$/.test(String(r.date)) && Number.isFinite(r.amount));
    if (rows.length) {
      await pool.query(
        `INSERT INTO transactions (user_id, id, import_id, account, date, description, amount, category, source, note)
         SELECT $1, v.id, v.imp, v.acct, v.d, v.descr, v.amt, v.cat, v.src, v.note
         FROM unnest($2::text[], $3::int[], $4::text[], $5::date[], $6::text[], $7::numeric[], $8::text[], $9::text[], $10::text[])
           AS v(id, imp, acct, d, descr, amt, cat, src, note)
         ON CONFLICT (user_id, id) DO UPDATE SET category = excluded.category, source = excluded.source, note = excluded.note`,
        [uid,
          rows.map(r => String(r.id).slice(0, 40)),
          rows.map(r => (ownImports.has(r.import_id) ? r.import_id : null)),
          rows.map(r => String(r.account || '').slice(0, 80)),
          rows.map(r => r.date),
          rows.map(r => String(r.description || '').slice(0, 300)),
          rows.map(r => r.amount),
          rows.map(r => (cats.has(r.category) ? r.category : 'Uncategorized')),
          rows.map(r => (SOURCES.includes(r.source) ? r.source : 'auto')),
          rows.map(r => String(r.note || '').slice(0, 500))]);
    }
    res.json({ ok: true });
  });

  app.delete('/api/imports/:id', async (req, res) => {
    await pool.query('DELETE FROM imports WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
    res.json({ ok: true });
  });

  app.post('/api/rules', async (req, res) => {
    const uid = req.user.id;
    const pattern = normalize(req.body?.pattern).slice(0, 100);
    const { category } = req.body || {};
    if (pattern.length < 2) return res.status(400).json({ error: 'Enter at least two letters to match.' });
    if (!(await categoryNames(uid)).includes(category)) return res.status(400).json({ error: 'Unknown category' });
    await pool.query(`INSERT INTO rules (user_id, pattern, category, origin) VALUES ($1, $2, $3, 'you')
      ON CONFLICT (user_id, pattern) DO UPDATE SET category = excluded.category, origin = 'you'`, [uid, pattern, category]);
    res.json({ ok: true, pattern, changed: await refile(uid) });
  });

  app.delete('/api/rules/:id', async (req, res) => {
    await pool.query('DELETE FROM rules WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
    res.json({ ok: true, changed: await refile(req.user.id) });
  });

  app.get('/api/suggest-rule', (req, res) => res.json({ pattern: merchantKey(String(req.query.description || '')) }));

  app.post('/api/categories', async (req, res) => {
    const uid = req.user.id;
    const name = String(req.body?.name || '').trim().slice(0, 40);
    const kind = ['spend', 'income', 'transfer'].includes(req.body?.kind) ? req.body.kind : 'spend';
    if (!name) return res.status(400).json({ error: 'Name required' });
    await pool.query(`INSERT INTO categories (user_id, name, kind, sort)
      SELECT $1, $2, $3, COALESCE(MAX(sort), 0) + 1 FROM categories WHERE user_id = $1 ON CONFLICT DO NOTHING`, [uid, name, kind]);
    res.json({ ok: true });
  });

  app.delete('/api/categories/:name', async (req, res) => {
    const uid = req.user.id, name = req.params.name;
    if (['Uncategorized', 'Income', 'Transfers'].includes(name)) return res.status(400).json({ error: 'That one is built in.' });
    const changed = await tx(pool, async c => {
      await c.query("UPDATE transactions SET category = 'Uncategorized', source = 'auto' WHERE user_id = $1 AND category = $2", [uid, name]);
      await c.query('DELETE FROM rules WHERE user_id = $1 AND category = $2', [uid, name]);
      await c.query('DELETE FROM categories WHERE user_id = $1 AND name = $2', [uid, name]);
      return 0;
    });
    res.json({ ok: true, changed: changed + await refile(uid) });
  });

  // Ask Claude to sort what's still Uncategorized, and remember its answers as rules.
  app.post('/api/ai/sort', async (req, res) => {
    const uid = req.user.id;
    if (!aiEnabled()) return res.status(400).json({ error: 'Claude is not set up on this server.' });
    const todo = await all("SELECT id, description, amount FROM transactions WHERE user_id = $1 AND category = 'Uncategorized' AND source != 'manual'", [uid]);
    const byKey = new Map();
    for (const t of todo) {
      const k = merchantKey(t.description);
      if (!byKey.has(k)) byKey.set(k, { key: k, description: t.description, amount: t.amount });
    }
    const uniq = [...byKey.values()].slice(0, 600);
    if (!uniq.length) return res.json({ sorted: 0, rules: 0 });
    let cats;
    try {
      cats = await categorizeWithClaude(uniq, await categoryNames(uid));
    } catch (e) {
      console.error(e);
      return res.status(502).json({ error: 'Claude request failed. Try again in a minute.' });
    }
    const keep = uniq.map((u, i) => [u.key, cats[i]]).filter(([k, c]) => c && k.length >= 3);
    const ins = keep.length ? await pool.query(
      `INSERT INTO rules (user_id, pattern, category, origin) SELECT $1, p, c, 'claude'
       FROM unnest($2::text[], $3::text[]) AS v(p, c) ON CONFLICT DO NOTHING`, [uid, keep.map(k => k[0]), keep.map(k => k[1])]) : { rowCount: 0 };
    await refile(uid);
    const { rows: [{ n }] } = await pool.query("SELECT COUNT(*)::int n FROM transactions WHERE user_id = $1 AND category = 'Uncategorized'", [uid]);
    res.json({ sorted: Math.max(0, todo.length - n), rules: ins.rowCount });
  });

  app.get('/api/export.csv', async (req, res) => {
    // Cells starting with = + - @ run as formulas in spreadsheet apps; prefix them.
    const esc = v => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s) && !/^-?\d/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const rows = await all('SELECT date, description, amount, category, account, note FROM transactions WHERE user_id = $1 ORDER BY date DESC, created_at DESC', [req.user.id]);
    const lines = ['Date,Description,Amount,Category,Account,Note', ...rows.map(t => [t.date, t.description, t.amount.toFixed(2), t.category, t.account, t.note].map(esc).join(','))];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ledger-transactions.csv"');
    res.send(lines.join('\n'));
  });

  app.use((err, req, res, next) => {
    console.error(err);
    res.status(err.status || 500).json({ error: err.status === 413 ? 'That file is too large.' : 'Something went wrong on the server.' });
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pool = createPool();
  await migrate(pool);
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  createApp(pool).listen(port, host, () => {
    console.log(`Ledger is running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(aiEnabled() ? 'Claude features: on' : 'Claude features: off (set ANTHROPIC_API_KEY to turn on)');
  });
}
