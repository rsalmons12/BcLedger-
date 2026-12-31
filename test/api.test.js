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
    // A long job answers 202 at once; wait for its result, as the page does.
    if (res.status === 202 && data?.job === 'running') {
      const m = path.match(/^(\/api\/b\/[^/]+)(\/[^?]*)/);
      for (let i = 0; i < 600; i++) {
        await new Promise(r => setTimeout(r, 50));
        const s = await (await fetch(`${base}${m[1]}/job?path=${encodeURIComponent(m[2])}`, { headers: { cookie } })).json();
        if (s.job === 'done') return { status: s.status, data: s.body, headers: res.headers, buf, job: true };
        if (s.job === 'gone') return { status: 500, data: { error: 'job gone' }, headers: res.headers, buf };
      }
      throw new Error('job never finished: ' + path);
    }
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
  assert.ok(pnl.expenses.every(c => c.total >= 0 || !/Uncategorized|to review|to sort/.test(c.name)), 'money in waiting to be sorted is never a negative expense');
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

test('any report, with its own categories and a column picker', { skip }, async () => {
  const a = S.a, B = `/api/b/${S.book}`;
  const csv = 'Monthly expense report\nPrepared by: Office\n\nDate,Vendor,Category,Total,Notes\n04/02/2026,Staples,Office Supplies,"$45.10",paper\n04/03/2026,Joe Diner,meals,22.50,client lunch\n04/04/2026,Mystery Co,Widgets,10,\n';
  const form = new FormData(); form.append('files', new Blob([csv]), 'April expenses.csv');
  const prev = (await a(`${B}/preview`, { form })).data.files[0];
  assert.equal(prev.rows.length, 3);
  assert.equal(prev.map.category, 2);
  assert.deepEqual(prev.rows.map(r => r.matched), ['Office expense', 'Meals', null]);
  assert.equal(prev.columns[3], 'Total');

  // Pick columns by hand: no category this time
  const f2 = new FormData(); f2.append('files', new Blob([csv]), 'April expenses.csv'); f2.append('mapping', JSON.stringify({ start: prev.start, date: 0, desc: 1, amount: 3, category: -1, memo: 4 }));
  const p2 = (await a(`${B}/preview`, { form: f2 })).data.files[0];
  assert.equal(p2.rows[0].description, 'Staples · paper');
  assert.equal(p2.rows[0].category, undefined);

  const imp = await a(`${B}/import`, { json: { files: [{ ...prev, flip: true }] } });
  assert.equal(imp.data.summary[0].added, 3);
  const tx = (await a(`${B}/data`)).data.transactions.filter(t => t.account === 'expenses');
  assert.equal(tx.find(t => /Staples/.test(t.description)).category, 'Office expense');
  assert.equal(tx.find(t => /Staples/.test(t.description)).amount, -45.1);
});

test('checks, customers and invoices from spreadsheets', { skip }, async () => {
  const a = S.a, B = `/api/b/${S.book}`;
  const up = (url, text, name, extra = {}) => { const f = new FormData(); f.append('file', new Blob([text]), name); for (const [k, v] of Object.entries(extra)) f.append(k, v); return a(url, { form: f }); };

  const checks = 'Check No.,Date,Payee,Amount,Memo,Category\n2001,05/01/2026,Ace Plumbing,"$1,200.00",Water heater,\n2002,05/02/2026,Office Depot,85.25,,Office Supplies\n2003,,Bad Row,10,,\n,,,Total,"1,295.25"\n';
  const pv = await up(`${B}/checks/preview`, checks, 'checks.csv');
  assert.equal(pv.status, 200, JSON.stringify(pv.data));
  assert.equal(pv.data.rows.length, 3);
  assert.equal(pv.data.rows[2].problem, 'Date not readable');
  assert.equal(pv.data.rows[1].matchedCategory, 'Office expense');
  const ci = await a(`${B}/checks/import`, { json: { rows: pv.data.rows.filter(r => !r.problem), account: 'Checking' } });
  assert.equal(ci.data.added, 2);
  const again = await a(`${B}/checks/import`, { json: { rows: pv.data.rows.filter(r => !r.problem) } });
  assert.deepEqual(again.data.duplicates, ['2001', '2002']);

  const cust = 'Customer Name,Email,Phone,Street,City,State,Zip\nInitech,pay@initech.com,555-1000,1 Loop Rd,Austin,TX,78701\nGlobex,ap@globex.com,,,,,\n';
  const cdry = await up(`${B}/customers/import`, cust, 'customers.csv', { dryRun: '1' });
  assert.equal(cdry.data.total, 2);
  assert.equal(cdry.data.new, 1, 'Globex already exists');
  assert.equal(cdry.data.customers[0].address, '1 Loop Rd\nAustin, TX 78701');
  const cimp = await up(`${B}/customers/import`, cust, 'customers.csv');
  assert.deepEqual(cimp.data, { added: 1, updated: 1 });

  const inv = 'Invoice #,Customer,Invoice Date,Due Date,Description,Qty,Rate,Amount,Status\n5001,Initech,01/10/2026,02/09/2026,Consulting,10,100,1000,Paid\n5001,Initech,01/10/2026,02/09/2026,Travel,,,250,Paid\n5002,Globex,02/01/2026,,Design,,,800,Open\n1001,Globex,02/01/2026,,Dup,,,5,Open\n';
  const idry = await up(`${B}/invoices/import`, inv, 'invoices.csv', { dryRun: '1' });
  assert.equal(idry.status, 200, JSON.stringify(idry.data));
  assert.equal(idry.data.total, 3);
  assert.equal(idry.data.invoices[0].total, 1250);
  assert.equal(idry.data.invoices[0].paidAmount, 1250);
  assert.equal(idry.data.invoices[2].exists, true, 'invoice 1001 is already in the books');
  const iimp = await up(`${B}/invoices/import`, inv, 'invoices.csv');
  assert.deepEqual(iimp.data, { added: 2, skipped: 1 });
  const list = (await a(`${B}/invoices`)).data.invoices;
  assert.equal(list.find(i => i.number === '5001').state, 'paid');
  assert.equal(list.find(i => i.number === '5002').due_date, '2026-03-03');
  const next = await a(`${B}/invoices`, { json: { customer_name: 'Initech', lines: [{ description: 'x', quantity: 1, unit_price: 1 }] } });
  assert.equal(next.data.invoice.number, '5003', 'numbering continues after imported invoices');
});

test('Excel downloads and spreadsheet files', { skip }, async () => {
  const a = S.a, B = `/api/b/${S.book}`;
  const isXlsx = r => r.status === 200 && /spreadsheetml/.test(r.headers.get('content-type')) && r.buf.subarray(0, 2).toString() === 'PK';
  for (const url of ['/reports/pnl?from=2026-01-01&to=2026-12-31&by=quarter&format=xlsx', '/reports/tax?year=2026&format=xlsx', '/export.xlsx', '/checks/export.xlsx', '/invoices/export.xlsx']) {
    assert.ok(isXlsx(await a(B + url)), url);
  }
  assert.match((await a(`${B}/checks/export.csv`)).data, /^Check #,Date,Pay to/);
  assert.match((await a(`${B}/invoices/export.csv`)).data, /5001,Initech/);

  // The xlsx we write can be read back in as a statement
  const back = await a(`${B}/export.xlsx`);
  const form = new FormData(); form.append('files', new Blob([back.buf]), 'roundtrip.xlsx');
  const prev = (await a(`${B}/preview`, { form })).data.files[0];
  assert.ok(prev.rows.length > 50, `read ${prev.rows.length} rows back`);
  assert.ok(prev.rows.some(r => r.matched), 'its Category column is used');

  // Any file can be stored; spreadsheets can be previewed
  const f = new FormData();
  f.append('files', new Blob(['Item,Cost\nWidget,5\n']), 'price list.csv');
  f.append('files', new Blob(['PK\u0003\u0004fake']), 'contract.docx');
  const up = (await a(`${B}/attachments`, { form: f })).data.uploaded;
  const t = await a(`${B}/attachments/${up[0].id}/table`);
  assert.deepEqual(t.data.rows, [['Item', 'Cost'], ['Widget', '5']]);
  const doc = await a(`${B}/attachments/${up[1].id}/file`);
  assert.match(doc.headers.get('content-disposition'), /^attachment/);
  assert.equal((await a(`${B}/attachments/${up[1].id}/table`)).status, 400);
});

test('reports with unusual headings are still read from their data', async () => {
  const { parseCSV } = await import('../lib/parse.js');
  const p = parseCSV('Expense report - March\n\nWhen,Merchant,Category,Notes,Total\n2026-03-02,Staples,Office Supplies,printer paper,-42.10\n2026-03-09,Joe Electric,Contract labor,rewire,-450\n2026-03-12,Client ABC,Sales,deposit,1200\n');
  assert.equal(p.rows.length, 3);
  assert.deepEqual(p.rows.map(r => r.amount), [-42.1, -450, 1200]);
  assert.equal(p.rows[1].category, 'Contract labor');
  assert.equal(p.rows[0].description, 'Staples · printer paper');
});

test('1099s and the year-end package', { skip }, async () => {
  const a = S.a;
  const book = (await a('/api/books', { json: { name: 'Builder Co' } })).data.book?.id ?? (await a('/api/me')).data.books.find(b => b.name === 'Builder Co').id;
  const B = `/api/b/${book}`;
  const csv = ['Date,Description,Amount',
    '2026-02-01,JOE ELECTRIC LLC payment,-1500', '2026-05-01,JOE ELECTRIC LLC payment,-900',   // $2,400 by bank: needs a 1099-NEC
    '2026-03-01,Smith Law Office,-2500',                                                     // lawyer: needs one
    '2026-03-02,Handy Andy repairs,-300',                                                    // under $2,000
    '2026-04-01,CHECK 3001,-2200',                                                           // check with no payee
    '2026-04-02,Staples,-50', '2026-04-03,Client deposit,5000'].join('\n');
  const form = new FormData(); form.append('files', new Blob([csv]), 'operating checking.csv');
  const prev = (await a(`${B}/preview`, { form })).data.files;
  for (const r of prev[0].rows) if (/JOE/.test(r.description)) r.category = 'Contract labor';
  prev[0].rows.find(r => /CHECK 3001/.test(r.description)).category = 'Contract labor';
  assert.equal((await a(`${B}/import`, { json: { files: prev } })).status, 200);
  // A card payment to the same contractor doesn't count toward the 1099
  const card = new FormData(); card.append('files', new Blob(['Date,Description,Amount\n2026-06-01,JOE ELECTRIC LLC,-700\n']), 'visa card.csv');
  const cp = (await a(`${B}/preview`, { form: card })).data.files; cp[0].flip = false; cp[0].rows[0].category = 'Contract labor';
  await a(`${B}/import`, { json: { files: cp } });

  let r = (await a(`${B}/reports/1099?year=2026`)).data;
  assert.equal(r.threshold, 2000);
  assert.equal((await a(`${B}/reports/1099?year=2025`)).data.threshold, 600);
  const joe = r.vendors.find(v => v.key === 'joe electric');
  assert.deepEqual([joe.nec, joe.card, joe.needs, joe.forms], [2400, 700, true, ['1099-NEC']]);
  assert.equal(r.vendors.find(v => /smith/.test(v.key)).needs, true);
  assert.equal(r.vendors.find(v => /handy/.test(v.key)).needs, false);
  assert.ok(!r.vendors.some(v => /staples/.test(v.key)), 'supplies are not on the list');
  assert.deepEqual(r.unnamedChecks, { count: 1, total: 2200 });
  // Money passed on, filed in your own Transfer category, never needs a 1099, even by Zelle
  await a(`${B}/categories`, { json: { name: 'Pass-through funds', kind: 'transfer' } });
  const pt = new FormData(); pt.append('files', new Blob(['Date,Description,Amount\n2026-04-05,ZELLE TO 6175550100 KAY,-50000\n']), 'operating checking.csv');
  const pp = (await a(`${B}/preview`, { form: pt })).data.files; pp[0].rows[0].category = 'Pass-through funds';
  await a(`${B}/import`, { json: { files: pp } });
  assert.ok(!(await a(`${B}/reports/1099?year=2026`)).data.vendors.some(v => /kay|6175550100/i.test(v.key + v.name)), 'pass-through is not on the 1099 list');
  assert.equal(r.missingW9, 2);

  // W-9 in for Joe, the law firm is marked not needed
  await a(`${B}/vendors`, { json: { key: 'joe electric', w9: true } });
  await a(`${B}/vendors`, { json: { key: r.vendors.find(v => /smith/.test(v.key)).key, status: 'exempt' } });
  r = (await a(`${B}/reports/1099?year=2026`)).data;
  assert.deepEqual([r.needCount, r.missingW9], [1, 0]);

  // Claude's check: nothing saved yet, and it says plainly when Claude is off
  const rv = (await a(`${B}/review?year=2026`)).data;
  assert.equal(rv.review, null);
  if (!rv.ai) assert.match((await a(`${B}/review`, { json: { year: 2026 } })).data.error, /ANTHROPIC_API_KEY/);
  if (!rv.ai) assert.match((await a(`${B}/autopilot`, { method: 'POST' })).data.error, /ANTHROPIC_API_KEY/, 'Let Claude do it says plainly when Claude is off');
  const fx = await a(`${B}/repair`, { method: 'POST' });
  assert.equal(fx.status, 200); assert.equal(fx.job, true, 'Fix my books runs in the background');
  assert.ok(fx.data._change || fx.data.reread !== undefined, 'and its answer comes back whole');
  assert.equal((await a(`${B}/data`)).data.jobs.length, 0, 'no job left running');
  assert.equal((await a(`${B}/data`)).data.aiProblem, null);

  // The printable 1099s: address and only the last 4 of the tax ID are kept
  assert.equal((await a(`${B}/vendors`, { json: { key: 'joe electric', address: '12 Main St\nBoston, MA 02101', tin: '123-45-6789', tin_kind: 'ssn' } })).status, 200);
  assert.equal((await a(`${B}/vendors`, { json: { key: 'joe electric', tin: '12' } })).status, 400);
  const joe2 = (await a(`${B}/reports/1099?year=2026`)).data.vendors.find(v => v.key === 'joe electric');
  assert.deepEqual([joe2.address, joe2.tin4, joe2.tinKind], ['12 Main St\nBoston, MA 02101', '6789', 'ssn']);
  const page = await a(`${B}/reports/1099/forms?year=2026`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /html/);
  assert.match(page.data, /Form 1099-NEC/);
  assert.match(page.data, /Joe Electric/i);
  assert.match(page.data, /\*\*\*-\*\*-6789/);
  assert.match(page.data, /\$ 2,400\.00/);
  assert.match(page.data, /Monday, February 1, 2027/);
  assert.ok(!/123-?45/.test(page.data), 'the full tax ID is never shown or kept');
  assert.match(page.data, /EIN \(CPA review tab/, 'the missing payer EIN is flagged');
  assert.ok(!/Joe Electric/i.test((await a(`${B}/reports/1099/forms?year=2026&key=nobody`)).data.split('class="forms"')[1]), 'one person only');
  assert.equal(r.vendors.find(v => v.key === 'joe electric').w9, true);

  // Keying in the check moves it onto a payee
  await a(`${B}/checks`, { json: { check_no: '3001', date: '2026-04-01', payee: 'Handy Andy', amount: 2200, category: 'Contract labor' } });
  r = (await a(`${B}/reports/1099?year=2026`)).data;
  assert.equal(r.unnamedChecks.count, 0);
  assert.equal(r.vendors.find(v => /handy/.test(v.key)).needs, true, '300 + 2,200 by check');

  const ready = (await a(`${B}/reports/year-end?year=2026`)).data;
  const item = k => ready.items.find(i => i.key === k);
  assert.equal(item('uncategorized').ok, true);
  assert.equal(item('1099').ok, false, 'Handy Andy has no W-9');
  assert.match(item('statements').title, /^Missing: Jun–Nov 2026/);
  assert.equal(ready.ready, false);

  const pkg = await a(`${B}/reports/year-end?year=2026&format=xlsx`);
  assert.equal(pkg.status, 200);
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(pkg.buf);
  assert.deepEqual(wb.worksheets.map(w => w.name), ['Summary', 'Profit & loss', 'Schedule C', 'Balance sheet', 'Trial balance', 'Transactions', 'Uncategorized', 'Write-offs to check', 'Checks', 'Invoices', '1099s', 'Receipts']);
  assert.equal(wb.getWorksheet('Transactions').actualRowCount, 10);
  assert.match(String(wb.getWorksheet('1099s').getRow(2).getCell(1).value), /Joe Electric|Handy Andy/i);

  // Changes need the app's request header, like every other change
  assert.equal((await a(`${B}/vendors`, { json: { key: 'x' }, csrf: false })).status, 403);
});

test('smart sorting: checks and card payments go to review buckets, and it learns', { skip }, async () => {
  const a = S.a;
  await a('/api/books', { json: { name: 'Smart Co' } });
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Smart Co').id}`;
  const upload = async (name, csv) => {
    const form = new FormData(); form.append('files', new Blob([csv]), name);
    const files = (await a(`${B}/preview`, { form })).data.files;
    return a(`${B}/import`, { json: { files } });
  };
  await upload('business checking.csv', ['Date,Description,Amount', '2026-03-01,AMEX EPAYMENT ACH PMT,-1200', '2026-03-02,CHECK 5001,-1800',
    '2026-04-02,CHECK 5002,-1800', '2026-03-03,BLUE SKY PLUMBING,-250', '2026-03-04,ZORBLAX WIDGETS 0042,-99', '2026-03-09,ZORBLAX WIDGETS 0077,-45',
    '2026-03-10,CAPITAL ONE MOBILE PMT,-300', '2026-03-11,Client deposit,5000'].join('\n'));
  await upload('amex card.csv', 'Date,Description,Amount\n2026-03-03,PAYMENT THANK YOU,1200\n2026-03-05,STAPLES 0042,-40\n');
  let tx = (await a(`${B}/data`)).data.transactions;
  const cat = d => tx.find(t => t.description.startsWith(d)).category;
  assert.equal(cat('AMEX EPAYMENT'), 'Credit card payments');
  assert.equal(cat('PAYMENT THANK YOU'), 'Credit card payments', 'the card side of the same payment');
  assert.equal(cat('CHECK 5001'), 'Checks & payments to review');
  assert.equal(cat('BLUE SKY PLUMBING'), 'Repairs & maintenance');
  assert.equal(cat('ZORBLAX WIDGETS 0042'), 'Uncategorized');

  // Card payments don't count as expenses (the card's purchases do)
  const pnl = (await a(`${B}/reports/pnl?from=2026-01-01&to=2026-12-31&by=total`)).data;
  assert.ok(!pnl.expenses.some(c => c.name === 'Credit card payments'));
  assert.equal(pnl.totals.expenses.total, 1800 + 1800 + 250 + 99 + 45 + 40);

  // Filing one Zorblax line files only that one; the other and future ones get it suggested
  const z = tx.find(t => t.description === 'ZORBLAX WIDGETS 0042');
  const before77 = cat('ZORBLAX WIDGETS 0077');
  const p = (await a(`${B}/transactions/${z.id}`, { method: 'PATCH', json: { category: 'Supplies' } })).data;
  assert.equal(p.learned[0].pattern, 'zorblax widgets');
  assert.equal(p.changed, 0, 'nothing else moves');
  assert.equal(p.suggested, 1);
  tx = (await a(`${B}/data`)).data.transactions;
  assert.equal(cat('ZORBLAX WIDGETS 0042'), 'Supplies');
  assert.equal(cat('ZORBLAX WIDGETS 0077'), before77, 'the other one waits for a click');
  assert.equal(tx.find(t => t.description === 'ZORBLAX WIDGETS 0077').guess, 'Supplies', 'with Supplies filled in');
  await upload('business checking.csv', 'Date,Description,Amount\n2026-05-01,ZORBLAX WIDGETS 0102,-60\n');
  tx = (await a(`${B}/data`)).data.transactions;
  assert.equal(tx.find(t => t.description === 'ZORBLAX WIDGETS 0102').guess, 'Supplies', 'next month comes pre-filled');
  // Saving the suggestion files it
  const z77 = tx.find(t => t.description === 'ZORBLAX WIDGETS 0077');
  await a(`${B}/transactions/bulk`, { json: { ids: [z77.id], category: 'Supplies' } });
  tx = (await a(`${B}/data`)).data.transactions;
  assert.equal(cat('ZORBLAX WIDGETS 0077'), 'Supplies');

  // "Just this one" files without learning; checks never become rules
  const plumb = tx.find(t => t.description === 'BLUE SKY PLUMBING');
  assert.deepEqual((await a(`${B}/transactions/${plumb.id}`, { method: 'PATCH', json: { category: 'Supplies', learn: false } })).data.learned, []);
  const ck = tx.find(t => t.description === 'CHECK 5002');
  assert.deepEqual((await a(`${B}/transactions/${ck.id}`, { method: 'PATCH', json: { category: 'Rent or lease' } })).data.learned, []);

  // Naming a check in the register files the bank line
  const c = await a(`${B}/checks`, { json: { check_no: '5001', date: '2026-03-02', payee: 'Main St Properties', amount: 1800, category: 'Rent or lease' } });
  assert.equal(c.data.matched, true);
  tx = (await a(`${B}/data`)).data.transactions;
  assert.ok(!tx.some(t => t.category === 'Checks & payments to review'));

  // "Looks right" locks in what Ledger picked
  const cc = tx.filter(t => t.category === 'Credit card payments').map(t => t.id);
  await a(`${B}/transactions/bulk`, { json: { ids: cc, confirm: true } });
  tx = (await a(`${B}/data`)).data.transactions;
  assert.ok(tx.filter(t => cc.includes(t.id)).every(t => t.source === 'manual' && t.category === 'Credit card payments'));
});

test('checks, Zelle and Cash App payments are expenses and land on the 1099 list', { skip }, async () => {
  const a = S.a;
  await a('/api/books', { json: { name: 'Crew Co' } });
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Crew Co').id}`;
  const form = new FormData();
  form.append('files', new Blob([['Date,Description,Amount', '2026-02-01,ZELLE TO JOHN SMITH 8812,-1500', '2026-03-01,ZELLE TO JOHN SMITH 9921,-1000',
    '2026-02-15,CASH APP*MARIA LOPEZ,-2100', '2026-02-20,CHECK 7001,-400', '2026-02-21,ADP PAYROLL,-3000', '2026-02-22,Zelle payment from ACME LLC,4000'].join('\n')]), 'checking.csv');
  const files = (await a(`${B}/preview`, { form })).data.files;
  await a(`${B}/import`, { json: { files } });
  const tx = (await a(`${B}/data`)).data.transactions;
  const cat = d => tx.find(t => t.description.startsWith(d)).category;
  assert.equal(cat('ZELLE TO JOHN'), 'Checks & payments to review');
  assert.equal(cat('CASH APP'), 'Checks & payments to review');
  assert.equal(cat('Zelle payment from'), 'Sales', 'money in by Zelle is a customer paying');
  const pnl = (await a(`${B}/reports/pnl?from=2026-01-01&to=2026-12-31&by=total`)).data;
  assert.equal(pnl.totals.expenses.total, 1500 + 1000 + 2100 + 400 + 3000, 'all counted as expenses');

  let r = (await a(`${B}/reports/1099?year=2026`)).data;
  const john = r.vendors.find(v => v.key === 'john smith');
  assert.deepEqual([john.name, john.nec, john.needs, john.methods], ['John Smith', 2500, true, ['Zelle']]);
  const maria = r.vendors.find(v => v.key === 'maria lopez');
  assert.deepEqual([maria.app, maria.needs, maria.methods], [2100, true, ['App']]);
  assert.ok(!r.vendors.some(v => /adp/.test(v.key)), 'payroll is never a 1099');
  assert.deepEqual(r.unnamedChecks, { count: 1, total: 400 });

  // Filing John as Contract labor teaches it, and he stays on the list
  const j = tx.find(t => t.description.startsWith('ZELLE TO JOHN SMITH 8812'));
  const p = (await a(`${B}/transactions/${j.id}`, { method: 'PATCH', json: { category: 'Contract labor' } })).data;
  assert.equal(p.learned[0].pattern, 'john smith');
  assert.equal(p.changed, 0);
  assert.equal(p.suggested, 1, 'his other payment has it filled in, waiting for a click');
  r = (await a(`${B}/reports/1099?year=2026`)).data;
  assert.ok(r.vendors.find(v => v.key === 'john smith').categories.includes('Contract labor'), 'his other payment waits for a click');
});

test('money out over $5,000 waits in Large items to sort, with a guess', { skip }, async () => {
  const a = S.a;
  await a('/api/books', { json: { name: 'Big Co' } });
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Big Co').id}`;
  const upload = async csv => {
    const form = new FormData(); form.append('files', new Blob([csv]), 'operating checking.csv');
    const files = (await a(`${B}/preview`, { form })).data.files;
    return a(`${B}/import`, { json: { files } });
  };
  await upload(['Date,Description,Amount', '2026-06-01,HOME DEPOT 4411,-7200', '2026-06-02,HOME DEPOT 4411,-300', '2026-06-03,ACME MACHINERY,-18000',
    '2026-06-04,AMEX EPAYMENT ACH PMT,-9000', '2026-06-05,ONLINE TRANSFER TO SAV 1234,-10000', '2026-06-06,CHECK 3100,-6500', '2026-06-07,Client deposit,25000',
    '2026-06-08,HOME DEPOT 5000,-5000'].join('\n'));
  let tx = (await a(`${B}/data`)).data.transactions;
  const get = d => tx.find(t => t.description === d);
  const big = tx.find(t => t.amount === -7200);
  assert.deepEqual([big.category, big.guess], ['Large items to sort', 'Supplies']);
  assert.equal(tx.find(t => t.amount === -300).category, 'Supplies', 'small ones file as usual');
  assert.equal(get('HOME DEPOT 5000').category, 'Supplies', 'exactly $5,000 is not over');
  assert.deepEqual([get('ACME MACHINERY').category, get('ACME MACHINERY').guess], ['Large items to sort', 'Uncategorized']);
  assert.equal(get('AMEX EPAYMENT ACH PMT').category, 'Credit card payments', 'card payments keep their bucket');
  assert.equal(get('ONLINE TRANSFER TO SAV 1234').category, 'Transfers');
  assert.equal(get('CHECK 3100').category, 'Checks & payments to review', 'big checks stay with checks, to name the payee');
  assert.equal(get('Client deposit').category, 'Sales', 'only money going out');

  // Counted as an expense while it waits, and on the CPA checklist
  const pnl = (await a(`${B}/reports/pnl?from=2026-01-01&to=2026-12-31&by=total`)).data;
  assert.equal(pnl.expenses.find(c => c.name === 'Large items to sort').total, 25200);
  const ready = (await a(`${B}/reports/year-end?year=2026`)).data;
  assert.match(ready.items.find(i => i.key === 'uncategorized').title, /3 transactions still need sorting/);

  // Sorting the machinery as Repairs teaches Ledger; the next big one from them comes with Repairs filled in
  const m = get('ACME MACHINERY');
  await a(`${B}/transactions/${m.id}`, { method: 'PATCH', json: { category: 'Repairs & maintenance' } });
  await upload('Date,Description,Amount\n2026-07-03,ACME MACHINERY,-12000\n');
  tx = (await a(`${B}/data`)).data.transactions;
  const next = tx.find(t => t.date === '2026-07-03');
  assert.deepEqual([next.category, next.guess], ['Large items to sort', 'Repairs & maintenance']);
});

test('a whole year: write-off hints, the write-off report and one Excel sheet per month', { skip }, async () => {
  const a = S.a;
  await a('/api/books', { json: { name: 'Year Co' } });
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Year Co').id}`;
  const rows = ['Date,Description,Amount'];
  for (let m = 1; m <= 12; m++) {
    const d = `2025-${String(m).padStart(2, '0')}`;
    rows.push(`${d}-03,STAPLES 0042,-120`, `${d}-09,CHIPOTLE 1123,-40`, `${d}-15,Customer deposit,3000`);
  }
  rows.push('2025-04-15,IRS USATAXPYMT,-2500', '2025-05-20,CITY PARKING TICKET,-75', '2025-06-02,WHOLE FOODS MARKET,-210', '2025-08-11,STAPLES DELL LAPTOP,-3200');
  const form = new FormData(); form.append('files', new Blob([rows.join('\n')]), 'operating checking.csv');
  const files = (await a(`${B}/preview`, { form })).data.files;
  await a(`${B}/import`, { json: { files } });

  const tx = (await a(`${B}/data`)).data.transactions;
  const wo = d => tx.find(t => t.description === d).wo.k;
  assert.equal(wo('STAPLES 0042'), 'yes');
  assert.equal(wo('CHIPOTLE 1123'), 'half', 'meals are 50%');
  assert.equal(wo('Customer deposit'), 'income');
  assert.equal(wo('IRS USATAXPYMT'), 'maybe', 'income tax is not a business expense');
  assert.equal(wo('CITY PARKING TICKET'), 'no', 'fines are never deductible');
  assert.equal(wo('WHOLE FOODS MARKET'), 'personal');
  assert.equal(wo('STAPLES DELL LAPTOP'), 'maybe', 'equipment may be depreciated');
  assert.ok(tx.every(t => t.wo.why), 'every hint says why');

  const rep = (await a(`${B}/reports/writeoffs?year=2025`)).data;
  const total = k => rep.totals.find(t => t.k === k)?.total || 0;
  assert.equal(total('yes'), 1440);
  assert.equal(total('half'), 480);
  assert.equal(rep.deductible, 1440 + 240);
  assert.deepEqual(rep.check.map(t => t.description).sort(), ['CITY PARKING TICKET', 'IRS USATAXPYMT', 'STAPLES DELL LAPTOP', 'WHOLE FOODS MARKET']);
  assert.equal((await a(`${B}/reports/writeoffs?year=2025&format=xlsx`)).status, 200);

  const x = await a(`${B}/export.xlsx`);
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.buf);
  assert.equal(wb.worksheets.length, 13, 'all transactions plus one sheet per month');
  assert.equal(wb.worksheets[1].name, '2025-01 Jan');
  const jan = wb.worksheets[1];
  const head = jan.getRow(1).values;
  assert.ok(head.includes('Write-off?') && head.includes('Why'));
  assert.equal(jan.rowCount, 1 + 3 + 3, 'header, 3 transactions, a blank and two total rows');

  // Monthly files of one account land in one account.
  const { accountFromFile } = await import('../lib/categorize.js');
  for (const n of ['checking 2026-01', 'Chase_Statement_Jan_2026', 'Wells Fargo Business Checking - March 2026']) assert.doesNotMatch(accountFromFile(n), /\d{4}|jan|march|statement/i, n);
  const f2 = new FormData(); f2.append('files', new Blob([rows.slice(0, 3).join('\n')]), 'Operating Checking 2025-02.csv');
  assert.equal((await a(`${B}/preview`, { form: f2 })).data.files[0].account, 'operating checking', 'matches the account already in the books');

  // Personal books don't get write-off hints.
  const P = `/api/b/${(await a('/api/me')).data.books.find(b => b.kind === 'personal')?.id}`;
  if (!P.endsWith('undefined')) assert.ok((await a(`${P}/data`)).data.transactions.every(t => !t.wo));
});

// The names of the files in a ZIP, from its central directory.
function zipNames(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = buf.readUInt32LE(end + 16);
  const names = [];
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    const n = buf.readUInt16LE(p + 28), x = buf.readUInt16LE(p + 30), c = buf.readUInt16LE(p + 32);
    names.push(buf.subarray(p + 46, p + 46 + n).toString('utf8'));
    p += 46 + n + x + c;
  }
  return names;
}
// One file's contents, by name.
async function zipText(buf, name) {
  const { inflateRawSync } = await import('node:zlib');
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8), size = buf.readUInt32LE(p + 18), n = buf.readUInt16LE(p + 26), x = buf.readUInt16LE(p + 28);
    const start = p + 30 + n + x, data = buf.subarray(start, start + size);
    if (buf.subarray(p + 30, p + 30 + n).toString('utf8') === name) return (method ? inflateRawSync(data) : data).toString('utf8');
    p = start + size;
  }
  return null;
}

test('the CPA package, W-9s, statements, and closing the year', { skip }, async () => {
  const a = S.a;
  await a('/api/books', { json: { name: 'Close Co' } });
  const id = (await a('/api/me')).data.books.find(b => b.name === 'Close Co').id, B = `/api/b/${id}`;
  const csv = ['Date,Description,Amount', '2025-03-01,STRIPE TRANSFER,9000', '2025-03-05,ZELLE TO JOHN SMITH,-2500', '2025-03-09,STAPLES 0042,-120',
    '2025-06-01,CHECK 101,-700', '2025-12-30,STAPLES 0042,-80'].join('\n');
  const form = new FormData(); form.append('files', new Blob([csv]), 'checking 2025.csv');
  const files = (await a(`${B}/preview`, { form })).data.files;
  const imp = (await a(`${B}/import`, { json: { files } })).data;
  // The statement itself is kept (once, however often it's sent).
  for (let i = 0; i < 2; i++) {
    const sf = new FormData(); sf.append('account', 'checking'); sf.append('year', '2025'); sf.append('files', new Blob([csv]), 'checking 2025.csv');
    assert.equal((await a(`${B}/statements`, { form: sf })).data.kept, i ? 0 : 1);
  }
  assert.equal((await a(`${B}/attachments`)).data.attachments.length, 0, 'statements are not listed with receipts');
  let tx = (await a(`${B}/data`)).data.transactions;
  const staples = tx.find(t => t.date === '2025-03-09');
  const rf = new FormData(); rf.append('transaction_id', staples.id); rf.append('files', new Blob(['%PDF-1.4 receipt']), 'scan.pdf');
  await a(`${B}/attachments`, { form: rf });
  const t99 = (await a(`${B}/reports/1099?year=2025`)).data;
  const john = t99.vendors.find(v => /john smith/i.test(v.name));
  assert.ok(john.needs);
  const wf = new FormData(); wf.append('key', john.key); wf.append('name', john.name); wf.append('file', new Blob(['%PDF-1.4 w9']), 'w9.pdf');
  assert.equal((await a(`${B}/vendors/w9`, { form: wf })).status, 200);
  const after = (await a(`${B}/reports/1099?year=2025`)).data.vendors.find(v => v.key === john.key);
  assert.ok(after.w9 && after.w9file, 'W-9 is on file');

  // The business profile for the CPA: saved, checked on the year-end list, and in the package.
  let ye = (await a(`${B}/reports/year-end?year=2025`)).data;
  assert.equal(ye.items.find(i => i.key === 'profile').ok, false, 'no EIN or owners yet');
  const saved = (await a(B, { method: 'PATCH', json: { name: 'Close Co', profile: { ein: '123456789', entity: 'partnership', activity: 'Medical billing',
    method: 'cash', owners: [{ name: 'Pat Owner', pct: 60 }, { name: 'Sam Partner', pct: 40, title: 'Partner' }], notes: 'Sold the building in October.', ssn: '000-00-0000' } } })).data;
  assert.equal(saved.profile.ein, '12-3456789');
  assert.equal(saved.profile.ssn, undefined, 'no Social Security numbers are kept');
  assert.equal((await a(B)).data.book.profile.owners.length, 2);
  ye = (await a(`${B}/reports/year-end?year=2025`)).data;
  assert.equal(ye.items.find(i => i.key === 'profile').ok, true);
  await a(B, { method: 'PATCH', json: { name: 'Close Co', profile: { notes: 'Sold the building in October. Partners paid out.' } } });
  assert.equal((await a(B)).data.book.profile.ein, '12-3456789', 'saving notes keeps the rest of the profile');

  // Each owner's personal return (1040): a checklist, documents, and what the business paid them.
  let ot = (await a(`${B}/owners/tax?year=2025`)).data;
  assert.deepEqual(ot.owners.map(o => o.name), ['Pat Owner', 'Sam Partner']);
  assert.equal(ot.owners[0].fromBooks.share, Math.round(ot.netProfit * 0.6 * 100) / 100);
  const put = await a(`${B}/owners/tax`, { method: 'PUT', json: { year: '2025', owner: 'Pat Owner',
    data: { filing: 'mfj', dependents: 2, items: { w2: { status: 'have' }, mortgage: { status: 'na' }, estfed: { status: 'have', amount: '$8,000' }, bogus: { status: 'have' } } } } });
  assert.equal(put.data.progress.done, 3);
  assert.equal(put.data.data.items.bogus, undefined);
  assert.equal((await a(`${B}/owners/tax`, { method: 'PUT', json: { year: '2025', owner: 'Nobody', data: {} } })).status, 400);
  const df = new FormData(); df.append('owner', 'Pat Owner'); df.append('year', '2025'); df.append('type', 'w2'); df.append('files', new Blob(['%PDF-1.4 w2']), 'W-2 Acme.pdf');
  assert.equal((await a(`${B}/owners/docs`, { form: df })).status, 200);
  ot = (await a(`${B}/owners/tax?year=2025`)).data;
  assert.equal(ot.owners[0].docs[0].filename, 'W-2 Acme.pdf');
  assert.ok(!(await a(`${B}/attachments`)).data.attachments.some(x => x.filename === 'W-2 Acme.pdf'), 'personal papers stay out of the receipts list');

  const zip = await a(`${B}/reports/year-end?year=2025&format=zip`);
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-type'), /zip/);
  const names = zipNames(zip.buf);
  assert.ok(names.includes('Read me first.txt'));
  assert.ok(names.includes('Close Co 2025 books.xlsx'));
  assert.ok(names.includes('1099s.csv'));
  assert.ok(names.includes('Receipts/2025-03/2025-03-09 STAPLES 0042 120.00.pdf'), names.join(' | '));
  assert.ok(names.includes('Statements/checking/checking 2025.csv'));
  assert.ok(names.some(n => /^W-9s\/John Smith\.pdf$/i.test(n)), names.join(' | '));
  const note = await zipText(zip.buf, 'Read me first.txt');
  assert.match(note, /NOT closed/, 'the cover note says the year is still open');
  assert.match(note, /Net profit/);
  assert.match(note, /EIN:\s+12-3456789/);
  assert.match(note, /Owner: Sam Partner:?\s+Partner · 40%/);
  assert.match(note, /Partners paid out/);
  assert.match(note, /OWNERS' PERSONAL RETURNS/);
  assert.ok(zipNames(zip.buf).includes('Owners/Pat Owner/W-2 Acme.pdf'), zipNames(zip.buf).join(' | '));
  const list1040 = await zipText(zip.buf, 'Owners/Pat Owner/1040 checklist 2025.txt');
  assert.match(list1040, /Married filing jointly/);
  assert.match(list1040, /\[HAVE IT\] W-2 wages\s+Files: W-2 Acme\.pdf/);
  assert.match(list1040, /\[HAVE IT\] Federal estimated tax payments: \$8,000/);
  assert.match(await zipText(zip.buf, '1099s.csv'), /John Smith,1099-NEC,1 Nonemployee compensation,2500\.00/i);

  // Close 2025: no more changes to it, but notes and check clearing still work.
  assert.equal((await a(`${B}/close`, { json: { year: 2099 } })).status, 400, "a year that isn't over can't be closed");
  assert.equal((await a(`${B}/close`, { json: { year: 2025 } })).status, 200);
  const st = (await a(`${B}/reports/year-end?year=2025`)).data;
  assert.equal(st.closedThrough, '2025-12-31');
  assert.ok(st.closed);
  const patch = await a(`${B}/transactions/${staples.id}`, { method: 'PATCH', json: { category: 'Supplies' } });
  assert.equal(patch.status, 409);
  assert.match(patch.data.error, /closed through December 31, 2025/);
  assert.equal((await a(`${B}/transactions/${staples.id}`, { method: 'PATCH', json: { note: 'printer paper' } })).status, 200);
  assert.equal((await a(`${B}/transactions/bulk`, { json: { ids: [staples.id], remove: true } })).status, 409);
  assert.equal((await a(`${B}/imports/${imp.summary[0].importId}`, { method: 'DELETE' })).status, 409);
  assert.equal((await a(`${B}/transactions`, { json: { date: '2025-05-05', description: 'Cash', amount: -10 } })).status, 409);
  // Learning a merchant doesn't touch the closed year.
  const later = new FormData(); later.append('files', new Blob(['Date,Description,Amount\n2025-11-02,STAPLES 0042,-15\n2026-01-04,STAPLES 0042,-60\n']), 'checking 2026-01.csv');
  const r2 = (await a(`${B}/import`, { json: { files: (await a(`${B}/preview`, { form: later })).data.files } })).data;
  assert.deepEqual([r2.summary[0].added, r2.summary[0].locked], [1, 1], 'the 2025 line is left out');
  const jan = (await a(`${B}/data`)).data.transactions.find(t => t.date === '2026-01-04');
  const learn = await a(`${B}/transactions/${jan.id}`, { method: 'PATCH', json: { category: 'Supplies' } });
  assert.equal(learn.status, 200);
  tx = (await a(`${B}/data`)).data.transactions;
  assert.equal(tx.find(t => t.date === '2025-12-30').category, 'Office expense', 'closed year unchanged');
  assert.match(await zipText((await a(`${B}/reports/year-end?year=2025&format=zip`)).buf, 'Read me first.txt'), /CLOSED through 2025-12-31/);

  assert.equal((await a(`${B}/reopen`, { json: { year: 2025 } })).status, 200);
  assert.equal((await a(`${B}/reports/year-end?year=2025`)).data.closedThrough, null);
  assert.equal((await a(`${B}/transactions/${staples.id}`, { method: 'PATCH', json: { category: 'Supplies' } })).status, 200);

  // A business with a closed year can still be deleted.
  await a(`${B}/close`, { json: { year: 2025 } });
  assert.equal((await a(B, { method: 'DELETE', json: { confirm: 'Close Co' } })).status, 200);
});

test('year-end stages, write-off decisions, and finishing with Claude', { skip }, async () => {
  const a = S.a;
  await a('/api/books', { json: { name: 'Stage Co' } });
  const id = (await a('/api/me')).data.books.find(b => b.name === 'Stage Co').id, B = `/api/b/${id}`;
  const rows = ['Date,Description,Amount'];
  for (let m = 1; m <= 12; m++) { const d = `2025-${String(m).padStart(2, '0')}`; rows.push(`${d}-02,STRIPE TRANSFER,5000`, `${d}-09,STAPLES 0042,-90`, `${d}-15,ADP PAYROLL,-2000`); }
  rows.push('2025-04-15,IRS USATAXPYMT,-3000', '2025-06-11,WHOLE FOODS MARKET,-140', '2025-07-01,ZORBLAX QUUX,-55');
  const form = new FormData(); form.append('files', new Blob([rows.join('\n')]), 'checking.csv');
  await a(`${B}/import`, { json: { files: (await a(`${B}/preview`, { form })).data.files } });

  let y = (await a(`${B}/yearend`)).data.years.find(x => x.year === '2025');
  assert.equal(y.left, 3, 'one to sort and two write-off questions');
  assert.equal(y.stage, 'almost', 'a few items left of 39');
  let r = (await a(`${B}/reports/year-end?year=2025`)).data;
  assert.equal(r.items.find(i => i.key === 'writeoffs').ok, false);
  assert.equal(r.claudeCan, 3);

  // Without Claude on this server, finishing says so.
  assert.equal((await a(`${B}/yearend/finish`, { json: { year: 2025 } })).status, 400);

  // The owner decides the questions and sorts the last one.
  let tx = (await a(`${B}/data`)).data.transactions;
  const get = d => tx.find(t => t.description === d);
  assert.equal((await a(`${B}/transactions/${get('IRS USATAXPYMT').id}/writeoff`, { json: { k: 'maybe' } })).status, 400);
  await a(`${B}/transactions/${get('IRS USATAXPYMT').id}/writeoff`, { json: { k: 'no' } });
  await a(`${B}/transactions/${get('WHOLE FOODS MARKET').id}/writeoff`, { json: { k: 'part', share: 0.25, why: 'Snacks for the office' } });
  await a(`${B}/transactions/${get('ZORBLAX QUUX').id}`, { method: 'PATCH', json: { category: 'Supplies', learn: false } });
  tx = (await a(`${B}/data`)).data.transactions;
  assert.deepEqual([get('IRS USATAXPYMT').wo.k, get('IRS USATAXPYMT').wo.by], ['no', 'you']);
  assert.equal(get('WHOLE FOODS MARKET').wo.label, '25% write-off');
  assert.match(get('WHOLE FOODS MARKET').wo.why, /You decided: Snacks for the office/);
  const wo = (await a(`${B}/reports/writeoffs?year=2025`)).data;
  assert.equal(wo.open, 0);
  assert.equal(wo.decided, 2);
  assert.equal(wo.deductible, 12 * 90 + 12 * 2000 + 55 + 35, 'decisions count by their share');

  y = (await a(`${B}/yearend`)).data.years.find(x => x.year === '2025');
  assert.equal(y.left, 0);
  assert.equal(y.stage, 'completed');
  assert.equal(y.percent, 100);

  // Undo a decision: back to an open question. Closed: a decision can't change.
  await a(`${B}/transactions/${get('IRS USATAXPYMT').id}/writeoff`, { json: { k: 'clear' } });
  assert.equal((await a(`${B}/yearend`)).data.years[0].stage, 'almost');
  await a(`${B}/transactions/${get('IRS USATAXPYMT').id}/writeoff`, { json: { k: 'no' } });
  await a(`${B}/close`, { json: { year: 2025 } });
  assert.equal((await a(`${B}/yearend`)).data.years[0].stage, 'closed');
  assert.equal((await a(`${B}/transactions/${get('IRS USATAXPYMT').id}/writeoff`, { json: { k: 'yes' } })).status, 409);
  const note = await zipText((await a(`${B}/reports/year-end?year=2025&format=zip`)).buf, 'Read me first.txt');
  assert.match(note, /2 decided by the owner/);
  assert.match(note, /None left undecided/);
});

test('PDF check tables: two checks on one line become two checks', async () => {
  const { parsePDFLines } = await import('../lib/parse.js');
  const { accountFromFile } = await import('../lib/categorize.js');
  const rows = parsePDFLines(['Statement 07/01/26 - 07/31/26', '07/09/26 204* -1,200.00 07/23/26 213* -3,000.00', '201 07/11 600.00', '07/03 STARBUCKS #1234 5.75']).rows;
  assert.deepEqual(rows.map(r => [r.date, r.description, r.amount]), [
    ['2026-07-09', 'CHECK 204', -1200], ['2026-07-23', 'CHECK 213', -3000], ['2026-07-11', 'CHECK 201', -600], ['2026-07-03', 'STARBUCKS #1234', 5.75]]);
  assert.equal(accountFromFile('7-26eStmt'), 'Bank account');
  const bal = parsePDFLines(['Statement 07/01/26', '07/02 STRIPE TRANSFER 5,000.00', 'Daily ledger balance summary', '07/01 12,345.67 07/02 17,345.67', '07/31 13,145.67',
    'Checks paid', '07/09 204* 1,200.00', '08/01 99,000.00 08/02 1,000.00']).rows;
  assert.deepEqual(bal.map(r => r.description), ['STRIPE TRANSFER', 'CHECK 204'], 'balances are not transactions');
});

test('Statement file names with month/year become a plain account name', async () => {
  const { accountFromFile } = await import('../lib/categorize.js');
  for (const n of ['11/2026eStmt', '112026eStmt', 'Nov2026eStmt', '7-26eStmt']) assert.equal(accountFromFile(n), 'Bank account');
  assert.equal(accountFromFile('Capital One Visa x4421 (1)'), 'Capital One Visa x4421');
  const { parsePDFLines } = await import('../lib/parse.js');
  const { rows } = parsePDFLines(['11/04 1184* -1,200.00 11/16/26 1188 -22,700.00'], 2026);
  assert.deepEqual(rows.map(r => [r.description, r.amount]), [['CHECK 1184', -1200], ['CHECK 1188', -22700]]);
});

// A real (tiny) PDF with one line of text per row, for the PDF reader.
function makePDF(lines) {
  const esc = s => s.replace(/[\\()]/g, m => '\\' + m);
  const stream = 'BT /F1 9 Tf 12 TL 40 760 Td ' + lines.map(l => `(${esc(l)}) Tj T*`).join(' ') + ' ET';
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n'; const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

test('Fix my books: balance check, re-read, merged checks, repeats, account rename', { skip }, async () => {
  const c = client();
  await c('/api/auth/login', { json: { email: 'a@example.com', password: 'correct horse battery' } });
  const nb = await c('/api/books', { json: { name: 'Repair Co', kind: 'business' } });
  const B = `/api/b/${nb.data.id}`;
  // The statement as the bank printed it.
  const pdf = makePDF(['Business Checking November 2026', 'Beginning balance on 11/01/26 $30,000.00',
    '11/03 HOME DEPOT 1234 -500.00', '11/05 CUSTOMER DEPOSIT 2,000.00',
    'Checks paid', '11/04 1184* -1,200.00 11/16/26 1188 -22,700.00',
    'Daily ledger balance', '11/03 29,500.00 11/05 31,500.00', 'Ending balance on 11/30/26 $7,600.00']);
  const form = new FormData(); form.append('files', new Blob([pdf]), '11-2026eStmt.pdf');
  const prev = await c(`${B}/preview`, { form });
  const f = prev.data.files[0];
  assert.equal(f.account, 'Bank account');
  assert.deepEqual(f.rows.map(r => r.amount), [-500, 2000, -1200, -22700]);
  assert.equal(f.check.ok, true, JSON.stringify(f.check));

  // What an older version read: the two checks on one line, plus a balance line.
  const old = { ...f, account: '11/2026eStmt', stated: { begin: 30000, end: 7600 }, rows: [
    { date: '2026-11-03', description: 'HOME DEPOT 1234', amount: -500 },
    { date: '2026-11-05', description: 'CUSTOMER DEPOSIT', amount: 2000 },
    { date: '2026-11-04', description: '1184* -1,200.00 11/16/26 1188', amount: -22700 },
    { date: '2026-11-03', description: '29,500.00 11/05', amount: 31500 }] };
  delete old.check;
  // And the same deposit again under another name.
  const twice = { name: 'checking.csv', account: 'Business Checking', rows: [{ date: '2026-11-05', description: 'CUSTOMER DEPOSIT', amount: 2000 }, { date: '2026-11-20', description: 'RENT', amount: -1000 }] };
  await c(`${B}/import`, { json: { files: [old, twice] } });
  let d = (await c(`${B}/data`)).data;
  const imp = d.imports.find(i => i.account === '11/2026eStmt');
  assert.equal(imp.check.ok, false);
  // The statement file itself was kept, as the page does after an import.
  const sf = new FormData(); sf.append('account', '11/2026eStmt'); sf.append('year', '2026'); sf.append('files', new Blob([pdf]), '11-2026eStmt.pdf');
  assert.equal((await c(`${B}/statements`, { form: sf })).status, 200);

  const r = await c(`${B}/repair`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.reread, 1);
  d = (await c(`${B}/data`)).data;
  const lines = d.transactions.filter(t => t.account === '11/2026eStmt').map(t => `${t.description} ${t.amount}`).sort();
  assert.deepEqual(lines, ['CHECK 1184 -1200', 'CHECK 1188 -22700', 'CUSTOMER DEPOSIT 2000', 'HOME DEPOT 1234 -500'], lines.join(' | '));
  assert.equal(d.imports.find(i => i.account === '11/2026eStmt').check.ok, true);
  assert.equal(d.transactions.filter(t => t.description === 'CUSTOMER DEPOSIT').length, 1, 'the repeat is gone, kept with the statement that adds up');
  assert.deepEqual(r.data.unclear.map(a => a.name), ['11/2026eStmt']);

  // Undo puts it all back.
  await c(`${B}/transactions/bulk`, { json: { ids: r.data.added, remove: true } });
  await c(`${B}/transactions/restore`, { json: { rows: r.data.removed } });
  assert.equal((await c(`${B}/data`)).data.transactions.length, 6);
  await c(`${B}/repair`, { method: 'POST' });

  // Fold the file-named account into the real one.
  const mv = await c(`${B}/accounts/rename`, { json: { from: '11/2026eStmt', to: 'Business Checking' } });
  assert.equal(mv.data.moved, 4);
  d = (await c(`${B}/data`)).data;
  assert.deepEqual([...new Set(d.transactions.map(t => t.account))], ['Business Checking']);
  assert.equal(d.transactions.length, 5);
  // Dropping the same statement in again adds nothing.
  const again = await c(`${B}/import`, { json: { files: [{ ...f, account: 'Business Checking' }] } });
  assert.equal(again.data.summary[0].added, 0);
});

test('Text reader merged-check repair without a kept file', { skip }, async () => {
  const { parsePDFLines, statedBalances, balanceCheck } = await import('../lib/parse.js');
  assert.deepEqual(statedBalances(['Previous Balance $1,000.00', 'New Balance $1,250.00']), { begin: 1000, end: 1250 });
  assert.equal(balanceCheck({ begin: 1000, end: 1250 }, -250).ok, true, 'card: purchases raise the balance');
  assert.equal(balanceCheck({ begin: 1000, end: 1250 }, -200).off, 50);
  assert.equal(parsePDFLines(['11/04/2026 1184* -1,200.00 11/16/26 1188 -22700.00']).rows.length, 2);
});

test('Contractors: add once, pick while sorting, on the 1099 list; payees from check pictures', { skip }, async () => {
  const c = client();
  await c('/api/auth/login', { json: { email: 'a@example.com', password: 'correct horse battery' } });
  const nb = await c('/api/books', { json: { name: 'Crew Co', kind: 'business' } });
  const B = `/api/b/${nb.data.id}`;
  const add = await c(`${B}/contractors`, { json: { names: ['John Smith', 'ABC Plumbing LLC'], category: 'Contract labor' } });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  assert.deepEqual(add.data.contractors.map(x => x.name), ['ABC Plumbing LLC', 'John Smith']);
  await c(`${B}/import`, { json: { files: [{ name: 'bank.csv', account: 'Business Checking', rows: [
    { date: '2026-03-02', description: 'ZELLE PAYMENT TO JOHN SMITH 88812', amount: -2500 },
    { date: '2026-03-09', description: 'CHECK 222', amount: -950, payee: 'ABC Plumbing' }, // name read from the check's picture
    { date: '2026-03-12', description: 'CASH APP*JSMITH', amount: -400 },
    { date: '2026-03-15', description: 'CHECK 223', amount: -700 }] }] } });
  let d = (await c(`${B}/data`)).data;
  const by = s => d.transactions.find(t => t.description === s);
  assert.equal(by('ZELLE PAYMENT TO JOHN SMITH 88812').category, 'Contract labor', 'a contractor files themselves');
  assert.equal(by('CHECK 222').payee, 'ABC Plumbing');
  assert.equal(by('CHECK 222').category, 'Contract labor');
  assert.equal(by('CHECK 223').category, 'Checks & payments to review');
  assert.equal(d.contractors.length, 2);
  // Picking a contractor for an app payment while sorting.
  const app = by('CASH APP*JSMITH');
  const p = await c(`${B}/transactions/${app.id}`, { method: 'PATCH', json: { payee: 'John Smith', category: 'Contract labor' } });
  assert.equal(p.status, 200);
  d = (await c(`${B}/data`)).data;
  assert.equal(by('CASH APP*JSMITH').payee, 'John Smith');
  const v = (await c(`${B}/reports/1099?year=2026`)).data;
  const john = v.vendors.find(x => x.name === 'John Smith');
  assert.ok(john, JSON.stringify(v.vendors.map(x => x.name)));
  assert.equal(john.nec, 2500);
  assert.ok(v.vendors.find(x => x.name === 'ABC Plumbing LLC'), 'shown with the name as typed');
  // Taking someone off the list.
  const rm = await c(`${B}/contractors/${encodeURIComponent(add.data.contractors[0].key)}`, { method: 'DELETE' });
  assert.deepEqual(rm.data.contractors.map(x => x.name), ['John Smith']);
});

test('Loans to others are not expenses, and the CPA note lists them', { skip }, async () => {
  const c = client();
  await c('/api/auth/login', { json: { email: 'a@example.com', password: 'correct horse battery' } });
  const nb = await c('/api/books', { json: { name: 'Lender Co', kind: 'business' } });
  const B = `/api/b/${nb.data.id}`;
  await c(`${B}/import`, { json: { files: [{ name: 'bank.csv', account: 'Business Checking', rows: [
    { date: '2026-01-30', description: 'WIRE TYPE:BOOK OUT DATE:260130 TIME:1411 ET TRN:2026013000564841 RELATED', amount: -100000 },
    { date: '2026-06-30', description: 'WIRE IN FROM RELATED BUSINESS', amount: 20000 },
    { date: '2026-02-01', description: 'CUSTOMER DEPOSIT', amount: 50000 }] }] } });
  let d = (await c(`${B}/data`)).data;
  assert.ok(d.categories.some(x => x.name === 'Loans to others' && x.kind === 'transfer'));
  const wire = d.transactions.find(t => t.amount === -100000), back = d.transactions.find(t => t.amount === 20000);
  await c(`${B}/transactions/bulk`, { json: { ids: [wire.id, back.id], category: 'Loans to others', learn: false } });
  d = (await c(`${B}/data`)).data;
  assert.equal(d.transactions.find(t => t.id === wire.id).wo.k, 'na');
  const tax = (await c(`${B}/reports/tax-summary?year=2026`)).data;
  assert.equal(tax.deductions || 0, 0, 'the loan is not a deduction');
  const zip = await c(`${B}/reports/year-end?year=2026&format=zip`);
  const readme = await zipText(zip.buf, 'Read me first.txt');
  assert.match(readme, /Loans to others: \$100,000\.00 out, \$20,000\.00 in during 2026/);
});

test('PDF lines whose amount wraps onto the next line', async () => {
  const { parsePDFLines } = await import('../lib/parse.js');
  const { rows } = parsePDFLines(['03/03/25 Zelle payment to JOHN SMITH', 'Conf# x8812 -500.00', '03/05/25 CHECKCARD 0304 HOME DEPOT -45.10']);
  assert.deepEqual(rows.map(r => [r.date, r.amount]), [['2025-03-03', -500], ['2025-03-05', -45.1]]);
});

test('Undo and History: any change can be put back, and redone', { skip }, async () => {
  const c = client();
  await c('/api/auth/login', { json: { email: 'a@example.com', password: 'correct horse battery' } });
  const nb = await c('/api/books', { json: { name: 'Undo Co', kind: 'business' } });
  const B = `/api/b/${nb.data.id}`;
  const imp = await c(`${B}/import`, { json: { files: [{ name: 'bank.csv', account: 'Business Checking', rows: [
    { date: '2026-04-01', description: 'HOME DEPOT 1234', amount: -120 },
    { date: '2026-04-02', description: 'HOME DEPOT 5678', amount: -80 },
    { date: '2026-04-03', description: 'CUSTOMER DEPOSIT', amount: 5000 }] }] } });
  assert.equal(imp.data._change.label, 'Imported statements');
  let d = (await c(`${B}/data`)).data;
  const hd = d.transactions.find(t => t.description === 'HOME DEPOT 1234');
  const before = Object.fromEntries(d.transactions.map(t => [t.id, t.category]));
  // A category change that teaches a rule; the other Home Depot line gets it suggested.
  const ch = await c(`${B}/transactions/${hd.id}`, { method: 'PATCH', json: { category: 'Repairs & maintenance' } });
  assert.equal(ch.data._change.label, 'Filed as Repairs & maintenance');
  d = (await c(`${B}/data`)).data;
  assert.equal(d.transactions.find(t => t.id === hd.id).category, 'Repairs & maintenance');
  assert.equal(d.transactions.find(t => t.description === 'HOME DEPOT 5678').guess, 'Repairs & maintenance');
  assert.ok(d.rules.length >= 1);
  // Then deleting a transaction.
  const dep = d.transactions.find(t => t.description === 'CUSTOMER DEPOSIT');
  await c(`${B}/transactions/bulk`, { json: { ids: [dep.id], remove: true } });
  let h = (await c(`${B}/history`)).data.changes;
  assert.deepEqual(h.map(x => x.label), ['Deleted transactions', 'Filed as Repairs & maintenance', 'Imported statements']);
  // Undo the delete.
  const u1 = await c(`${B}/history/${h[0].id}/undo`, { method: 'POST' });
  assert.equal(u1.status, 200, JSON.stringify(u1.data));
  d = (await c(`${B}/data`)).data;
  assert.ok(d.transactions.some(t => t.id === dep.id), 'the deposit is back');
  // Undo the category change: the line, the suggestion and the rule go back.
  const u2 = await c(`${B}/history/${h[1].id}/undo`, { method: 'POST' });
  assert.equal(u2.status, 200);
  d = (await c(`${B}/data`)).data;
  assert.deepEqual(Object.fromEntries(d.transactions.map(t => [t.id, t.category])), before);
  assert.equal(d.rules.length, 0);
  // Redo it (undo the undo).
  const u3 = await c(`${B}/history/${u2.data._change.id}/undo`, { method: 'POST' });
  assert.equal(u3.status, 200);
  d = (await c(`${B}/data`)).data;
  assert.equal(d.transactions.find(t => t.id === hd.id).category, 'Repairs & maintenance');
  h = (await c(`${B}/history`)).data.changes;
  assert.ok(!h.find(x => x.id === ch.data._change.id).undone_at, 'redone');
  // Undo the import: everything it added goes.
  const u4 = await c(`${B}/history/${imp.data._change.id}/undo`, { method: 'POST' });
  assert.equal(u4.status, 200, JSON.stringify(u4.data));
  assert.equal((await c(`${B}/data`)).data.transactions.length, 0);
  assert.equal((await c(`${B}/history/${imp.data._change.id}/undo`, { method: 'POST' })).status, 409, 'only once');
});

test('Charitable donations: their own bucket, not a Schedule C expense, listed for the CPA', { skip }, async () => {
  const c = client();
  await c('/api/auth/login', { json: { email: 'a@example.com', password: 'correct horse battery' } });
  const nb = await c('/api/books', { json: { name: 'Giving Co', kind: 'business' } });
  const B = `/api/b/${nb.data.id}`;
  await c(`${B}/import`, { json: { files: [{ name: 'bank.csv', account: 'Business Checking', rows: [
    { date: '2026-05-03', description: 'GRACE COMMUNITY CHURCH ONLINE GIVING', amount: -500 },
    { date: '2026-06-03', description: 'GRACE COMMUNITY CHURCH ONLINE GIVING', amount: -100 },
    { date: '2026-07-01', description: 'ST JUDE CHILDRENS RESEARCH', amount: -75 },
    { date: '2026-07-02', description: 'CHECK 1201', amount: -300 }] }] } });
  let d = (await c(`${B}/data`)).data;
  assert.ok(d.categories.some(x => x.name === 'Charitable donations'));
  const church = d.transactions.filter(t => /CHURCH/.test(t.description));
  assert.ok(church.every(t => t.category === 'Charitable donations'), church.map(t => t.category).join());
  assert.equal(church[0].wo.k, 'na');
  // A check to a non-profit, named while sorting.
  const ck = d.transactions.find(t => t.description === 'CHECK 1201');
  await c(`${B}/checks`, { json: { check_no: '1201', date: ck.date, payee: 'Habitat for Humanity', amount: 300, category: 'Charitable donations', account: 'Business Checking' } });
  const tax = (await c(`${B}/reports/tax-summary?year=2026`)).data;
  assert.equal(tax.deductions || 0, 0, 'not on Schedule C');
  const v = (await c(`${B}/reports/1099?year=2026`)).data;
  assert.ok(!v.vendors.some(x => /habitat|church/i.test(x.name)), 'no 1099s for charities');
  const zip = await c(`${B}/reports/year-end?year=2026&format=zip`);
  const readme = await zipText(zip.buf, 'Read me first.txt');
  assert.match(readme, /CHARITABLE DONATIONS/);
  assert.match(readme, /\$600\.00 in 2 gifts \(1 of \$250 or more/);
  assert.match(readme, /Habitat for Humanity: \$300\.00/);
  assert.match(readme, /Total: \$975\.00/);
});

test('Naming one Zelle payee changes only that payment; the others wait to be saved', { skip }, async () => {
  const a = S.a;
  await a('/api/books', { json: { name: 'Phone Pay Co' } });
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Phone Pay Co').id}`;
  const form = new FormData();
  form.append('files', new Blob([['Date,Description,Amount', '2026-09-10,ZELLE TO 8325551234 CONF# AB12,-400', '2026-10-10,ZELLE TO 832-555-1234 CONF# CD34,-400',
    '2026-09-12,ZELLE FROM 8325551234 CONF# GH78,90'].join('\n')]), 'checking.csv');
  await a(`${B}/import`, { json: { files: (await a(`${B}/preview`, { form })).data.files } });
  let tx = (await a(`${B}/data`)).data.transactions;
  const by = s => tx.find(t => t.description.includes(s));
  // The same person is recognised (for the pre-filled Pay to box) however the number is written.
  assert.equal(by('AB12').who, 'zelle 8325551234');
  assert.equal(by('CD34').who, 'zelle 8325551234');
  assert.equal(by('GH78').who, undefined, 'money coming in is not a payment to someone');
  const r = await a(`${B}/transactions/${by('AB12').id}`, { method: 'PATCH', json: { payee: 'Maria Garcia', category: 'Contract labor', learn: false } });
  assert.equal(r.status, 200);
  tx = (await a(`${B}/data`)).data.transactions;
  assert.deepEqual([by('AB12').payee, by('AB12').category], ['Maria Garcia', 'Contract labor']);
  assert.deepEqual([by('CD34').payee, by('CD34').category], ['', 'Checks & payments to review'], 'nothing else is saved without a click');
});

test('A debit-card line with only bank wording is not guessed', { skip }, async () => {
  const a = S.a;
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Phone Pay Co').id}`;
  const form = new FormData();
  form.append('files', new Blob([['Date,Description,Amount', '2026-12-05,"DBCRD PUR AP, AUT 120525 VISA DDA PUR AP",-31.40',
    '2026-12-06,"DBCRD PUR AP, AUT 120625 VISA DDA PUR AP STARBUCKS 4411",-6.25'].join('\n')]), 'debit.csv');
  await a(`${B}/import`, { json: { files: (await a(`${B}/preview`, { form })).data.files } });
  const tx = (await a(`${B}/data`)).data.transactions;
  assert.notEqual(tx.find(t => t.amount === -31.4).category, 'Supplies');
  assert.equal(tx.find(t => t.amount === -6.25).category, 'Meals', 'a line that names a merchant is sorted by it');
});

test('A line with only bank wording teaches nothing', { skip }, async () => {
  const a = S.a;
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Phone Pay Co').id}`;
  const form = new FormData();
  form.append('files', new Blob([['Date,Description,Amount', '2026-08-20,DEBIT,-8000', '2026-08-21,DEBIT,-120', '2026-08-22,"DEBIT POS AP, AUT 082225 DDA PURCHASE AP",-15.74'].join('\n')]), 'aug.csv');
  await a(`${B}/import`, { json: { files: (await a(`${B}/preview`, { form })).data.files } });
  let tx = (await a(`${B}/data`)).data.transactions;
  const r = (await a(`${B}/transactions/${tx.find(t => t.amount === -8000).id}`, { method: 'PATCH', json: { category: 'Sales' } })).data;
  assert.deepEqual(r.learned, [], 'no rule from the word DEBIT');
  tx = (await a(`${B}/data`)).data.transactions;
  assert.ok(!tx.some(t => t.guess === 'Sales'), 'nothing else gets Sales suggested');
});

test('An incoming wire read as money out can be switched to money in', { skip }, async () => {
  const a = S.a;
  const B = `/api/b/${(await a('/api/me')).data.books.find(b => b.name === 'Phone Pay Co').id}`;
  const form = new FormData();
  form.append('files', new Blob([['Date,Description,Amount', '2025-10-10,"WIRE TRANSFER INCOMING, 1/MASSACHUSETTS IOLTA TRUST ACCOUNT",-1063370'].join('\n')]), 'oct.csv');
  await a(`${B}/import`, { json: { files: (await a(`${B}/preview`, { form })).data.files } });
  let t = (await a(`${B}/data`)).data.transactions.find(x => x.amount === -1063370);
  assert.equal(t.category, 'Large items to sort');
  const r = (await a(`${B}/transactions/${t.id}`, { method: 'PATCH', json: { flip: true } })).data;
  assert.equal(r.amount, 1063370);
  t = (await a(`${B}/data`)).data.transactions.find(x => x.id === t.id);
  assert.equal(t.amount, 1063370);
  assert.equal(t.category, 'Uncategorized', 'money in to sort, no longer a large item');
  const h = (await a(`${B}/history`)).data;
  assert.equal((h.changes || h)[0].label, 'Switched money in / money out');
});

test('Balance sheet, trial balance and statements in one PDF', { skip }, async () => {
  const c = client();
  await c('/api/auth/login', { json: { email: 'a@example.com', password: 'correct horse battery' } });
  const B = `/api/b/${(await c('/api/books', { json: { name: 'Balance Co', kind: 'business' } })).data.id}`;
  // A checking statement that says it ends with $12,000, a card, a loan, a property purchase and a draw.
  await c(`${B}/import`, { json: { files: [
    { name: 'dec.pdf', account: 'Business Checking', stated: { begin: 5000, end: 12000 }, rows: [
      { date: '2025-12-01', description: 'CUSTOMER PAYMENT ACME', amount: 20000 },
      { date: '2025-12-02', description: 'LOAN FROM BANK', amount: 50000 },
      { date: '2025-12-03', description: 'SJS TITLE CLOSING', amount: -60000 },
      { date: '2025-12-04', description: 'OWNER DRAW', amount: -3000 }] },
    { name: 'visa.csv', account: 'Visa Card', rows: [{ date: '2025-12-05', description: 'HOME DEPOT', amount: -400 }] }] } });
  const tx = (await c(`${B}/data`)).data.transactions;
  const id = d => tx.find(t => t.description.startsWith(d)).id;
  for (const [d, category] of [['CUSTOMER', 'Sales'], ['LOAN', 'Loans received'], ['SJS', 'Property & equipment purchases'], ['OWNER', 'Owner draw'], ['HOME DEPOT', 'Supplies']])
    await c(`${B}/transactions/${id(d)}`, { method: 'PATCH', json: { category } });
  const b = (await c(`${B}/reports/balance?year=2025`)).data;
  const line = (list, re) => list.find(x => re.test(x.name))?.amount;
  assert.equal(line(b.assets, /^Cash: Business Checking/), 12000, 'cash is the statement\'s own ending balance');
  assert.equal(line(b.assets, /^Property/), 60000);
  assert.equal(line(b.liabilities, /^Loans owed/), 50000);
  assert.equal(line(b.liabilities, /Visa Card/), 400);
  assert.equal(b.netIncome, 19600);
  assert.equal(line(b.equity, /^Owner draws/), -3000);
  assert.equal(b.totalAssets, Math.round((b.totalLiabilities + b.totalEquity) * 100) / 100, 'it balances');
  assert.equal(b.debits, b.credits, 'the trial balance balances');
  assert.ok(b.tb.find(x => x.name === 'Sales' && x.credit === 20000));
  const x = await c(`${B}/reports/balance?year=2025&format=xlsx&only=trial`);
  assert.equal(x.status, 200); assert.match(x.headers.get('content-type'), /spreadsheetml/);
  // Statements: none yet, then two kept PDFs come back as one.
  assert.equal((await c(`${B}/reports/statements.pdf?year=2025`)).status, 404);
  const sf = new FormData(); sf.append('account', 'Business Checking'); sf.append('year', '2025');
  sf.append('files', new Blob([makePDF(['Statement one'])]), 'dec.pdf'); sf.append('files', new Blob([makePDF(['Statement two'])]), 'nov.pdf');
  await c(`${B}/statements`, { form: sf });
  assert.equal((await c(`${B}/reports/statements?year=2025`)).data.statements.length, 2);
  const p = await c(`${B}/reports/statements.pdf?year=2025`);
  assert.equal(p.status, 200); assert.match(p.headers.get('content-type'), /pdf/);
  const { PDFDocument } = await import('pdf-lib');
  assert.equal((await PDFDocument.load(p.buf)).getPageCount(), 2);
});
