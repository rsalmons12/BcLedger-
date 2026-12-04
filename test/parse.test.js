import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, parseOFX, parsePDFLines, parseDate, parseAmount, guessFlip } from '../lib/parse.js';
import { categorize, merchantKey } from '../lib/categorize.js';

test('dates', () => {
  assert.equal(parseDate('11/04/2026'), '2026-11-04');
  assert.equal(parseDate('2026-11-04'), '2026-11-04');
  assert.equal(parseDate('4/5/26'), '2026-04-05');
  assert.equal(parseDate('25/12/2026'), '2026-12-25');
  assert.equal(parseDate('Nov 4, 2026'), '2026-11-04');
  assert.equal(parseDate('04 Nov 2026'), '2026-11-04');
  assert.equal(parseDate('20261104120000[-5:EST]'), '2026-11-04');
  assert.equal(parseDate('11/04', 2026), '2026-11-04');
  assert.equal(parseDate('13/13/2026'), null);
});

test('amounts', () => {
  assert.equal(parseAmount('-1,234.56'), -1234.56);
  assert.equal(parseAmount('($45.00)'), -45);
  assert.equal(parseAmount('$12.30'), 12.3);
  assert.equal(parseAmount('12.30-'), -12.3);
  assert.equal(parseAmount('1.234,56'), 1234.56);
  assert.equal(parseAmount(''), null);
});

test('bank CSV with single amount column', () => {
  const { rows } = parseCSV('Date,Description,Amount,Balance\n11/01/2026,"ACME CORP PAYROLL",3850.00,5000\n11/02/2026,"TRADER JOE\'S #552",-84.12,4915.88\n');
  assert.deepEqual(rows, [
    { date: '2026-11-01', description: 'ACME CORP PAYROLL', amount: 3850 },
    { date: '2026-11-02', description: "TRADER JOE'S #552", amount: -84.12 },
  ]);
});

test('CSV with debit/credit columns and preamble lines', () => {
  const csv = 'Account Name : Checking\nAccount Number : xxxx1234\n\nPosting Date,Details,Debit,Credit\n2026-11-03,STARBUCKS STORE 1234,5.75,\n2026-11-04,REFUND AMAZON,,19.99\n';
  const { rows, hasDebitCredit } = parseCSV(csv);
  assert.equal(hasDebitCredit, true);
  assert.deepEqual(rows.map(r => r.amount), [-5.75, 19.99]);
});

test('card CSV with positive charges gets flip guessed', () => {
  const { rows, hasDebitCredit } = parseCSV('Transaction Date,Post Date,Description,Category,Type,Amount\n11/05/2026,11/06/2026,NETFLIX.COM,Entertainment,Sale,15.49\n11/06/2026,11/07/2026,SHELL OIL 123,Gas,Sale,48.20\n11/10/2026,11/10/2026,PAYMENT THANK YOU,,Payment,-500.00\n');
  // "Sale" type marks debits, so these come out negative already
  assert.deepEqual(rows.map(r => r.amount), [-15.49, -48.2, -500]);
  const plain = parseCSV('Date,Description,Amount\n11/05/2026,NETFLIX,15.49\n11/06/2026,SHELL,48.20\n11/10/2026,PAYMENT THANK YOU,-500.00\n');
  assert.equal(guessFlip(plain.rows, plain.hasDebitCredit), true);
});

test('headerless CSV', () => {
  const { rows } = parseCSV('11/01/2026,-12.00,*,,CHIPOTLE 2231\n11/02/2026,-40.10,*,,SHELL OIL\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].description, 'CHIPOTLE 2231');
  assert.equal(rows[1].amount, -40.1);
});

test('OFX', () => {
  const ofx = `<OFX><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103120000<TRNAMT>-23.45<FITID>1<NAME>WHOLE FOODS MKT</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261105<TRNAMT>100.00<FITID>2<NAME>ZELLE FROM SAM &amp; CO</STMTTRN></BANKTRANLIST></OFX>`;
  const { rows } = parseOFX(ofx);
  assert.deepEqual(rows, [
    { date: '2026-11-03', description: 'WHOLE FOODS MKT', amount: -23.45 },
    { date: '2026-11-05', description: 'ZELLE FROM SAM & CO', amount: 100 },
  ]);
});

test('PDF text lines', () => {
  const lines = ['Statement period November 1, 2026 - November 30, 2026', '11/03 STARBUCKS #1234 SEATTLE WA 5.75', '11/04 11/05 AMAZON MKTPL*AB12 123.40 1,876.60', 'Total fees 0.00', '11/09 PAYMENT THANK YOU 500.00 CR'];
  const { rows } = parsePDFLines(lines);
  assert.deepEqual(rows.map(r => [r.date, r.amount]), [['2026-11-03', 5.75], ['2026-11-04', 123.4], ['2026-11-09', -500]]);
});

test('categorize', () => {
  const c = (d, a = -10) => categorize(d, a, []);
  assert.equal(c('TRADER JOE\'S #552'), 'Groceries');
  assert.equal(c('UBER EATS 8832'), 'Dining');
  assert.equal(c('UBER *TRIP'), 'Transport');
  assert.equal(c('PG&E WEB ONLINE PAYMENT'), 'Utilities');
  assert.equal(c('ZELLE TO ALEX'), 'Transfers');
  assert.equal(c('NETFLIX.COM'), 'Subscriptions');
  assert.equal(c('AMAZON MKTPL*AB12'), 'Shopping');
  assert.equal(c('PAYMENT THANK YOU', 500), 'Transfers');
  assert.equal(c('ACME CORP PAYROLL', 3850), 'Income');
  assert.equal(c('ATM FEE'), 'Fees & interest');
  assert.equal(c('BLUE BOTTLE COFFEE'), 'Dining');
  assert.equal(c('HARBOR SUPPLY 4482'), 'Uncategorized');
  assert.equal(categorize('HARBOR SUPPLY 4482', -10, [{ pattern: 'harbor supply', category: 'Shopping' }]), 'Shopping');
  assert.equal(merchantKey('POS DEBIT SQ *BLUE BOTTLE 0042 OAKLAND'), 'blue bottle');
  assert.equal(merchantKey('PAYPAL *KJMSTUDIO'), 'kjmstudio');
});
