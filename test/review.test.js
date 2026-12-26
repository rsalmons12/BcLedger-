import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReview, resolveFinding } from '../lib/review.js';

const tx = (id, date, description, amount, category, extra = {}) => ({ id, date, description, amount, category, account: 'Checking', payee: '', note: '', ...extra });
const rows = [
  tx('a', '2025-01-05', 'CHIPOTLE 1123', -14.5, 'Supplies'), tx('b', '2025-02-05', 'CHIPOTLE 1123', -18, 'Supplies'),
  tx('c', '2025-10-10', 'WIRE TRANSFER INCOMING IOLTA', 1063370, 'Sales'),
  tx('d', '2025-03-01', 'HOME DEPOT 44', -60, 'Supplies'), tx('e', '2025-03-01', 'HOME DEPOT 44', -60, 'Supplies'),
  tx('f', '2025-10-14', 'WIRE OUT KA MANAGEMENT', -300000, 'Pass-through funds', { note: 'their share' }),
];

test('the year is condensed into numbered lines Claude can point at', () => {
  const r = buildReview(rows, { kinds: { 'Pass-through funds': 'transfer', Sales: 'income' }, facts: ['Year: 2025.'] });
  assert.match(r.lines, /^T1\tSales\t2025-10-10\t\$1,063,370\.00/m, 'big items get their own line, biggest first');
  assert.match(r.lines, /^T2\tPass-through funds.*note: their share/m);
  assert.deepEqual(r.refs.T1, ['c']);
  const g = Object.keys(r.refs).find(k => k.startsWith('G') && r.refs[k].includes('a'));
  assert.deepEqual(r.refs[g].sort(), ['a', 'b'], 'the two Chipotle orders are one group');
  assert.ok(!Object.values(r.refs).some((ids, i) => Object.keys(r.refs)[i].startsWith('G') && ids.includes('c')), 'big items are not also grouped');
  assert.match(r.lines, /^D1\tSupplies\t2 times on 2025-03-01/m, 'same day, amount and description twice');
  assert.match(r.facts, /Money in \(not counting transfers\): \$1,063,370\.00/);
  assert.match(r.facts, /Pass-through funds \(transfer: not counted\)/);
});

test('findings map back to transactions, and only real categories are offered', () => {
  const r = buildReview(rows, {});
  const g = Object.keys(r.refs).find(k => r.refs[k].includes('a'));
  const byId = new Map(rows.map(t => [t.id, t]));
  const f = resolveFinding({ severity: 'medium', kind: 'wrong_category', title: 'Restaurant in Supplies', detail: 'x', refs: [g.toLowerCase(), 'G999'], suggested_category: 'Meals' }, r.refs, byId, ['Meals', 'Supplies']);
  assert.deepEqual([f.count, f.total, f.suggested, f.ids.sort().join()], [2, -32.5, 'Meals', 'a,b']);
  assert.equal(resolveFinding({ severity: 'low', kind: 'wrong_category', title: 't', detail: 'd', refs: [g], suggested_category: 'Made Up' }, r.refs, byId, ['Meals']).suggested, '');
  assert.equal(resolveFinding({ severity: 'low', kind: 'risk', title: 't', detail: 'd', refs: [g], suggested_category: 'Meals' }, r.refs, byId, ['Meals']).suggested, '', 'only wrong-category findings move anything');
});
