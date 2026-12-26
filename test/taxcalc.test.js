import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimate, incomeTax } from '../public/taxcalc.js';

test('income tax follows the brackets', () => {
  assert.equal(Math.round(incomeTax(61748.18, [11925, 48475, 103350, 197300, 250525, 626350]) * 100) / 100, 8498.6);
});

test('a $100,000 profit, single, 2025', () => {
  const e = estimate({ year: 2025, profit: 100000 });
  assert.equal(e.seTax, 14129.55); // 15.3% of 92.35%
  assert.equal(e.qbi, 15437.05); // capped at 20% of taxable income before it
  assert.equal(e.federal, 8498.6);
  assert.equal(e.total, 22628.15);
});

test('small profits, shares, payments, state tax and unknown years', () => {
  assert.equal(estimate({ year: 2025, profit: 300 }).total, 0, 'no self-employment tax under $400 and under the standard deduction');
  assert.equal(estimate({ year: 2025, profit: -5000 }).total, 0);
  const half = estimate({ year: 2026, profit: 100000, share: 0.5 });
  assert.equal(half.yourProfit, 50000);
  const paid = estimate({ year: 2026, profit: 80000, paid: 5000, stateRate: 0.05 });
  assert.equal(paid.owed, Math.round((paid.total - 5000) * 100) / 100);
  assert.ok(paid.state > 0);
  assert.equal(estimate({ year: 2030, profit: 50000 }).ratesYear, 2026);
  const big = estimate({ year: 2025, profit: 1000000 });
  assert.equal(big.qbi, 0, 'phased out at high income (cautious case)');
  assert.ok(big.seTax < 1000000 * 0.9235 * 0.153, 'Social Security stops at the wage base');
});
