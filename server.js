import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.js';
import { categorize, merchantKey, normalize } from './lib/categorize.js';
import { parseCSV, parseOFX, parsePDFLines, pdfToLines, guessFlip } from './lib/parse.js';
import { aiEnabled, extractFromPDF, categorizeWithClaude } from './lib/ai.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp(db = openDb()) {
  const app = express();
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024, files: 40 } });
  app.use(express.json({ limit: '20mb' }));
  app.use(express.static(path.join(here, 'public')));

  const q = {
    categories: db.prepare('SELECT name, kind FROM categories ORDER BY sort, name'),
    rules: db.prepare('SELECT id, pattern, category, origin, created_at FROM rules ORDER BY created_at DESC, id DESC'),
    imports: db.prepare(`SELECT i.*, (SELECT COUNT(*) FROM transactions t WHERE t.import_id = i.id) AS remaining,
      (SELECT MIN(date) FROM transactions t WHERE t.import_id = i.id) AS first, (SELECT MAX(date) FROM transactions t WHERE t.import_id = i.id) AS last
      FROM imports i ORDER BY i.id DESC`),
    txns: db.prepare('SELECT id, account, date, description, amount, category, source, note, import_id FROM transactions ORDER BY date DESC, rowid DESC'),
    insertTx: db.prepare(`INSERT OR IGNORE INTO transactions (id, import_id, account, date, description, amount, category, source)
      VALUES (@id, @import_id, @account, @date, @description, @amount, @category, @source)`),
    setCat: db.prepare("UPDATE transactions SET category = ?, source = ? WHERE id = ?"),
    autoTxns: db.prepare("SELECT id, description, amount, category, source FROM transactions WHERE source != 'manual'"),
  };

  const categoryNames = () => q.categories.all().map(c => c.name);
  const userRules = () => q.rules.all().sort((a, b) => (a.origin === b.origin ? b.pattern.length - a.pattern.length : a.origin === 'you' ? -1 : 1));

  // File one transaction: rules first (source 'rule'), then keywords ('auto').
  function fileIt(desc, amount, rules) {
    const n = normalize(desc);
    const rule = rules.find(r => n.includes(r.pattern));
    if (rule) return { category: rule.category, source: rule.origin === 'claude' ? 'claude' : 'rule' };
    return { category: categorize(desc, amount, []), source: 'auto' };
  }

  // Re-file everything you haven't set by hand. Returns how many changed.
  function refile() {
    const rules = userRules();
    let changed = 0;
    db.transaction(() => {
      for (const t of q.autoTxns.all()) {
        const r = fileIt(t.description, t.amount, rules);
        if (r.category !== t.category || r.source !== t.source) { q.setCat.run(r.category, r.source, t.id); changed++; }
      }
    })();
    return changed;
  }

  app.get('/api/data', (req, res) => {
    res.json({
      ai: aiEnabled(),
      categories: q.categories.all(),
      rules: q.rules.all(),
      imports: q.imports.all(),
      transactions: q.txns.all(),
    });
  });

  // Step 1: read files, return what was found so you can check signs and account names.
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
        results.push({ name, account, rows: [], flip: false, error: 'Could not read this file: ' + e.message });
      }
    }
    res.json({ files: results });
  });

  // Step 2: save the checked rows. Duplicates (same account, date, amount, description) are skipped.
  app.post('/api/import', (req, res) => {
    const files = Array.isArray(req.body?.files) ? req.body.files : [];
    const rules = userRules();
    const summary = [];
    db.transaction(() => {
      for (const f of files) {
        const account = String(f.account || f.name || 'Account').slice(0, 80);
        const { lastInsertRowid: importId } = db.prepare('INSERT INTO imports (filename, account) VALUES (?, ?)').run(String(f.name || 'statement'), account);
        const seen = new Map();
        let added = 0, skipped = 0;
        for (const r of f.rows || []) {
          const amount = Math.round((f.flip ? -r.amount : r.amount) * 100) / 100;
          const date = String(r.date).slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amount) || !amount) continue;
          const description = String(r.description || '').slice(0, 300);
          const base = `${account.toLowerCase()}|${date}|${amount.toFixed(2)}|${normalize(description)}`;
          const n = (seen.get(base) || 0) + 1; // two identical coffees on one day are both real
          seen.set(base, n);
          const id = crypto.createHash('sha1').update(`${base}#${n}`).digest('hex').slice(0, 20);
          const filed = fileIt(description, amount, rules);
          const info = q.insertTx.run({ id, import_id: importId, account, date, description, amount, ...filed });
          info.changes ? added++ : skipped++;
        }
        db.prepare('UPDATE imports SET added = ?, skipped = ? WHERE id = ?').run(added, skipped, importId);
        if (!added) db.prepare('DELETE FROM imports WHERE id = ?').run(importId);
        summary.push({ name: f.name, account, added, skipped, importId: added ? Number(importId) : null });
      }
    })();
    res.json({ summary });
  });

  app.patch('/api/transactions/:id', (req, res) => {
    const { category, note } = req.body || {};
    if (category !== undefined) {
      if (!categoryNames().includes(category)) return res.status(400).json({ error: 'Unknown category' });
      q.setCat.run(category, 'manual', req.params.id);
    }
    if (note !== undefined) db.prepare('UPDATE transactions SET note = ? WHERE id = ?').run(String(note).slice(0, 500), req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/transactions/bulk', (req, res) => {
    const { ids, category, remove } = req.body || {};
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids required' });
    if (!remove && !categoryNames().includes(category)) return res.status(400).json({ error: 'Unknown category' });
    db.transaction(() => {
      for (const id of ids) remove ? db.prepare('DELETE FROM transactions WHERE id = ?').run(id) : q.setCat.run(category, 'manual', id);
    })();
    res.json({ ok: true });
  });

  // Put back a set of transactions exactly as they were (used by Undo).
  app.post('/api/transactions/restore', (req, res) => {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const up = db.prepare(`INSERT INTO transactions (id, import_id, account, date, description, amount, category, source, note)
      VALUES (@id, @import_id, @account, @date, @description, @amount, @category, @source, @note)
      ON CONFLICT(id) DO UPDATE SET category = excluded.category, source = excluded.source, note = excluded.note`);
    const importExists = db.prepare('SELECT 1 FROM imports WHERE id = ?');
    db.transaction(() => rows.forEach(r => up.run({ note: '', ...r, import_id: importExists.get(r.import_id) ? r.import_id : null })))();
    res.json({ ok: true });
  });

  app.delete('/api/transactions/:id', (req, res) => {
    db.prepare('DELETE FROM transactions WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  app.delete('/api/imports/:id', (req, res) => {
    db.prepare('DELETE FROM imports WHERE id = ?').run(req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/rules', (req, res) => {
    const pattern = normalize(req.body?.pattern);
    const { category } = req.body || {};
    if (pattern.length < 2) return res.status(400).json({ error: 'Enter at least two letters to match.' });
    if (!categoryNames().includes(category)) return res.status(400).json({ error: 'Unknown category' });
    db.prepare(`INSERT INTO rules (pattern, category, origin) VALUES (?, ?, 'you')
      ON CONFLICT(pattern) DO UPDATE SET category = excluded.category, origin = 'you'`).run(pattern, category);
    res.json({ ok: true, pattern, changed: refile() });
  });

  app.delete('/api/rules/:id', (req, res) => {
    db.prepare('DELETE FROM rules WHERE id = ?').run(req.params.id);
    res.json({ ok: true, changed: refile() });
  });

  app.post('/api/refile', (req, res) => res.json({ changed: refile() }));

  app.get('/api/suggest-rule', (req, res) => res.json({ pattern: merchantKey(req.query.description || '') }));

  app.post('/api/categories', (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 40);
    const kind = ['spend', 'income', 'transfer'].includes(req.body?.kind) ? req.body.kind : 'spend';
    if (!name) return res.status(400).json({ error: 'Name required' });
    const max = db.prepare('SELECT COALESCE(MAX(sort), 0) m FROM categories').get().m;
    db.prepare('INSERT OR IGNORE INTO categories (name, kind, sort) VALUES (?, ?, ?)').run(name, kind, max + 1);
    res.json({ ok: true });
  });

  app.delete('/api/categories/:name', (req, res) => {
    const name = req.params.name;
    if (['Uncategorized', 'Income', 'Transfers'].includes(name)) return res.status(400).json({ error: 'That one is built in.' });
    db.transaction(() => {
      db.prepare("UPDATE transactions SET category = 'Uncategorized', source = 'auto' WHERE category = ?").run(name);
      db.prepare('DELETE FROM rules WHERE category = ?').run(name);
      db.prepare('DELETE FROM categories WHERE name = ?').run(name);
    })();
    res.json({ ok: true, changed: refile() });
  });

  // Ask Claude to sort what's still Uncategorized, and remember its answers as rules.
  app.post('/api/ai/sort', async (req, res) => {
    if (!aiEnabled()) return res.status(400).json({ error: 'Claude is not set up. See the README.' });
    const todo = db.prepare("SELECT id, description, amount FROM transactions WHERE category = 'Uncategorized' AND source != 'manual'").all();
    const byKey = new Map();
    for (const t of todo) {
      const k = merchantKey(t.description);
      if (!byKey.has(k)) byKey.set(k, { key: k, description: t.description, amount: t.amount });
    }
    const uniq = [...byKey.values()];
    if (!uniq.length) return res.json({ sorted: 0, rules: 0 });
    try {
      const cats = await categorizeWithClaude(uniq, categoryNames());
      let rules = 0;
      const ins = db.prepare("INSERT OR IGNORE INTO rules (pattern, category, origin) VALUES (?, ?, 'claude')");
      db.transaction(() => uniq.forEach((u, i) => { if (cats[i] && u.key.length >= 3) rules += ins.run(u.key, cats[i]).changes; }))();
      const before = todo.length;
      refile();
      const after = db.prepare("SELECT COUNT(*) n FROM transactions WHERE category = 'Uncategorized'").get().n;
      res.json({ sorted: Math.max(0, before - after), rules });
    } catch (e) {
      console.error(e);
      res.status(502).json({ error: 'Claude request failed: ' + e.message });
    }
  });

  app.get('/api/export.csv', (req, res) => {
    const esc = v => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
    const lines = ['Date,Description,Amount,Category,Account,Note'];
    for (const t of q.txns.all()) lines.push([t.date, t.description, t.amount.toFixed(2), t.category, t.account, t.note].map(esc).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ledger-transactions.csv"');
    res.send(lines.join('\n'));
  });

  app.use((err, req, res, next) => {
    console.error(err);
    res.status(500).json({ error: err.message || 'Server error' });
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  createApp().listen(port, host, () => {
    console.log(`Ledger is running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(aiEnabled() ? 'Claude features: on' : 'Claude features: off (set ANTHROPIC_API_KEY or run `ant auth login` to turn on)');
  });
}
