// Connect a business to Square and keep its sales in the books.
import { Router } from 'express';
import crypto from 'node:crypto';
import { need } from '../lib/access.js';
import { tx } from '../lib/db.js';
import { seal, unseal, locations, dailyTotals, SquareError } from '../lib/square.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT = 'Square';
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const today = () => new Date().toISOString().slice(0, 10);
const fmtDay = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function squareRoutes(pool, ledger) {
  const r = Router();
  const B = '/api/b/:bookId/square';

  async function status(bookId) {
    const { rows: [i] } = await pool.query('SELECT account_name, settings, synced_through::text, last_sync_at, last_error, created_at FROM integrations WHERE book_id = $1 AND provider = $2', [bookId, 'square']);
    if (!i) return { connected: false };
    const { rows: [n] } = await pool.query("SELECT COUNT(*)::int n FROM transactions WHERE book_id = $1 AND id LIKE 'sq%'", [bookId]);
    return { connected: true, ...i, transactions: n.n };
  }

  // Writes one transaction per day per kind (sales, fees, refunds, payouts).
  // Re-syncing a day replaces its numbers; a category someone changed by hand is kept.
  async function sync(bookId, { from } = {}) {
    const { rows: [i] } = await pool.query('SELECT * FROM integrations WHERE book_id = $1 AND provider = $2', [bookId, 'square']);
    if (!i) throw Object.assign(new Error('Square is not connected.'), { status: 400, expose: true });
    if (!ISO.test(String(from))) {
      if (i.synced_through) from = addDays(String(i.synced_through).slice(0, 10), -3);
      else {
        const { rows: [m] } = await pool.query('SELECT MIN(date)::text d FROM transactions WHERE book_id = $1', [bookId]);
        from = m.d && m.d < today() ? m.d.slice(0, 8) + '01' : `${new Date().getFullYear()}-01-01`;
      }
    }
    const to = today();
    let result;
    try {
      let token;
      try { token = unseal(i.secret); } catch { throw new SquareError('The saved Square token can no longer be read. Disconnect and connect Square again.'); }
      result = await dailyTotals(token, from, to);
    }
    catch (e) {
      await pool.query('UPDATE integrations SET last_error = $3 WHERE book_id = $1 AND provider = $2', [bookId, 'square', e.message]);
      if (e instanceof SquareError) throw Object.assign(e, { status: 502, expose: true });
      throw e;
    }
    const names = await ledger.categoryNames(bookId);
    const pick = (...c) => c.find(x => names.includes(x)) || 'Uncategorized';
    const cat = { sales: pick('Sales', 'Income'), refunds: pick('Sales', 'Income'), fees: pick('Bank fees', 'Fees & interest', 'Other expenses'), payouts: pick('Transfers') };
    const rows = [];
    for (const [d, x] of Object.entries(result.days)) {
      if (x.sales) rows.push([d, 'sales', x.sales, `Square sales ${fmtDay(d)} (${x.count} payment${x.count === 1 ? '' : 's'})`]);
      if (x.refunds) rows.push([d, 'refunds', -x.refunds, `Square refunds ${fmtDay(d)}`]);
      if (x.fees) rows.push([d, 'fees', -x.fees, `Square processing fees ${fmtDay(d)}`]);
      if (x.payouts) rows.push([d, 'payouts', -x.payouts, `Square payout to bank ${fmtDay(d)}`]);
    }
    const id = (d, k) => 'sq' + crypto.createHash('sha1').update(`${bookId}|${k}|${d}`).digest('hex').slice(0, 18);
    const changed = await tx(pool, async c => {
      const ids = rows.map(([d, k]) => id(d, k));
      await c.query(`DELETE FROM transactions WHERE book_id = $1 AND id LIKE 'sq%' AND date BETWEEN $2 AND $3 AND NOT (id = ANY($4::text[]))`, [bookId, from, to, ids]);
      if (rows.length) {
        await c.query(`INSERT INTO transactions (book_id, id, account, date, description, amount, category, source)
          SELECT $1, v.id, $2, v.d, v.descr, v.amt, v.cat, 'manual' FROM unnest($3::text[], $4::date[], $5::text[], $6::numeric[], $7::text[]) AS v(id, d, descr, amt, cat)
          ON CONFLICT (book_id, id) DO UPDATE SET amount = excluded.amount, description = excluded.description`,
          [bookId, ACCOUNT, ids, rows.map(x => x[0]), rows.map(x => x[3]), rows.map(x => x[2]), rows.map(x => cat[x[1]])]);
      }
      await c.query(`UPDATE integrations SET synced_through = $3, last_sync_at = now(), last_error = NULL,
        settings = jsonb_set(settings, '{locations}', $4::jsonb) WHERE book_id = $1 AND provider = $2`,
        [bookId, 'square', to, JSON.stringify(result.locations.map(l => l.name))]);
      return rows.length;
    });
    const sum = k => Object.values(result.days).reduce((s, x) => s + x[k], 0);
    return { from, to, days: Object.keys(result.days).length, entries: changed, sales: Math.round(sum('sales') * 100) / 100, fees: Math.round(sum('fees') * 100) / 100 };
  }
  r.sync = sync;

  r.get(B, async (req, res) => res.json(await status(req.book.id)));

  r.post(B, need('settings'), async (req, res) => {
    const token = String(req.body?.token || '').trim();
    if (token.length < 20 || /\s/.test(token)) return res.status(400).json({ error: 'Paste the whole access token from Square.' });
    let locs;
    try { locs = await locations(token); }
    catch (e) { if (e instanceof SquareError) return res.status(400).json({ error: e.message }); throw e; }
    const name = locs[0]?.business_name || locs[0]?.name || 'Square';
    await pool.query(`INSERT INTO integrations (book_id, provider, secret, account_name, settings, connected_by) VALUES ($1, 'square', $2, $3, $4, $5)
      ON CONFLICT (book_id, provider) DO UPDATE SET secret = excluded.secret, account_name = excluded.account_name, settings = excluded.settings, last_error = NULL, connected_by = excluded.connected_by`,
      [req.book.id, seal(token), name, JSON.stringify({ locations: locs.map(l => l.name) }), req.user.id]);
    // Square payouts arrive in the bank as deposits from "Square Inc". The sales
    // are already counted from Square, so those deposits are transfers.
    await pool.query(`INSERT INTO rules (book_id, pattern, category, origin) VALUES ($1, 'square inc', 'Transfers', 'you') ON CONFLICT (book_id, pattern) DO NOTHING`, [req.book.id]);
    await ledger.refile(req.book.id);
    let summary = null, error = null;
    try { summary = await sync(req.book.id, { from: req.body?.from }); } catch (e) { error = e.expose ? e.message : 'The first sync failed. Try "Sync now".'; if (!e.expose) console.error(e); }
    res.json({ ok: true, account_name: name, summary, error });
  });

  r.post(`${B}/sync`, async (req, res) => res.json(await sync(req.book.id, { from: req.body?.from })));

  r.delete(B, need('settings'), async (req, res) => {
    await pool.query("DELETE FROM integrations WHERE book_id = $1 AND provider = 'square'", [req.book.id]);
    if (req.body?.removeTransactions) await pool.query("DELETE FROM transactions WHERE book_id = $1 AND id LIKE 'sq%'", [req.book.id]);
    res.json({ ok: true });
  });

  return r;
}

// Keep every connected business up to date in the background.
export function startSquareSync(pool, router, everyMs = 6 * 3600 * 1000) {
  const run = async () => {
    const { rows } = await pool.query("SELECT book_id FROM integrations WHERE provider = 'square'").catch(() => ({ rows: [] }));
    for (const { book_id } of rows) await router.sync(book_id).catch(e => console.warn(`Square sync for book ${book_id}:`, e.message));
  };
  setTimeout(run, 60 * 1000).unref();
  setInterval(run, everyMs).unref();
}
