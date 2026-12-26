import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueDate, maskTIN, render1099Page } from '../lib/forms1099.js';

test('1099 due dates move off weekends', () => {
  assert.equal(dueDate(2025), 'Monday, February 2, 2026');   // Jan 31, 2026 is a Saturday
  assert.equal(dueDate(2026), 'Monday, February 1, 2027');   // a Sunday
  assert.equal(dueDate(2027), 'Monday, January 31, 2028');
});

test('tax IDs are masked like a payee statement', () => {
  assert.equal(maskTIN('6789', 'ssn'), '***-**-6789');
  assert.equal(maskTIN('6789', 'ein'), '**-***6789');
  assert.equal(maskTIN('', 'ssn'), '');
});

test('names on the forms are escaped', () => {
  const v = { key: 'x', name: '<b>Bad</b> & Co', needs: true, forms: ['1099-NEC', '1099-MISC'], nec: 1000, app: 200, misc: 900, w9: true, address: '1 A St\nTown, ST 00000', tin4: '1234', tinKind: 'ein' };
  const html = render1099Page({ book: { name: 'DD', legal_name: 'DD LLC', address: '2 B St\nCity, MA 02000', phone: '555' }, profile: { ein: '12-3456789' }, rep: { year: '2025', vendors: [v] } });
  assert.ok(!html.includes('<b>Bad</b>'));
  assert.match(html, /&lt;b&gt;Bad&lt;\/b&gt; &amp; Co/);
  assert.match(html, /\$ 1,200\.00/, 'NEC counts app payments');
  assert.match(html, /\$ 900\.00/, 'rent on a 1099-MISC');
  assert.ok(!/Fill these in first/.test(html), 'nothing missing');
});
