import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCSV, parseOFX, parsePDFLines, parseDate, parseAmount, guessFlip } from '../lib/parse.js';
import { categorize, categorizeFor, merchantKey, BUSINESS_CATEGORIES } from '../lib/categorize.js';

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

test('DoorDash is Supplies in business books', () => {
  const names = BUSINESS_CATEGORIES.map(([n]) => n);
  for (const d of ['DOORDASH*CHIPOTLE', 'DD *DOORDASH SUBWAY', 'DOORDASHDASHPASS', 'DOOR DASH 855-973-1040 CA', 'POS DEBIT DOORDASH*THAI BASIL'])
    assert.equal(categorizeFor(d, -24.5, names), 'Supplies', d);
  // Personal books still call it dining.
  assert.equal(categorize('DOORDASH*CHIPOTLE', -24.5, []), 'Dining');
});

test('PDF statement sections decide money in and out', () => {
  const r = parsePDFLines([
    'Deposits and Other Credits',
    'POSTING DATE DESCRIPTION AMOUNT',
    '08/01 DEPOSIT 11,250.00',
    '08/04 DEBIT CARD CREDIT, AUT 073125 VISA DDA REF 45.71',
    'Subtotal: 11,295.71',
    'Withdrawals and Other Debits',
    'POSTING DATE DESCRIPTION AMOUNT',
    '08/14 WIRE TRANSFER FEE 15.00',
    '08/15 WIRE TRANSFER OUTGOING, KA Management Inc 125,000.00',
    '08/15 DEBIT 125,000.00',
    'Deposit Account Statement Page 2 of 4', // a page header must not switch to money in
    '08/20 WIRE TRANSFER OUTGOING, Andrea Gates 75,000.00',
    '08/25 DEBIT POS AP, AUT 082425 DDA PURCHASE AP 418.99',
    'Subtotal: 325,434.00',
  ]);
  const amt = d => r.rows.find(x => x.description.startsWith(d)).amount;
  assert.equal(r.hasDebitCredit, true, 'no flipping the whole file');
  assert.equal(amt('DEPOSIT'), 11250);
  assert.equal(amt('DEBIT CARD CREDIT'), 45.71, 'a refund is money in');
  assert.equal(amt('WIRE TRANSFER FEE'), -15);
  assert.equal(amt('WIRE TRANSFER OUTGOING, KA'), -125000);
  assert.equal(amt('WIRE TRANSFER OUTGOING, Andrea'), -75000, 'still money out after a page header');
  assert.equal(amt('DEBIT POS AP'), -418.99);
});

test('PDF lines with no section go by their wording', () => {
  const r = parsePDFLines(['08/01 DEPOSIT 9,000.00', '08/04 DEBIT CARD CREDIT, AUT 073125 VISA DDA REF 45.71', '08/05 DEBIT POS AP, AUT 080525 DDA PURCHASE AP 20.48']);
  assert.deepEqual(r.rows.map(x => x.amount), [9000, 45.71, -20.48]);
  assert.equal(r.hasDebitCredit, true);
});

test('Wires are payments to someone, wire fees are bank fees', () => {
  const names = BUSINESS_CATEGORIES.map(([n]) => n);
  assert.equal(categorizeFor('WIRE TRANSFER FEE', -15, names), 'Bank fees');
  assert.equal(categorizeFor('WIRE TRANSFER OUTGOING, KA Management Inc', -125000, names), 'Uncategorized');
  assert.equal(categorizeFor('ONLINE TRANSFER TO SAVINGS', -500, names), 'Transfers', 'moving your own money is still a transfer');
  assert.equal(categorize('WIRE TRANSFER FEE', -15, []), 'Fees & interest');
});

test('cashier\'s checks, money orders, check orders and returned checks', () => {
  const names = BUSINESS_CATEGORIES.map(([n]) => n);
  const f = (d, a) => categorizeFor(d, a, names, 'Checking');
  assert.equal(f('CHECK 1042', -500), 'Checks & payments to review');
  assert.equal(f('CASHIERS CHECK 0012345678', -50000), 'Checks & payments to review');
  assert.equal(f("CASHIER'S CHECK PURCHASE", -25000), 'Checks & payments to review');
  assert.equal(f('MONEY ORDER', -300), 'Checks & payments to review');
  assert.equal(f('OFFICIAL CHECK FEE', -10), 'Bank fees');
  assert.equal(f('CHECK ORDER', -35), 'Bank fees');
  assert.equal(f('CHECK PRINTING CHARGE', -42), 'Bank fees');
  assert.equal(f('RETURNED CHECK 4411', -750), 'Uncategorized');
  // A deposit that doesn't say who paid isn't known to be a sale: it waits to be sorted.
  assert.equal(f('MOBILE CHECK DEPOSIT', 2500), 'Uncategorized');
  assert.equal(f('DEPOSIT', 1200), 'Uncategorized');
  assert.equal(f('AMAZON REFUND', 40), 'Uncategorized', 'a refund offsets what it refunds');
  assert.equal(f('CUSTOMER DEPOSIT INV 1042', 900), 'Sales');
  assert.equal(f('INTEREST PAID', 3.12), 'Other income');
  // No section heading: the wording decides the sign.
  const { rows } = parsePDFLines(['08/01 MONEY ORDER 300.00', '08/02 RETURNED CHECK 4411 750.00', '08/03 DEPOSITED ITEM RETURNED 750.00',
    '08/04 RETURNED ITEM FEE 12.00', '08/05 MOBILE CHECK DEPOSIT 2,500.00']);
  assert.deepEqual(rows.map(r => r.amount), [-300, -750, -750, -12, 2500]);
});

test('Bank-wording card lines name no one, so they wait to be sorted', () => {
  const names = BUSINESS_CATEGORIES.map(([n]) => n);
  assert.notEqual(categorizeFor('DBCRD PMT AP, AUT 103025 VISA DDA PUR AP', -32.4, names, 'Checking'), 'Supplies');
  assert.notEqual(categorizeFor('DBCRD PUR AP, AUT 120525 VISA DDA PUR AP', -18.9, names, 'Checking'), 'Supplies');
});

test('a statement\'s period and account number are read from its text', async () => {
  const { statementInfo } = await import('../lib/parse.js');
  const cases = [
    [['BUSINESS CHECKING', 'Statement Period: 01/01/2025 - 01/31/2025', 'Account Number: XXXXXX4821'], { from: '2025-01-01', to: '2025-01-31', last4: '4821' }],
    [['For the period January 1, 2025 through January 31, 2025', 'Primary Account: 0000 1234 5678 9012'], { from: '2025-01-01', to: '2025-01-31', last4: '9012' }],
    [['Account ending in 7733', 'Beginning balance on 3/1/2025 $5,000.00', 'Ending balance on 3/31/2025 $6,210.55'], { from: '2025-03-01', to: '2025-03-31', last4: '7733' }],
    [['Statement Dates 4/02/25 thru 5/01/25', 'Acct # ****5512'], { from: '2025-04-02', to: '2025-05-01', last4: '5512' }],
    [['DEPOSITS AND OTHER CREDITS', '08/01 DEPOSIT 500.00'], { from: null, to: null, last4: null }],
  ];
  for (const [lines, want] of cases) assert.deepEqual(statementInfo(lines), want, lines[0]);
});
