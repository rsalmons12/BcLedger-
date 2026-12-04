// End-to-end API tests against a real PostgreSQL database.
// Needs TEST_DATABASE_URL (it WIPES that database). Skipped when unset.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createPool, migrate } from '../lib/db.js';
import { createApp } from '../server.js';

const url = process.env.TEST_DATABASE_URL;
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
  return async (path, { method = 'GET', json, form, csrf = true } = {}) => {
    const headers = { cookie };
    if (csrf) headers['X-Ledger'] = '1';
    let body;
    if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(base + path, { method: json !== undefined && method === 'GET' ? 'POST' : method, headers, body, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
}

async function importFiles(c, paths) {
  const form = new FormData();
  for (const p of paths) form.append('files', new Blob([fs.readFileSync(p)]), p.split('/').pop());
  const prev = await c('/api/preview', { method: 'POST', form });
  assert.equal(prev.status, 200);
  return c('/api/import', { json: { files: prev.data.files.filter(f => !f.error) } });
}

test('accounts, import, isolation', { skip: !url && 'set TEST_DATABASE_URL to run' }, async () => {
  const a = client(), b = client();

  // Not signed in
  assert.equal((await a('/api/data')).status, 401);
  assert.equal((await a('/')).headers.get('location'), '/login');

  // Sign-up rules
  assert.equal((await a('/api/auth/signup', { json: { email: 'a@example.com', password: 'short' } })).status, 400);
  assert.equal((await a('/api/auth/signup', { json: { email: 'a@example.com', password: 'correct horse battery' }, csrf: false })).status, 403, 'CSRF header required');
  assert.equal((await a('/api/auth/signup', { json: { email: 'A@Example.com', password: 'correct horse battery' } })).status, 200);
  assert.equal((await b('/api/auth/signup', { json: { email: 'b@example.com', password: 'another long password' } })).status, 403, 'sign-ups close after the first account');
  process.env.ALLOW_SIGNUP = '1';
  assert.equal((await b('/api/auth/signup', { json: { email: 'a@example.com', password: 'another long password' } })).status, 409);
  assert.equal((await b('/api/auth/signup', { json: { email: 'b@example.com', password: 'another long password' } })).status, 200);
  delete process.env.ALLOW_SIGNUP;

  // Import + dedupe
  const imp = await importFiles(a, ['samples/checking-sample.csv', 'samples/credit-card-sample.csv']);
  assert.equal(imp.status, 200);
  assert.deepEqual(imp.data.summary.map(s => [s.added, s.skipped]), [[33, 0], [102, 0]]);
  const again = await importFiles(a, ['samples/checking-sample.csv']);
  assert.deepEqual(again.data.summary.map(s => [s.added, s.skipped]), [[0, 33]]);

  const da = (await a('/api/data')).data;
  assert.equal(da.email, 'a@example.com');
  assert.equal(da.transactions.length, 135);
  assert.equal(typeof da.transactions[0].amount, 'number');
  assert.match(da.transactions[0].date, /^\d{4}-\d{2}-\d{2}$/);
  const payroll = da.transactions.find(t => t.description.includes('PAYROLL'));
  assert.equal(payroll.category, 'Income');
  assert.equal(payroll.amount, 3850);
  const card = da.transactions.find(t => t.description === 'NETFLIX.COM');
  assert.ok(card.amount < 0, 'card charges flipped to money out');

  // B sees nothing of A's and can't touch it
  const db = (await b('/api/data')).data;
  assert.equal(db.transactions.length, 0);
  await b(`/api/transactions/${payroll.id}`, { method: 'PATCH', json: { category: 'Dining' } });
  await b('/api/transactions/bulk', { json: { ids: [payroll.id], remove: true } });
  await b(`/api/imports/${da.imports[0].id}`, { method: 'DELETE' });
  const da2 = (await a('/api/data')).data;
  assert.equal(da2.transactions.length, 135);
  assert.equal(da2.transactions.find(t => t.id === payroll.id).category, 'Income');

  // B importing the same file gets its own copy
  const bi = await importFiles(b, ['samples/checking-sample.csv']);
  assert.equal(bi.data.summary[0].added, 33);

  // Rules re-file, manual edits stick
  const harbor = da2.transactions.find(t => t.description.startsWith('HARBOR SUPPLY'));
  if (harbor) {
    const r = await a('/api/rules', { json: { pattern: 'harbor supply', category: 'Shopping' } });
    assert.ok(r.data.changed >= 1);
    assert.equal((await a('/api/data')).data.transactions.find(t => t.id === harbor.id).category, 'Shopping');
  }
  await a(`/api/transactions/${payroll.id}`, { method: 'PATCH', json: { category: 'Transfers' } });
  await a('/api/rules', { json: { pattern: 'acme corp payroll', category: 'Dining' } });
  assert.equal((await a('/api/data')).data.transactions.find(t => t.id === payroll.id).category, 'Transfers');

  // Undo a delete
  const victim = { ...payroll, category: 'Transfers', source: 'manual' };
  await a('/api/transactions/bulk', { json: { ids: [payroll.id], remove: true } });
  assert.equal((await a('/api/data')).data.transactions.length, 134);
  await a('/api/transactions/restore', { json: { rows: [victim] } });
  assert.equal((await a('/api/data')).data.transactions.length, 135);

  // Export
  const csv = await a('/api/export.csv');
  assert.equal(csv.status, 200);
  assert.equal(csv.data.split('\n').length, 136);

  // Wrong password, logout
  const c = client();
  assert.equal((await c('/api/auth/login', { json: { email: 'a@example.com', password: 'nope nope nope' } })).status, 401);
  assert.equal((await c('/api/auth/login', { json: { email: 'a@example.com', password: 'correct horse battery' } })).status, 200);
  assert.equal((await c('/api/data')).status, 200);
  await c('/api/auth/logout', { json: {} });
  assert.equal((await c('/api/data')).status, 401);
});
