// Customers, invoices, payments, and the public invoice page clients open.
import { Router } from 'express';
import crypto from 'node:crypto';
import { tx } from '../lib/db.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const r2 = n => Math.round(n * 100) / 100;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// draft → sent → partial → paid; overdue when sent, unpaid and past due; void.
export function invoiceStatus(inv, total, paid) {
  if (inv.status === 'void') return 'void';
  if (total > 0 && paid >= total - 0.005) return 'paid';
  if (inv.status === 'draft') return 'draft';
  if (paid > 0) return inv.due_date < today() ? 'overdue' : 'partial';
  return inv.due_date < today() ? 'overdue' : 'sent';
}

export function invoicesRoutes(pool, loadBook, ledger) {
  const r = Router();
  const B = '/api/b/:bookId';
  const all = async (sql, p) => (await pool.query(sql, p)).rows;

  const SUMMARY = `
    SELECT i.*, c.name AS customer_name, c.email AS customer_email,
      COALESCE((SELECT SUM(quantity * unit_price) FROM invoice_lines l WHERE l.invoice_id = i.id), 0)::float AS total,
      COALESCE((SELECT SUM(amount) FROM invoice_payments p WHERE p.invoice_id = i.id), 0)::float AS paid
    FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id`;
  const shape = inv => {
    const total = r2(inv.total), paid = r2(inv.paid);
    return { ...inv, total, paid, balance: r2(total - paid), state: invoiceStatus(inv, total, paid) };
  };

  // Customers -----------------------------------------------------------
  r.get(`${B}/customers`, async (req, res) => {
    res.json({ customers: await all(`SELECT c.*, (SELECT COUNT(*)::int FROM invoices i WHERE i.customer_id = c.id) AS invoices
      FROM customers c WHERE book_id = $1 ORDER BY lower(name)`, [req.book.id]) });
  });

  const customerFields = b => ({
    name: String(b?.name || '').trim().slice(0, 120), email: String(b?.email || '').trim().slice(0, 200),
    phone: String(b?.phone || '').trim().slice(0, 40), address: String(b?.address || '').trim().slice(0, 600),
  });

  r.post(`${B}/customers`, async (req, res) => {
    const c = customerFields(req.body);
    if (!c.name) return res.status(400).json({ error: 'Customer name required.' });
    const { rows: [row] } = await pool.query('INSERT INTO customers (book_id, name, email, phone, address) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [req.book.id, c.name, c.email, c.phone, c.address]);
    res.json({ id: row.id });
  });

  r.patch(`${B}/customers/:id`, async (req, res) => {
    const c = customerFields(req.body);
    if (!c.name) return res.status(400).json({ error: 'Customer name required.' });
    await pool.query('UPDATE customers SET name=$3, email=$4, phone=$5, address=$6 WHERE id=$1 AND book_id=$2',
      [Number(req.params.id) || 0, req.book.id, c.name, c.email, c.phone, c.address]);
    res.json({ ok: true });
  });

  r.delete(`${B}/customers/:id`, async (req, res) => {
    await pool.query('DELETE FROM customers WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, req.book.id]);
    res.json({ ok: true });
  });

  // Invoices -------------------------------------------------------------
  r.get(`${B}/invoices`, async (req, res) => {
    const rows = (await all(`${SUMMARY} WHERE i.book_id = $1 ORDER BY i.issue_date DESC, i.id DESC`, [req.book.id])).map(shape);
    const open = rows.filter(i => ['sent', 'partial', 'overdue'].includes(i.state));
    res.json({
      invoices: rows,
      totals: {
        outstanding: r2(open.reduce((s, i) => s + i.balance, 0)),
        overdue: r2(open.filter(i => i.state === 'overdue').reduce((s, i) => s + i.balance, 0)),
        paidThisYear: r2((await all(`SELECT COALESCE(SUM(p.amount),0)::float s FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
          WHERE i.book_id = $1 AND p.date >= date_trunc('year', now())::date`, [req.book.id]))[0].s),
      },
    });
  });

  async function getInvoice(bookId, id) {
    const [inv] = await all(`${SUMMARY} WHERE i.book_id = $1 AND i.id = $2`, [bookId, id]);
    if (!inv) return null;
    const lines = await all('SELECT id, description, quantity::float, unit_price::float FROM invoice_lines WHERE invoice_id = $1 ORDER BY sort, id', [id]);
    const payments = await all('SELECT id, date::text, amount::float, method, transaction_id FROM invoice_payments WHERE invoice_id = $1 ORDER BY date, id', [id]);
    return { ...shape(inv), lines, payments };
  }

  r.get(`${B}/invoices/:id`, async (req, res) => {
    const inv = await getInvoice(req.book.id, Number(req.params.id) || 0);
    inv ? res.json({ invoice: inv }) : res.status(404).json({ error: 'Invoice not found.' });
  });

  function cleanLines(lines) {
    return (Array.isArray(lines) ? lines : []).slice(0, 200).map(l => ({
      description: String(l.description || '').slice(0, 500),
      quantity: r2(Number(l.quantity) || 0),
      unit_price: r2(Number(l.unit_price) || 0),
    })).filter(l => l.description || l.unit_price);
  }

  async function saveLines(c, invoiceId, lines) {
    await c.query('DELETE FROM invoice_lines WHERE invoice_id = $1', [invoiceId]);
    if (!lines.length) return;
    await c.query(`INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, sort)
      SELECT $1, d, q, p, s FROM unnest($2::text[], $3::numeric[], $4::numeric[], $5::int[]) AS v(d, q, p, s)`,
      [invoiceId, lines.map(l => l.description), lines.map(l => l.quantity), lines.map(l => l.unit_price), lines.map((_, i) => i)]);
  }

  async function customerFor(c, bookId, body) {
    if (body?.customer_id) {
      const { rows: [row] } = await c.query('SELECT id FROM customers WHERE id = $1 AND book_id = $2', [Number(body.customer_id), bookId]);
      if (row) return row.id;
    }
    const name = String(body?.customer_name || '').trim().slice(0, 120);
    if (!name) return null;
    const { rows: [found] } = await c.query('SELECT id FROM customers WHERE book_id = $1 AND lower(name) = lower($2)', [bookId, name]);
    if (found) return found.id;
    const { rows: [row] } = await c.query('INSERT INTO customers (book_id, name, email) VALUES ($1, $2, $3) RETURNING id',
      [bookId, name, String(body?.customer_email || '').trim().slice(0, 200)]);
    return row.id;
  }

  r.post(`${B}/invoices`, async (req, res) => {
    const bookId = req.book.id;
    const issue = ISO.test(String(req.body?.issue_date)) ? req.body.issue_date : today();
    const due = ISO.test(String(req.body?.due_date)) ? req.body.due_date : addDays(issue, 30);
    const lines = cleanLines(req.body?.lines);
    const id = await tx(pool, async c => {
      const customerId = await customerFor(c, bookId, req.body);
      if (!customerId) throw Object.assign(new Error('Pick or type a customer.'), { status: 400, expose: true });
      // Take the next number atomically.
      const { rows: [{ n }] } = await c.query('UPDATE books SET next_invoice_no = next_invoice_no + 1 WHERE id = $1 RETURNING next_invoice_no - 1 AS n', [bookId]);
      const number = String(req.body?.number || '').trim().slice(0, 30) || String(n);
      const { rows: [inv] } = await c.query(
        `INSERT INTO invoices (book_id, customer_id, number, issue_date, due_date, notes, share_token, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [bookId, customerId, number, issue, due, String(req.body?.notes || '').slice(0, 2000), crypto.randomBytes(18).toString('base64url'), req.user.id]);
      await saveLines(c, inv.id, lines);
      return inv.id;
    }).catch(e => { if (e.code === '23505') e = Object.assign(new Error('That invoice number is already used.'), { status: 409, expose: true }); throw e; });
    res.json({ id, invoice: await getInvoice(bookId, id) });
  });

  r.patch(`${B}/invoices/:id`, async (req, res) => {
    const bookId = req.book.id, id = Number(req.params.id) || 0;
    const inv = await getInvoice(bookId, id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.status === 'void') return res.status(400).json({ error: 'This invoice is void.' });
    await tx(pool, async c => {
      const customerId = (req.body?.customer_id || req.body?.customer_name) ? await customerFor(c, bookId, req.body) : inv.customer_id;
      await c.query('UPDATE invoices SET customer_id=$3, number=$4, issue_date=$5, due_date=$6, notes=$7 WHERE id=$1 AND book_id=$2', [
        id, bookId, customerId,
        String(req.body?.number ?? inv.number).trim().slice(0, 30) || inv.number,
        ISO.test(String(req.body?.issue_date)) ? req.body.issue_date : inv.issue_date,
        ISO.test(String(req.body?.due_date)) ? req.body.due_date : inv.due_date,
        req.body?.notes !== undefined ? String(req.body.notes).slice(0, 2000) : inv.notes]);
      if (req.body?.lines) await saveLines(c, id, cleanLines(req.body.lines));
    }).catch(e => { if (e.code === '23505') e = Object.assign(new Error('That invoice number is already used.'), { status: 409, expose: true }); throw e; });
    res.json({ invoice: await getInvoice(bookId, id) });
  });

  r.post(`${B}/invoices/:id/status`, async (req, res) => {
    const status = req.body?.status;
    if (!['draft', 'sent', 'void'].includes(status)) return res.status(400).json({ error: 'Unknown status.' });
    await pool.query('UPDATE invoices SET status = $3 WHERE id = $1 AND book_id = $2', [Number(req.params.id) || 0, req.book.id, status]);
    res.json({ ok: true });
  });

  r.delete(`${B}/invoices/:id`, async (req, res) => {
    const inv = await getInvoice(req.book.id, Number(req.params.id) || 0);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    if (inv.payments.length) return res.status(400).json({ error: 'This invoice has payments. Void it instead.' });
    await pool.query('DELETE FROM invoices WHERE id = $1 AND book_id = $2', [inv.id, req.book.id]);
    res.json({ ok: true });
  });

  // Payments -------------------------------------------------------------
  r.post(`${B}/invoices/:id/payments`, async (req, res) => {
    const bookId = req.book.id, id = Number(req.params.id) || 0;
    const inv = await getInvoice(bookId, id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    const amount = r2(Number(req.body?.amount));
    if (!(amount > 0)) return res.status(400).json({ error: 'Enter the amount received.' });
    let txId = req.body?.transaction_id ? String(req.body.transaction_id) : null;
    if (txId) {
      const { rows: [t] } = await pool.query('SELECT id, source FROM transactions WHERE book_id = $1 AND id = $2', [bookId, txId]);
      if (!t) txId = null;
      else if (t.source !== 'manual') {
        // A matched deposit is invoice income.
        const names = await ledger.categoryNames(bookId);
        const income = names.includes('Sales') ? 'Sales' : names.includes('Income') ? 'Income' : null;
        if (income) await pool.query("UPDATE transactions SET category = $3, source = 'manual', note = CASE WHEN note = '' THEN $4 ELSE note END WHERE book_id = $1 AND id = $2",
          [bookId, txId, income, `Invoice ${inv.number}`]);
      }
    }
    const date = ISO.test(String(req.body?.date)) ? req.body.date : today();
    await pool.query('INSERT INTO invoice_payments (invoice_id, date, amount, method, transaction_id) VALUES ($1,$2,$3,$4,$5)',
      [id, date, amount, String(req.body?.method || '').slice(0, 40), txId]);
    if (inv.status === 'draft') await pool.query("UPDATE invoices SET status = 'sent' WHERE id = $1", [id]);
    res.json({ invoice: await getInvoice(bookId, id) });
  });

  r.delete(`${B}/invoices/:id/payments/:pid`, async (req, res) => {
    await pool.query(`DELETE FROM invoice_payments p USING invoices i WHERE p.id = $1 AND p.invoice_id = i.id AND i.id = $2 AND i.book_id = $3`,
      [Number(req.params.pid) || 0, Number(req.params.id) || 0, req.book.id]);
    res.json({ invoice: await getInvoice(req.book.id, Number(req.params.id) || 0) });
  });

  // Bank deposits that look like payments for open invoices: same amount as
  // the balance, on or after the issue date, not linked to anything yet.
  r.get(`${B}/invoices-matches`, async (req, res) => {
    const bookId = req.book.id;
    const open = (await all(`${SUMMARY} WHERE i.book_id = $1 AND i.status = 'sent'`, [bookId])).map(shape).filter(i => i.balance > 0);
    if (!open.length) return res.json({ matches: [] });
    const deposits = await all(`SELECT t.id, t.date::text, t.amount::float, t.description, t.account FROM transactions t
      WHERE t.book_id = $1 AND t.amount > 0 AND NOT EXISTS (
        SELECT 1 FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id WHERE i.book_id = $1 AND p.transaction_id = t.id)
      ORDER BY t.date`, [bookId]);
    const used = new Set(), matches = [];
    for (const inv of open.sort((a, b) => a.issue_date.localeCompare(b.issue_date))) {
      const name = (inv.customer_name || '').toLowerCase().split(/\s+/).filter(w => w.length > 2);
      const candidates = deposits.filter(d => !used.has(d.id) && Math.abs(d.amount - inv.balance) < 0.005 && d.date >= addDays(inv.issue_date, -3));
      candidates.sort((a, b) => {
        const score = d => name.some(w => d.description.toLowerCase().includes(w)) ? 0 : 1;
        return score(a) - score(b) || a.date.localeCompare(b.date);
      });
      if (candidates[0]) { used.add(candidates[0].id); matches.push({ invoice: { id: inv.id, number: inv.number, customer_name: inv.customer_name, balance: inv.balance }, deposit: candidates[0] }); }
    }
    res.json({ matches });
  });

  // Public page for the client: anyone with the link can view, nothing else.
  r.get('/i/:token', async (req, res) => {
    const { rows: [row] } = await pool.query('SELECT id, book_id FROM invoices WHERE share_token = $1', [String(req.params.token)]);
    if (!row) return res.status(404).send('Invoice not found.');
    const inv = await getInvoice(row.book_id, row.id);
    const { rows: [book] } = await pool.query('SELECT * FROM books WHERE id = $1', [row.book_id]);
    const { rows: [cust] } = await pool.query('SELECT * FROM customers WHERE id = $1', [inv.customer_id]);
    res.set('X-Robots-Tag', 'noindex');
    res.send(renderInvoice(inv, book, cust));
  });

  r.getInvoice = getInvoice;
  return r;
}

export function renderInvoice(inv, book, cust) {
  const fromName = book.legal_name || book.name;
  const nl = s => esc(s).replace(/\n/g, '<br>');
  const fmtDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const stateLabel = { paid: 'Paid', overdue: 'Overdue', partial: 'Partly paid', sent: 'Due', draft: 'Draft', void: 'Void' }[inv.state];
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invoice ${esc(inv.number)} from ${esc(fromName)}</title><meta name="robots" content="noindex">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Instrument+Sans:wght@400;600;700&family=Sofia+Sans+Condensed:wght@800&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/invoice.css"></head><body>
<main class="inv">
  <header><div><h1>${esc(fromName)}</h1><p>${nl(book.address)}</p><p>${esc([book.email, book.phone].filter(Boolean).join(' · '))}</p></div>
  <div class="badge ${esc(inv.state)}">${esc(stateLabel)}</div></header>
  <section class="meta">
    <div><h2>Bill to</h2><p><b>${esc(cust?.name || '')}</b><br>${nl(cust?.address || '')}${cust?.email ? '<br>' + esc(cust.email) : ''}</p></div>
    <dl><dt>Invoice</dt><dd>${esc(inv.number)}</dd><dt>Issued</dt><dd>${fmtDate(inv.issue_date)}</dd><dt>Due</dt><dd>${fmtDate(inv.due_date)}</dd></dl>
  </section>
  <table><thead><tr><th>Description</th><th class="n">Qty</th><th class="n">Price</th><th class="n">Amount</th></tr></thead><tbody>
  ${inv.lines.map(l => `<tr><td>${nl(l.description)}</td><td class="n">${esc(l.quantity)}</td><td class="n">${money(l.unit_price)}</td><td class="n">${money(r2(l.quantity * l.unit_price))}</td></tr>`).join('')}
  </tbody><tfoot>
    <tr><td colspan="3">Total</td><td class="n">${money(inv.total)}</td></tr>
    ${inv.paid ? `<tr><td colspan="3">Paid</td><td class="n">−${money(inv.paid)}</td></tr>` : ''}
    <tr class="due"><td colspan="3">Balance due</td><td class="n">${money(inv.balance)}</td></tr>
  </tfoot></table>
  ${inv.notes ? `<p class="notes">${nl(inv.notes)}</p>` : ''}
  ${book.invoice_footer ? `<p class="foot">${nl(book.invoice_footer)}</p>` : ''}
  <p class="print"><button id="print">Print or save as PDF</button></p>
</main><script src="/invoice.js"></script></body></html>`;
}
