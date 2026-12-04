// End-to-end API tests against a real PostgreSQL database.
// Needs TEST_DATABASE_URL (it WIPES that database). Skipped when unset.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createPool, migrate } from '../lib/db.js';
import { createApp } from '../server.js';

const url = process.env.TEST_DATABASE_URL;
const skip = !url && 'set TEST_DATABASE_URL to run';
let pool, server, base;

before(async () => {
  if (!url) return;
  process.env.LEDGER_DISABLE_AI = '1';
  pool = createPool(url);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  server = createApp(pool).listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await pool?.end(); });

// A tiny cookie-keeping client per user.
function client() {
  let cookie = '';
  return async (path, { method, json, form, csrf = true } = {}) => {
    const headers = { cookie };
    if (csrf) headers['X-Ledger'] = '1';
    let body;
    if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), headers, body, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const buf = Buffer.from(await res.arrayBuffer());
    let data; try { data = JSON.parse(buf.toString()); } catch { data = buf.toString(); }
    return { status: res.status, data, headers: res.headers, buf };
  };
}

async function importFiles(c, book, paths) {
  const form = new FormData();
  for (const p of paths) form.append('files', new Blob([fs.readFileSync(p)]), p.split('/').pop());
  const prev = await c(`/api/b/${book}/preview`, { form });
  assert.equal(prev.status, 200);
  return c(`/api/b/${book}/import`, { json: { files: prev.data.files.filter(f => !f.error) } });
}

const S = {}; // shared between tests, which run in order

test('sign-up, first business, import', { skip }, async () => {
  const a = client();
  S.a = a;
  assert.equal((await a('/api/me')).status, 401);
  assert.equal((await a('/')).headers.get('location'), '/login');
  assert.equal((await a('/api/auth/signup', { json: { email: 'a@example.com', password: 'short' } })).status, 400);
  assert.equal((await a('/api/auth/signup', { json: { email: 'a@example.com', password: 'correct horse battery' }, csrf: false })).status, 403, 'CSRF header required');
  assert.equal((await a('/api/auth/signup', { json: { email: 'A@Example.com', password: 'correct horse battery' } })).status, 200);
  assert.equal((await client()('/api/auth/signup', { json: { email: 'z@example.com', password: 'another long password' } })).status, 403, 'sign-ups close after the first account');

  const me = (await a('/api/me')).data;
  assert.equal(me.isAdmin, true);
  assert.equal(me.books.length, 1);
  assert.equal(me.books[0].role, 'owner');
  S.book = me.books[0].id;

  const imp = await importFiles(a, S.book, ['samples/checking-sample.csv', 'samples/credit-card-sample.csv']);
  assert.equal(imp.status, 200);
  const added = imp.data.summary.reduce((s, f) => s + f.added, 0);
  assert.ok(added > 50, `imported ${added}`);
  const again = await importFiles(a, S.book, ['samples/checking-sample.csv']);
  assert.equal(again.data.summary[0].added, 0, 'duplicates skipped');

  const data = (await a(`/api/b/${S.book}/data`)).data;
  assert.ok(data.categories.some(c => c.name === 'Software & subscriptions'), 'business categories');
  assert.ok(data.transactions.every(t => t.category));
  S.someTx = data.transactions.find(t => t.amount < 0);

  // Manual entry
  const m = await a(`/api/b/${S.book}/transactions`, { json: { date: '2026-03-02', description: 'Cash for parking', amount: -12, account: 'Cash' } });
  assert.equal(m.status, 200);
});

test('reports', { skip }, async () => {
  const a = S.a;
  const pnl = (await a(`/api/b/${S.book}/reports/pnl?from=2000-01-01&to=2100-12-31&by=total`)).data;
  assert.ok(pnl.totals.expenses.total > 0);
  assert.equal(pnl.totals.net.total, Math.round((pnl.totals.income.total - pnl.totals.expenses.total) * 100) / 100);
  assert.ok(!pnl.expenses.some(c => c.name === 'Transfers'), 'transfers excluded');
  const csv = await a(`/api/b/${S.book}/reports/pnl?from=2000-01-01&to=2100-12-31&by=quarter&format=csv`);
  assert.match(csv.data, /Net profit/);
  const tax = (await a(`/api/b/${S.book}/reports/tax?year=2026`)).data;
  assert.ok(Array.isArray(tax.lines));
});

test('businesses, people and access levels', { skip }, async () => {
  const a = S.a;
  const nb = await a('/api/books', { json: { name: 'Second Co' } });
  S.book2 = nb.data.id;

  // Give out a login with view-only access
  const add = await a(`/api/b/${S.book}/members`, { json: { email: 'viewer@example.com', role: 'viewer' } });
  assert.equal(add.status, 200);
  assert.ok(add.data.tempPassword);
  const v = client();
  assert.equal((await v('/api/auth/login', { json: { email: 'viewer@example.com', password: add.data.tempPassword } })).status, 200);
  assert.equal((await v('/api/me')).status, 403, 'must set own password first');
  assert.equal((await v('/api/auth/password', { json: { current: add.data.tempPassword, next: 'viewer new password' } })).status, 200);
  const vme = (await v('/api/me')).data;
  assert.deepEqual(vme.books.map(b => b.id), [S.book], 'sees only the business they were added to');
  assert.equal((await v(`/api/b/${S.book}/data`)).status, 200);
  assert.equal((await v(`/api/b/${S.book2}/data`)).status, 404, 'other business hidden');
  assert.equal((await v(`/api/b/${S.book}/transactions/${S.someTx.id}`, { method: 'PATCH', json: { note: 'x' } })).status, 403, 'viewer cannot edit');
  assert.equal((await v('/api/admin/users')).status, 403);

  // Bookkeeper can edit transactions, not settings or people
  const bk = await a(`/api/b/${S.book}/members`, { json: { email: 'bk@example.com', role: 'bookkeeper' } });
  const k = client();
  await k('/api/auth/login', { json: { email: 'bk@example.com', password: bk.data.tempPassword } });
  await k('/api/auth/password', { json: { current: bk.data.tempPassword, next: 'bookkeeper password' } });
  assert.equal((await k(`/api/b/${S.book}/transactions/${S.someTx.id}`, { method: 'PATCH', json: { category: 'Supplies' } })).status, 200);
  assert.equal((await k(`/api/b/${S.book}/categories/Supplies`, { method: 'PATCH', json: { budget: 100 } })).status, 403);
  assert.equal((await k(`/api/b/${S.book}/members`, { json: { email: 'x@example.com', role: 'viewer' } })).status, 403);

  // Owner rules
  const members = (await a(`/api/b/${S.book}/members`)).data.members;
  const aId = members.find(m => m.email === 'a@example.com').id;
  assert.equal((await a(`/api/b/${S.book}/members/${aId}`, { method: 'PATCH', json: { role: 'viewer' } })).status, 400, 'last owner stays');
  const vId = members.find(m => m.email === 'viewer@example.com').id;
  assert.equal((await a(`/api/b/${S.book}/members/${vId}`, { method: 'PATCH', json: { role: 'manager' } })).status, 200);
  assert.equal((await a(`/api/b/${S.book}/members`, { json: { email: 'viewer@example.com', role: 'viewer' } })).status, 409);

  // Budgets
  assert.equal((await a(`/api/b/${S.book}/categories/Supplies`, { method: 'PATCH', json: { budget: 250 } })).status, 200);
  assert.equal((await a(`/api/b/${S.book}/data`)).data.categories.find(c => c.name === 'Supplies').budget, 250);

  // Admin can reset a password
  const reset = await a(`/api/admin/users/${vId}/reset-password`, { json: {} });
  assert.ok(reset.data.tempPassword);
  assert.equal((await v('/api/me')).status, 401, 'reset signs them out');
});

test('invoices, payments and deposit matching', { skip }, async () => {
  const a = S.a, B = `/api/b/${S.book}`;
  await a(B, { method: 'PATCH', json: { legal_name: 'Acme <LLC>', address: '1 Main St' } });
  const inv = await a(`${B}/invoices`, { json: { customer_name: 'Globex', issue_date: '2026-01-05', lines: [{ description: 'Design <b>work</b>', quantity: 10, unit_price: 150 }, { description: 'Hosting', quantity: 1, unit_price: 50 }] } });
  assert.equal(inv.status, 200);
  assert.equal(inv.data.invoice.total, 1550);
  assert.equal(inv.data.invoice.number, '1001');
  assert.equal(inv.data.invoice.due_date, '2026-02-04');
  const id = inv.data.id;

  const second = await a(`${B}/invoices`, { json: { customer_name: 'globex', lines: [{ description: 'x', quantity: 1, unit_price: 1 }] } });
  assert.equal(second.data.invoice.number, '1002');
  assert.equal((await a(`${B}/customers`)).data.customers.length, 1, 'same customer reused');
  assert.equal((await a(`${B}/invoices`, { json: { customer_name: 'Globex', number: '1001' } })).status, 409);

  // Public page escapes everything
  const page = await client()(`/i/${inv.data.invoice.share_token}`);
  assert.equal(page.status, 200);
  assert.match(page.data, /Acme &lt;LLC&gt;/);
  assert.match(page.data, /Design &lt;b&gt;work&lt;\/b&gt;/);
  assert.equal((await client()('/i/nope')).status, 404);

  // A deposit that matches the balance
  await a(`${B}/invoices/${id}/status`, { json: { status: 'sent' } });
  await a(`${B}/transactions`, { json: { date: '2026-01-20', description: 'DEPOSIT GLOBEX CORP', amount: 1550, account: 'Checking' } });
  const matches = (await a(`${B}/invoices-matches`)).data.matches;
  const mt = matches.find(x => x.invoice.id === id);
  assert.ok(mt, 'deposit suggested');
  const paid = await a(`${B}/invoices/${id}/payments`, { json: { amount: 1550, date: mt.deposit.date, transaction_id: mt.deposit.id } });
  assert.equal(paid.data.invoice.state, 'paid');
  const list = (await a(`${B}/invoices`)).data;
  assert.equal(list.invoices.find(i => i.id === id).balance, 0);
  assert.equal((await a(`${B}/invoices/${id}`, { method: 'DELETE' })).status, 400, 'paid invoices are voided, not deleted');
});

test('receipts and checks', { skip }, async () => {
  const a = S.a, B = `/api/b/${S.book}`;
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  const form = new FormData();
  form.append('kind', 'receipt');
  form.append('files', new Blob([png], { type: 'text/html' }), 'receipt.png');
  form.append('files', new Blob(['<script>alert(1)</script>'], { type: 'image/png' }), 'evil.png');
  const up = await a(`${B}/attachments`, { form });
  assert.equal(up.status, 200);
  assert.equal(up.data.uploaded.length, 2);
  const [good, evil] = up.data.uploaded;

  const f1 = await a(`${B}/attachments/${good.id}/file`);
  assert.equal(f1.headers.get('content-type'), 'image/png', 'type comes from the bytes');
  const f2 = await a(`${B}/attachments/${evil.id}/file`);
  assert.equal(f2.headers.get('content-type'), 'application/octet-stream');
  assert.match(f2.headers.get('content-disposition'), /^attachment/);

  assert.equal((await a(`${B}/attachments/${good.id}`, { method: 'PATCH', json: { transaction_id: S.someTx.id } })).status, 200);
  const data = (await a(`${B}/data`)).data;
  assert.equal(data.transactions.find(t => t.id === S.someTx.id).files, 1);

  // Cash receipt → new transaction
  const made = await a(`${B}/attachments/${evil.id}/transaction`, { json: { date: '2026-04-01', amount: 23.5, description: 'Hardware store', category: 'Supplies' } });
  assert.equal(made.status, 200);
  const t = (await a(`${B}/data`)).data.transactions.find(x => x.id === made.data.transaction_id);
  assert.equal(t.amount, -23.5);
  assert.equal(t.category, 'Supplies');

  // Other businesses can't see the file
  assert.equal((await a(`/api/b/${S.book2}/attachments/${good.id}/file`)).status, 404);
});

test('delete a business', { skip }, async () => {
  const a = S.a;
  assert.equal((await a(`/api/b/${S.book2}`, { method: 'DELETE', json: { confirm: 'wrong' } })).status, 400);
  assert.equal((await a(`/api/b/${S.book2}`, { method: 'DELETE', json: { confirm: 'Second Co' } })).status, 200);
  assert.equal((await a('/api/me')).data.books.length, 1);
});

test('check register talks to statements and reports', { skip }, async () => {
  const a = S.a, B = `/api/b/${S.book}`;
  // Written first, statement later: counted once, then cleared.
  const c1 = await a(`${B}/checks`, { json: { check_no: '1042', date: '2026-02-03', payee: 'Ace Plumbing', amount: 380, category: 'Repairs & maintenance', memo: 'Leak in back room' } });
  assert.equal(c1.status, 200);
  assert.equal(c1.data.matched, false);
  assert.equal((await a(`${B}/checks`, { json: { check_no: '1042', date: '2026-02-03', payee: 'Again', amount: 1 } })).status, 409, 'no duplicate numbers');
  const pnl = async () => (await a(`${B}/reports/pnl?from=2026-02-01&to=2026-02-28&by=total`)).data;
  const before = await pnl();
  assert.equal(before.expenses.find(c => c.name === 'Repairs & maintenance').total, 380);

  const csv = 'Date,Description,Amount\n2026-02-10,CHECK 1042,-380.00\n2026-02-11,CHECK #1043,-99.50\n';
  const form = new FormData(); form.append('files', new Blob([csv]), 'Checking.csv');
  const prev = await a(`${B}/preview`, { form });
  const imp = await a(`${B}/import`, { json: { files: prev.data.files } });
  assert.equal(imp.data.summary[0].cleared, 1);
  assert.equal(imp.data.summary[0].added, 1, 'only the unknown check is added');
  assert.equal((await pnl()).expenses.find(c => c.name === 'Repairs & maintenance').total, 380, 'not counted twice');

  let reg = (await a(`${B}/checks`)).data;
  assert.equal(reg.checks.find(c => c.check_no === '1042').cleared_on, '2026-02-10');
  assert.deepEqual(reg.unentered.map(t => t.check_no).sort(), ['1043', '1049', '1050', '1051'], 'sample statement checks + 1043');
  assert.equal(reg.nextNumber, '1052');

  // Statement first, keyed in later: fills in the bank line.
  const c2 = await a(`${B}/checks`, { json: { check_no: '1043', date: '2026-02-08', payee: 'Office Depot', amount: 99.5 } });
  assert.equal(c2.data.matched, true);
  assert.equal(c2.data.category, 'Office expense', 'filed by payee');
  reg = (await a(`${B}/checks`)).data;
  assert.equal(reg.unentered.length, 3);
  assert.equal(reg.outstanding.count, 0);

  // Void takes it out of totals
  const c3 = await a(`${B}/checks`, { json: { check_no: '1044', date: '2026-02-12', payee: 'Ace Plumbing', amount: 50 } });
  assert.equal(c3.data.category, 'Repairs & maintenance', 'learns nothing yet but keywords/rules apply');
  await a(`${B}/checks/${c3.data.id}/void`, { json: {} });
  assert.equal((await pnl()).expenses.find(c => c.name === 'Repairs & maintenance').total, 380);
  assert.ok(!(await a(`${B}/data`)).data.transactions.some(t => t.id === c3.data.id));
  assert.equal((await a(`${B}/checks/${c1.data.id}/void`, { json: {} })).status, 400, "can't void a cleared check");
});

test('Square sync', { skip }, async () => {
  const http = await import('node:http');
  let seenAuth = '';
  const mock = http.createServer((req, res) => {
    seenAuth = req.headers.authorization;
    const u = new URL(req.url, 'http://x');
    const send = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== 'Bearer good-token-123456789012345') { res.statusCode = 401; return send({ errors: [{ detail: 'bad' }] }); }
    if (u.pathname === '/v2/locations') return send({ locations: [{ id: 'L1', name: 'Main', business_name: 'BC Shop', timezone: 'America/Chicago', status: 'ACTIVE' }] });
    if (u.pathname === '/v2/payments') {
      if (!u.searchParams.get('cursor')) return send({ cursor: 'p2', payments: [
        { status: 'COMPLETED', location_id: 'L1', created_at: '2026-03-05T15:00:00Z', total_money: { amount: 10000 }, processing_fee: [{ amount_money: { amount: 290 } }] },
        { status: 'FAILED', location_id: 'L1', created_at: '2026-03-05T16:00:00Z', total_money: { amount: 99999 } }] });
      return send({ payments: [{ status: 'COMPLETED', location_id: 'L1', created_at: '2026-03-06T03:00:00Z', total_money: { amount: 2550 }, processing_fee: [{ amount_money: { amount: -104 } }] }] });
    }
    if (u.pathname === '/v2/refunds') return send({ refunds: [{ status: 'COMPLETED', location_id: 'L1', created_at: '2026-03-05T20:00:00Z', amount_money: { amount: 1000 } }] });
    if (u.pathname === '/v2/payouts') return send({ payouts: [{ status: 'PAID', arrival_date: '2026-03-06', amount_money: { amount: 11156 } }] });
    res.statusCode = 404; send({});
  }).listen(0);
  process.env.SQUARE_API_BASE = `http://127.0.0.1:${mock.address().port}`;
  try {
    const a = S.a, B = `/api/b/${S.book}`;
    assert.equal((await a(`${B}/square`, { json: { token: 'wrong-token-123456789012345' } })).status, 400);
    const con = await a(`${B}/square`, { json: { token: 'good-token-123456789012345', from: '2026-03-01' } });
    assert.equal(con.status, 200, JSON.stringify(con.data));
    assert.equal(con.data.account_name, 'BC Shop');
    assert.equal(con.data.summary.sales, 125.5);
    const tx = (await a(`${B}/data`)).data.transactions.filter(t => t.account === 'Square');
    const on = (d, re) => tx.find(t => t.date === d && re.test(t.description));
    // 03:00 UTC on the 6th is still the 5th in Chicago
    assert.equal(on('2026-03-05', /sales/).amount, 125.5);
    assert.equal(on('2026-03-05', /sales/).category, 'Sales');
    assert.equal(on('2026-03-05', /fees/).amount, -3.94);
    assert.equal(on('2026-03-05', /refunds/).amount, -10);
    assert.equal(on('2026-03-06', /payout/).category, 'Transfers');
    // Bank deposit from Square is a transfer, so sales aren't counted twice
    const csv = 'Date,Description,Amount\n2026-03-06,SQUARE INC DES:SQ260306 ID:T3B,111.56\n';
    const form = new FormData(); form.append('files', new Blob([csv]), 'Checking.csv');
    const prev = await a(`${B}/preview`, { form });
    await a(`${B}/import`, { json: { files: prev.data.files } });
    assert.equal((await a(`${B}/data`)).data.transactions.find(t => /SQUARE INC/.test(t.description)).category, 'Transfers');
    // Re-sync replaces, doesn't duplicate; token never comes back to the browser
    await a(`${B}/square/sync`, { json: { from: '2026-03-01' } });
    assert.equal((await a(`${B}/data`)).data.transactions.filter(t => t.account === 'Square').length, tx.length);
    const st = (await a(`${B}/square`)).data;
    assert.equal(st.connected, true);
    assert.ok(!JSON.stringify(st).includes('good-token'));
    const raw = (await pool.query('SELECT secret FROM integrations')).rows[0].secret;
    assert.ok(!raw.includes('good-token'), 'stored encrypted');
    assert.equal(seenAuth, 'Bearer good-token-123456789012345');
  } finally { mock.close(); delete process.env.SQUARE_API_BASE; }
});
