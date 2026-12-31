// Balance sheet and trial balance at December 31 of a year, from the books as kept (cash basis).
//
// Cash in each account comes from the bank's own figures: the ending balance printed on the last
// statement of the year, plus anything dated after that statement. An account with no statement
// balance falls back to the sum of its transactions, and says so. Property, loans and deposits are
// the running totals of their categories. Income and expenses are the year's. The books don't hold
// the opening equity, so it is the balancing figure, labelled as such for the CPA to tie to the
// prior year's return. Nothing here is depreciated: the CPA adds that.
import { isCardAccount } from './categorize.js';

const r2 = n => Math.round(n * 100) / 100;
const ASSET_CATS = { 'Property & equipment purchases': 'Property and equipment (at cost, before depreciation)', 'Loans to others': 'Loans to others (owed to the business)', 'Deposits & escrow': 'Deposits and escrow' };
const LIABILITY_CATS = { 'Loans received': 'Loans owed by the business' };
const OWN_MOVES = new Set(['Transfers', 'Credit card payments']);

export async function balanceReport(pool, bookId, year) {
  const end = `${year}-12-31`, start = `${year}-01-01`;
  const q = async (sql, params) => (await pool.query(sql, params)).rows;
  const [cats, accts, imps, byCat] = await Promise.all([
    q('SELECT name, kind FROM categories WHERE book_id = $1', [bookId]),
    q(`SELECT account, SUM(amount)::float AS total, COUNT(*)::int AS n FROM transactions WHERE book_id = $1 AND date <= $2 AND NOT voided GROUP BY account ORDER BY account`, [bookId, end]),
    q(`SELECT i.id, i.account, i.filename, i.stated, i.period_to::text AS period_to,
         (SELECT MAX(date)::text FROM transactions t WHERE t.import_id = i.id) AS last_date
       FROM imports i WHERE i.book_id = $1 AND i.stated IS NOT NULL`, [bookId]),
    q(`SELECT category, SUM(amount)::float AS total, SUM(amount) FILTER (WHERE date >= $3)::float AS year_total
       FROM transactions WHERE book_id = $1 AND date <= $2 AND NOT voided GROUP BY category`, [bookId, end, start]),
  ]);
  const kind = Object.fromEntries(cats.map(c => [c.name, c.kind]));

  // Cash and card balances per account.
  const accounts = [];
  for (const a of accts) {
    const card = isCardAccount(a.account);
    const stmts = imps.map(i => ({ ...i, to: i.period_to || i.last_date }))
      .filter(i => i.account.toLowerCase() === a.account.toLowerCase() && i.to && i.to <= end && Number.isFinite(i.stated?.end))
      .sort((x, y) => (x.to < y.to ? 1 : -1));
    let balance, source;
    if (stmts.length) {
      const s = stmts[0];
      const [{ after }] = await q(`SELECT COALESCE(SUM(amount), 0)::float AS after FROM transactions
        WHERE book_id = $1 AND lower(account) = lower($2) AND date > $3 AND date <= $4 AND NOT voided`, [bookId, a.account, s.to, end]);
      // A card statement's balance is what's owed; purchases after it (money out) add to that.
      balance = card ? r2(Math.abs(s.stated.end) - after) : r2(s.stated.end + after);
      source = `Ending balance on the statement through ${s.to}${Math.abs(after) >= 0.01 ? `, plus ${after > 0 ? '+' : ''}${after.toFixed(2)} dated after it` : ''}`;
    } else {
      balance = card ? r2(-a.total) : r2(a.total);
      source = 'No statement balance in Ledger: the sum of its transactions, so it leaves out whatever was in the account before them';
    }
    accounts.push({ account: a.account, card, balance, source, estimated: !stmts.length });
  }

  const assets = [], liabilities = [], equity = [];
  for (const a of accounts) {
    if (a.card) { if (Math.abs(a.balance) >= 0.01) liabilities.push({ name: `Credit card: ${a.account}`, amount: a.balance, note: a.source }); }
    else assets.push({ name: `Cash: ${a.account}`, amount: a.balance, note: a.source });
  }
  let draws = 0, gifts = 0, outside = 0;
  for (const c of byCat) {
    const total = c.total || 0, yr = c.year_total || 0;
    if (ASSET_CATS[c.category]) { if (Math.abs(total) >= 0.01) assets.push({ name: ASSET_CATS[c.category], amount: r2(-total), note: `Running total of ${c.category} through ${end}` }); }
    else if (LIABILITY_CATS[c.category]) { if (Math.abs(total) >= 0.01) liabilities.push({ name: LIABILITY_CATS[c.category], amount: r2(total), note: `Borrowed less repaid, through ${end}` }); }
    else if (c.category === 'Owner draw') draws += -yr;
    else if (c.category === 'Charitable donations') gifts += -yr;
    else if (OWN_MOVES.has(c.category)) outside += total;
    else if (kind[c.category] === 'transfer' && Math.abs(total) >= 0.01) {
      // Any other Transfer-kind category (e.g. Pass-through funds): money held for others, or owed to the business.
      if (total > 0) liabilities.push({ name: `${c.category} (held for others)`, amount: r2(total), note: 'Received less paid out' });
      else assets.push({ name: `${c.category} (paid out, not yet received)`, amount: r2(-total), note: 'Paid out less received' });
    }
  }
  // Income and expenses for the year (Transfer kinds are left out, as on the P&L).
  const income = [], expenses = [];
  for (const c of byCat) {
    const k = kind[c.category] || 'spend', yr = r2(c.year_total || 0);
    if (k === 'transfer' || !yr) continue;
    if (k === 'income') income.push({ name: c.category, amount: yr });
    else expenses.push({ name: c.category, amount: r2(-yr) });
  }
  income.sort((a, b) => b.amount - a.amount); expenses.sort((a, b) => b.amount - a.amount);
  const sum = l => r2(l.reduce((s, x) => s + x.amount, 0));
  const netIncome = r2(sum(income) - sum(expenses));
  const totalAssets = sum(assets), totalLiabilities = sum(liabilities);
  // Money between own accounts nets to zero; what's left came from (or went to) accounts not in
  // these books, usually the owner putting money in or taking it out.
  if (Math.abs(outside) >= 0.01) equity.push({ name: outside > 0 ? 'Money in from accounts not in these books (owner contributions?)' : 'Money out to accounts not in these books', amount: r2(outside), note: 'Net of Transfers and Credit card payments through year end' });
  equity.push({ name: `Net income for ${year}`, amount: netIncome });
  if (draws) equity.push({ name: `Owner draws / distributions in ${year}`, amount: r2(-draws) });
  if (gifts) equity.push({ name: `Charitable donations in ${year}`, amount: r2(-gifts) });
  const opening = r2(totalAssets - totalLiabilities - sum(equity));
  equity.unshift({ name: 'Opening equity and earlier years (balancing figure)', amount: opening, note: 'Not kept in Ledger: tie this to the prior year\'s return' });

  // Trial balance: every account with its debit or credit balance. Debits = credits by construction.
  const tb = [];
  const put = (name, debit, group) => { const v = r2(debit); if (Math.abs(v) >= 0.01) tb.push({ name, group, debit: v > 0 ? v : null, credit: v < 0 ? -v : null }); };
  for (const a of assets) put(a.name, a.amount, 'Asset');
  for (const l of liabilities) put(l.name, -l.amount, 'Liability');
  for (const e of equity) if (!/^Net income/.test(e.name)) put(e.name, -e.amount, 'Equity');
  for (const i of income) put(i.name, -i.amount, 'Income');
  for (const x of expenses) put(x.name, x.amount, 'Expense');
  const debits = r2(tb.reduce((s, x) => s + (x.debit || 0), 0)), credits = r2(tb.reduce((s, x) => s + (x.credit || 0), 0));

  return { year, asOf: end, accounts, assets, liabilities, equity, totalAssets, totalLiabilities, totalEquity: sum(equity),
    income, expenses, netIncome, tb, debits, credits, estimated: accounts.filter(a => a.estimated).map(a => a.account) };
}

export function balanceSheets(b, name) {
  const money = ['amount', 'debit', 'credit'];
  const cols = list => list.map(([header, key, width]) => ({ header, key, width, money: money.includes(key) }));
  const sec = (title, list, total) => [{ name: title, _bold: true }, ...list.map(x => ({ name: `   ${x.name}`, amount: x.amount, note: x.note || '' })), { name: `Total ${title.toLowerCase()}`, amount: total, _bold: true }, {}];
  const warn = b.estimated.length ? [{}, { name: `No statement balance for: ${b.estimated.join(', ')}. Their cash is the sum of their transactions, so upload those statements for an exact figure.` }] : [];
  return [
    { name: 'Balance sheet', columns: cols([[`${name}: balance sheet at ${b.asOf} (cash basis)`, 'name', 56], ['Amount', 'amount', 16], ['How it was worked out', 'note', 70]]),
      rows: [...sec('Assets', b.assets, b.totalAssets), ...sec('Liabilities', b.liabilities, b.totalLiabilities), ...sec('Equity', b.equity, b.totalEquity),
        { name: 'Total liabilities and equity', amount: r2(b.totalLiabilities + b.totalEquity), _bold: true }, ...warn,
        {}, { name: 'From the books as kept in Ledger. Property is at cost before depreciation. Not audited.' }] },
    { name: 'Trial balance', columns: cols([[`${name}: trial balance at ${b.asOf}`, 'name', 56], ['Type', 'group', 12], ['Debit', 'debit', 16], ['Credit', 'credit', 16]]),
      rows: [...b.tb, {}, { name: 'Totals', debit: b.debits, credit: b.credits, _bold: true }, ...warn] },
  ];
}
