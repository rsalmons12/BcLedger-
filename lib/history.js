// Undo for everything: each change to a business is recorded as what it changed
// (the rows as they were before, and the rows it added), so any recent change can be
// put back from the History list. Undoing is itself a change, so it can be undone too.
import { Router } from 'express';
import { tx } from './db.js';

// Tables an action can change, in the order rows are put back (parents first).
const TABLES = [
  { name: 'imports', key: 'id' },
  { name: 'transactions', key: 'id' },
  { name: 'rules', key: 'id' },
  { name: 'vendors', key: 'key' },
  { name: 'payee_links', key: 'key' },
];
const KEEP = 100; // changes kept per business

// Requests that don't change the books, or change things history doesn't cover.
const SKIP = /\/(preview|statements|members|invites|categories|budgets|profile|close|reopen|square\/(connect|disconnect)|attachments\/\d+\/file)(\/|$)/;

async function snapshot(db, bookId) {
  const out = {};
  for (const t of TABLES) {
    const { rows } = await db.query(`SELECT ${t.key}::text AS k, to_jsonb(x) AS j FROM ${t.name} x WHERE book_id = $1`, [bookId]);
    out[t.name] = new Map(rows.map(r => [r.k, r.j]));
  }
  return out;
}

function diff(before, after) {
  const d = {};
  let changed = 0, added = 0, removed = 0;
  for (const t of TABLES) {
    const b = before[t.name], a = after[t.name];
    const prev = [], add = [];
    for (const [k, row] of b) {
      const now = a.get(k);
      if (!now) { prev.push(row); if (t.name === 'transactions') removed++; }
      else if (JSON.stringify(now) !== JSON.stringify(row)) { prev.push(row); if (t.name === 'transactions') changed++; }
    }
    for (const k of a.keys()) if (!b.has(k)) { add.push(k); if (t.name === 'transactions') added++; }
    if (prev.length || add.length) d[t.name] = { before: prev, added: add };
  }
  return Object.keys(d).length ? { tables: d, counts: { changed, added, removed } } : null;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function label(req) {
  const p = req.path.replace(/^\/api\/b\/\d+/, ''), m = req.method, b = req.body || {};
  if (p === '/import') return 'Imported statements';
  if (p === '/transactions/bulk') return b.remove ? 'Deleted transactions' : b.confirm ? 'Marked as looks right' : `Filed as ${b.category || 'a category'}`;
  if (p === '/transactions/restore') return 'Undo';
  if (p === '/transactions' && m === 'POST') return 'Added a transaction';
  if (/^\/transactions\/[^/]+\/writeoff$/.test(p) || p === '/ai/writeoff') return 'Write-off decision';
  if (/^\/transactions\/[^/]+$/.test(p) && b.flip) return 'Switched money in / money out';
  if (/^\/transactions\/[^/]+$/.test(p)) return b.category ? `Filed as ${b.category}${b.payee ? `, paid to ${b.payee}` : ''}` : b.note !== undefined ? 'Note' : 'Changed a transaction';
  if (/^\/imports\//.test(p)) return 'Removed a statement';
  if (/^\/rules/.test(p)) return m === 'DELETE' ? 'Deleted a rule' : 'Added a rule';
  if (/^\/checks/.test(p)) return /void/.test(p) ? 'Voided a check' : b.payee ? `Check #${b.check_no || ''} to ${b.payee}` : 'Check register';
  if (p === '/repair') return 'Fix my books';
  if (p === '/accounts/rename') return `Moved “${b.from}” to “${b.to}”`;
  if (/^\/contractors/.test(p)) return m === 'DELETE' ? 'Removed a contractor' : 'Added contractors';
  if (p === '/ai/sort') return 'Claude sorted';
  if (p === '/yearend/finish') return 'Claude finished the year';
  if (p === '/autopilot') return 'Claude did the work (Let Claude do it)';
  if (/^\/review/.test(p)) return 'Claude\'s check';
  if (/^\/attachments/.test(p)) return 'Receipts & files';
  if (/^\/vendors/.test(p)) return '1099 list';
  if (/^\/invoices|^\/payments|^\/customers/.test(p)) return 'Invoices';
  if (/^\/square/.test(p)) return 'Square';
  return 'Change';
}

export function historyRoutes(pool) {
  const r = Router();
  const B = '/api/b/:bookId';

  // Wraps every change: snapshot before, and after the handler answers, record the difference.
  r.use(B, async (req, res, next) => {
    if (['GET', 'HEAD'].includes(req.method) || SKIP.test(req.path)) return next();
    const bookId = req.book.id;
    let before;
    try { before = await snapshot(pool, bookId); } catch (e) { console.error('history snapshot', e); return next(); }
    const json = res.json.bind(res);
    res.json = body => {
      if (res.statusCode >= 400) return json(body);
      (async () => {
        const d = diff(before, await snapshot(pool, bookId));
        if (!d) return null;
        const undoOf = req.undoOf || null;
        const { rows: [c] } = await pool.query(
          `INSERT INTO changes (book_id, user_id, label, data, counts, undo_of) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, label, counts`,
          [bookId, req.user.id, undoOf ? (/^Undid: /.test(req.undoLabel) ? req.undoLabel.replace(/^Undid: /, 'Redid: ') : `Undid: ${req.undoLabel.replace(/^Redid: /, '')}`) : label(req), { tables: d.tables }, d.counts, undoOf]);
        await pool.query(`DELETE FROM changes WHERE book_id = $1 AND id <= (SELECT id FROM changes WHERE book_id = $1 ORDER BY id DESC OFFSET ${KEEP} LIMIT 1)`, [bookId]);
        return c;
      })().then(c => json(c && body && typeof body === 'object' && !Array.isArray(body) ? { ...body, _change: c } : body),
        e => { console.error('history', e); json(body); });
      return res;
    };
    next();
  });

  r.get(`${B}/history`, async (req, res) => {
    const { rows } = await pool.query(`SELECT c.id, c.label, c.counts, c.created_at, c.undone_at, c.undo_of, u.email AS who
      FROM changes c LEFT JOIN users u ON u.id = c.user_id WHERE c.book_id = $1 ORDER BY c.id DESC LIMIT 100`, [req.book.id]);
    res.json({ changes: rows });
  });

  // Put the books back the way they were before that change.
  r.post(`${B}/history/:id/undo`, async (req, res) => {
    const bookId = req.book.id;
    const { rows: [c] } = await pool.query('SELECT * FROM changes WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, bookId]);
    if (!c) return res.status(404).json({ error: 'That change is no longer in the history.' });
    if (c.undone_at) return res.status(409).json({ error: 'That change was already undone.' });
    const t = c.data.tables || {};
    await tx(pool, async db => {
      // Take out what it added (children first), then put back what it changed or removed.
      for (const { name, key } of [...TABLES].reverse()) {
        const added = t[name]?.added || [];
        if (added.length) await db.query(`DELETE FROM ${name} WHERE book_id = $1 AND ${key}::text = ANY($2::text[])`, [bookId, added]);
      }
      for (const { name, key } of TABLES) {
        const rows = t[name]?.before || [];
        if (!rows.length) continue;
        const keys = rows.map(x => String(x[key]));
        if (name === 'imports') {
          // Never delete an import here: its transactions would go with it.
          const cols = Object.keys(rows[0]);
          await db.query(`INSERT INTO imports (${cols.join(', ')}) SELECT ${cols.join(', ')} FROM jsonb_populate_recordset(NULL::imports, $1::jsonb)
            ON CONFLICT (id) DO UPDATE SET ${cols.filter(k => k !== 'id').map(k => `${k} = excluded.${k}`).join(', ')}`, [JSON.stringify(rows)]);
          continue;
        }
        if (name === 'rules') await db.query('DELETE FROM rules WHERE book_id = $1 AND (id::text = ANY($2::text[]) OR pattern = ANY($3::text[]))', [bookId, keys, rows.map(x => x.pattern)]);
        else await db.query(`DELETE FROM ${name} WHERE book_id = $1 AND ${key}::text = ANY($2::text[])`, [bookId, keys]);
        await db.query(`INSERT INTO ${name} SELECT * FROM jsonb_populate_recordset(NULL::${name}, $1::jsonb)`, [JSON.stringify(rows)]);
      }
      await db.query('UPDATE changes SET undone_at = now() WHERE id = $1', [c.id]);
      // Undoing an undo: the original change is back in effect.
      if (c.undo_of) await db.query('UPDATE changes SET undone_at = NULL WHERE id = $1 AND book_id = $2', [c.undo_of, bookId]);
    });
    req.undoOf = c.id; req.undoLabel = c.label;
    res.json({ ok: true, label: c.label });
  });

  return r;
}
