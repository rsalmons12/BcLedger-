// Writes believable sample statements (fake data) for trying Ledger out.
import fs from 'node:fs';
let seed = 7;
const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
const pick = a => a[Math.floor(rnd() * a.length)];
const money = (a, b) => Math.round((a + rnd() * (b - a)) * 100) / 100;
const months = [[2026, 9], [2026, 10], [2026, 11]];
const d = (y, m, day) => `${String(m).padStart(2, '0')}/${String(day).padStart(2, '0')}/${y}`;

const chk = [['Date', 'Description', 'Amount', 'Balance']];
const card = [['Transaction Date', 'Description', 'Amount']];
let bal = 6200;
const addC = (date, desc, amt) => { bal = Math.round((bal + amt) * 100) / 100; chk.push([date, desc, amt.toFixed(2), bal.toFixed(2)]); };
for (const [y, m] of months) {
  addC(d(y, m, 1), 'ACME CORP PAYROLL PPD ID 99812', 3850);
  addC(d(y, m, 1), 'BAYVIEW APARTMENTS RENT', -2150);
  addC(d(y, m, 6), 'PG&E WEB ONLINE PAYMENT', -money(78, 132));
  addC(d(y, m, 9), 'COMCAST XFINITY', -79.99);
  addC(d(y, m, 12), 'ATM WITHDRAWAL 0042 MAIN ST', -60);
  addC(d(y, m, 15), 'ACME CORP PAYROLL PPD ID 99812', 3850);
  addC(d(y, m, 18), 'GEICO AUTO INSURANCE', -142.5);
  addC(d(y, m, 20), 'ONLINE TRANSFER TO SAVINGS 8812', -800);
  addC(d(y, m, 24), 'CHASE CARD AUTOPAY', -1450);
  addC(d(y, m, 26), 'CHECK 10' + (40 + m), -money(120, 260));
  addC(d(y, m, 27), 'ZELLE FROM JORDAN P', money(20, 80));
  for (let day = 1; day <= 28; day++) {
    const r = rnd();
    const date = d(y, m, day);
    if (r < 0.28) card.push([date, pick(["TRADER JOE'S #552", 'WHOLE FOODS MKT 10234', 'SAFEWAY #1789', 'COSTCO WHSE #0112']), money(24, 168).toFixed(2)]);
    if (r > 0.2 && r < 0.62) card.push([date, pick(['STARBUCKS STORE 05521', 'SQ *BLUE BOTTLE OAKLAND', 'CHIPOTLE 2231', 'DOORDASH*THAI BASIL', 'TST* NOPA KITCHEN', 'SWEETGREEN MISSION']), money(5, 74).toFixed(2)]);
    if (r > 0.55 && r < 0.75) card.push([date, pick(['UBER *TRIP HELP.UBER.COM', 'LYFT *RIDE SUN 9PM', 'SHELL OIL 57444', 'CLIPPER TRANSIT FARE']), money(9, 58).toFixed(2)]);
    if (r > 0.72 && r < 0.86) card.push([date, pick(['AMAZON MKTPL*ZK3LM2', 'TARGET 00028', 'REI #84 BERKELEY', 'ETSY.COM*WILLOWPRINT']), money(14, 140).toFixed(2)]);
    if (r > 0.9) card.push([date, pick(['PAYPAL *KJMSTUDIO', 'HARBOR SUPPLY 4482', 'CVS/PHARMACY #2291', 'AMC METREON 16']), money(12, 90).toFixed(2)]);
  }
  card.push([d(y, m, 3), 'NETFLIX.COM', '15.49'], [d(y, m, 5), 'SPOTIFY USA', '11.99'], [d(y, m, 8), 'PLANET FITNESS', '24.99'], [d(y, m, 11), 'APPLE.COM/BILL', '2.99']);
  card.push([d(y, m, 24), 'PAYMENT THANK YOU', '-1450.00']);
}
card.splice(1, card.length - 1, ...card.slice(1).sort((a, b) => a[0].localeCompare(b[0])));
const csv = rows => rows.map(r => r.map(v => /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v).join(',')).join('\n') + '\n';
fs.writeFileSync(new URL('./checking-sample.csv', import.meta.url), csv(chk));
fs.writeFileSync(new URL('./credit-card-sample.csv', import.meta.url), csv(card));
console.log(`checking: ${chk.length - 1} rows, card: ${card.length - 1} rows`);
