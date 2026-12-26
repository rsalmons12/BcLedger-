import { test } from 'node:test';
import assert from 'node:assert/strict';
import { balanceCheck } from '../lib/parse.js';
import { diagnose } from '../public/gap.js';

const t = (id, amount) => ({ id, amount });
test('a deposit read as money out is found', () => {
  // Statement: 1,000 -> 11,500. Really +9,000, +500 and +1,000, but the 500 was read as money out.
  const lines = [t('a', 9000), t('b', -500), t('c', 1000)];          // the 500 was really money in
  const check = balanceCheck({ begin: 1000, end: 11500 }, lines.reduce((s, x) => s + x.amount, 0));
  assert.equal(check.ok, false);
  const d = diagnose(check, lines);
  assert.equal(d.gap, 1000);
  assert.deepEqual(d.flip.map(p => p.map(x => x.id)), [['b']]);
});
test('two lines the wrong way round', () => {
  const lines = [t('a', 5000), t('b', -300), t('c', -200), t('d', -50)];   // b and c were money in
  const check = balanceCheck({ begin: 0, end: 5000 + 300 + 200 - 50 }, lines.reduce((s, x) => s + x.amount, 0));
  const d = diagnose(check, lines);
  assert.deepEqual(d.flip[0].map(x => x.id).sort(), ['b', 'c']);
});
test('a line counted twice, and a missing line', () => {
  const lines = [t('a', 2000), t('b', -75), t('c', -75)];                  // one -75 shouldn't be there
  const d = diagnose(balanceCheck({ begin: 0, end: 1925 }, 1850), lines);
  assert.deepEqual(d.extra.map(x => x.id), ['b', 'c']);
  const m = diagnose(balanceCheck({ begin: 0, end: 2400 }, 1850), lines);
  assert.equal(m.missing, 550, 'a $550 deposit is missing');
  assert.equal(m.flip.length + m.extra.length, 0);
});
test('a card statement, whose balance moves the other way, works too', () => {
  const lines = [t('a', 120), t('b', 80), t('c', -40)];                    // all flipped, and c was a payment
  const check = balanceCheck({ begin: 0, end: -240 }, 160);
  const d = diagnose(check, lines, { card: true });
  assert.deepEqual(d.flip.map(p => p.map(x => x.id)), [['c']]);
  assert.equal(diagnose({ ok: true }, lines), null);
});

test('a checking deposit read as money out is blamed, not a purchase that would also balance it', () => {
  // Really +1,200 and -85.20; the deposit was read as money out. Switching the purchase would
  // also make the numbers match if the whole statement were read backwards: it must not be offered.
  const lines = [t('dep', -1200), t('hd', -85.2)];
  const check = balanceCheck({ begin: 5000, end: 6114.8 }, -1285.2);
  const d = diagnose(check, lines);
  assert.equal(d.off, 2400);
  assert.deepEqual(d.flip.map(p => p.map(x => x.id)), [['dep']]);
});

import { wordingSays, sureFlip } from '../public/gap.js';
test('what the wording says about direction', () => {
  const cases = {
    'WIRE TRANSFER INCOMING, 1/MASSACHUSETTS IOLTA TRUST ACCOUNT': 'in', 'DEPOSIT': 'in', 'DEBIT CARD CREDIT, AUT 082325 VISA DDA REF': 'in',
    'ZELLE FROM JOHN SMITH': 'in', 'MOBILE CHECK DEPOSIT': 'in',
    'DEBIT POS AP, AUT 082325 DDA PURCHASE AP': 'out', 'WIRE TRANSFER OUTGOING, KA Management Inc': 'out', 'CCD DEBIT, ALLY ALLY PAYMT 228470162093': 'out',
    'DBCRD PMT AP, AUT 103025 VISA DDA PUR AP': 'out', 'ZELLE TO 8325551234': 'out', 'CHECK 1042': 'out', 'WIRE TRANSFER FEE': 'out',
    'DEBIT': null, 'CHASE CREDIT CARD PAYMENT': null, 'RETURNED ITEM': null, 'HOME DEPOT 4411': null,
  };
  for (const [d, want] of Object.entries(cases)) assert.equal(wordingSays(d), want, d);
});
test('a line is switched without asking only when the balance and the wording agree', () => {
  const dep = { id: 'dep', amount: -1200, description: 'DEPOSIT' }, hd = { id: 'hd', amount: -85.2, description: 'HOME DEPOT 4411 PURCHASE' };
  const check = balanceCheck({ begin: 5000, end: 6114.8 }, -1285.2);
  assert.equal(sureFlip(check, [dep, hd])?.id, 'dep');
  // Same numbers, but the line's wording says money out: the balance alone isn't enough.
  const odd = { id: 'x', amount: -1200, description: 'WIRE TRANSFER OUTGOING' };
  assert.equal(sureFlip(check, [odd, hd]), null);
  // A bare DEBIT doesn't say: leave it for the owner.
  assert.equal(sureFlip(check, [{ id: 'y', amount: -1200, description: 'DEBIT' }, hd]), null);
});
