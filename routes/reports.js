// Profit & Loss and the Schedule C tax summary.
import { Router } from 'express';
import { sendCSV } from './ledger.js';
import { sendXLSX } from '../lib/table.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function periodKey(date, by) {
  const y = date.slice(0, 4), m = +date.slice(5, 7);
  if (by === 'month') return date.slice(0, 7);
  if (by === 'quarter') return `${y}-Q${Math.ceil(m / 3)}`;
  if (by === 'year') return y;
  return 'total';
}

function periodsBetween(from, to, by) {
  if (by === 'total') return ['total'];
  const out = [];
  let [y, m] = [+from.slice(0, 4), +from.slice(5, 7)];
  const end = to.slice(0, 7);
  for (let guard = 0; guard < 600; guard++) {
    const key = periodKey(`${y}-${String(m).padStart(2, '0')}-01`, by);
    if (!out.includes(key)) out.push(key);
    if (`${y}-${String(m).padStart(2, '0')}` >= end) break;
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

const BUCKETS = ['Uncategorized', 'Large items to sort', 'Checks & payments to review'];

export function reportsRoutes(pool, loadBook) {
  const r = Router();

  // Builds the P&L: income and expense categories by period, with totals and net.
  async function pnl(bookId, from, to, by) {
    // Don't show years of empty columns: trim the range to where there is data.
    const { rows: [span] } = await pool.query('SELECT MIN(date)::text lo, MAX(date)::text hi FROM transactions WHERE book_id = $1 AND NOT voided', [bookId]);
    if (span.lo && by !== 'total') {
      if (from < span.lo) from = span.lo.slice(0, 8) + '01';
      if (to > span.hi) to = span.hi;
      if (from > to) to = from;
    }
    const { rows: cats } = await pool.query('SELECT name, kind, tax_line, sort FROM categories WHERE book_id = $1 ORDER BY sort, name', [bookId]);
    const { rows } = await pool.query(
      `SELECT date::text AS date, category, amount > 0 AS inflow, SUM(amount)::float AS total, COUNT(*)::int AS n FROM transactions
       WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND NOT voided GROUP BY date, category, amount > 0`, [bookId, from, to]);
    const periods = periodsBetween(from, to, by);
    const kindOf = Object.fromEntries(cats.map(c => [c.name, c.kind]));
    const acc = {};
    for (const x of rows) {
      // Money in still waiting to be sorted is income to sort, not a negative expense.
      if (x.inflow && BUCKETS.includes(x.category)) { x.category = `${x.category} (money in)`; kindOf[x.category] = 'income'; }
      const kind = kindOf[x.category] || 'spend';
      if (kind === 'transfer') continue;
      const p = periodKey(x.date, by);
      const sign = kind === 'income' ? 1 : -1;
      acc[x.category] ??= { name: x.category, kind, tax_line: cats.find(c => c.name === x.category)?.tax_line || '', values: Object.fromEntries(periods.map(k => [k, 0])), total: 0, count: 0 };
      acc[x.category].values[p] = Math.round((acc[x.category].values[p] + sign * x.total) * 100) / 100;
      acc[x.category].total = Math.round((acc[x.category].total + sign * x.total) * 100) / 100;
      acc[x.category].count += x.n;
    }
    const order = Object.fromEntries(cats.map(c => [c.name, c.sort]));
    const list = Object.values(acc).filter(c => c.total !== 0 || c.count).sort((a, b) => (order[a.name] ?? 999) - (order[b.name] ?? 999));
    const sum = (items, k) => Math.round(items.reduce((s, c) => s + (k ? c.values[k] : c.total), 0) * 100) / 100;
    const income = list.filter(c => c.kind === 'income'), expenses = list.filter(c => c.kind === 'spend');
    const totals = { income: {}, expenses: {}, net: {} };
    for (const k of [...periods, 'total']) {
      const key = k === 'total' ? null : k;
      totals.income[k] = sum(income, key);
      totals.expenses[k] = sum(expenses, key);
      totals.net[k] = Math.round((totals.income[k] - totals.expenses[k]) * 100) / 100;
    }
    const { rows: [unc] } = await pool.query(
      "SELECT COUNT(*)::int n FROM transactions WHERE book_id = $1 AND date BETWEEN $2 AND $3 AND category = 'Uncategorized' AND NOT voided", [bookId, from, to]);
    return { from, to, by, periods, income, expenses, totals, uncategorized: unc.n };
  }

  function range(q) {
    const year = new Date().getFullYear();
    const from = ISO.test(String(q.from)) ? q.from : `${year}-01-01`;
    const to = ISO.test(String(q.to)) ? q.to : `${year}-12-31`;
    const by = ['month', 'quarter', 'year', 'total'].includes(q.by) ? q.by : 'month';
    return from <= to ? { from, to, by } : { from: to, to: from, by };
  }

  r.get('/api/b/:bookId/reports/pnl', loadBook, async (req, res) => {
    const { from, to, by } = range(req.query);
    const rep = await pnl(req.book.id, from, to, by);
    const cols = by === 'total' ? ['total'] : [...rep.periods, 'total'];
    if (req.query.format === 'xlsx') {
      const name = k => (k === 'total' ? 'Total' : k);
      const line = (label, values, bold) => ({ label, _bold: bold, ...Object.fromEntries(cols.map(k => [k, values[k] ?? 0])) });
      const blank = { label: '' };
      return sendXLSX(res, `${req.book.name} P&L ${from} to ${to}.xlsx`, [{
        name: 'Profit & loss',
        columns: [{ header: `${req.book.name}: ${from} to ${to}`, key: 'label', width: 30 }, ...cols.map(k => ({ header: name(k), key: k, money: true }))],
        rows: [{ label: 'Income', _bold: true }, ...rep.income.map(c => line(c.name, { ...c.values, total: c.total })), line('Total income', rep.totals.income, true), blank,
          { label: 'Expenses', _bold: true }, ...rep.expenses.map(c => line(c.name, { ...c.values, total: c.total })), line('Total expenses', rep.totals.expenses, true), blank,
          line('Net profit', rep.totals.net, true)],
      }]);
    }
    if (req.query.format !== 'csv') return res.json(rep);
    const line = (label, values) => [label, ...cols.map(k => (values[k] ?? 0).toFixed(2))];
    const out = [['Income'], ...rep.income.map(c => line(c.name, { ...c.values, total: c.total })), line('Total income', rep.totals.income), [],
      ['Expenses'], ...rep.expenses.map(c => line(c.name, { ...c.values, total: c.total })), line('Total expenses', rep.totals.expenses), [],
      line('Net profit', rep.totals.net)];
    sendCSV(res, `${req.book.name} P&L ${from} to ${to}.csv`, ['', ...cols.map(k => (k === 'total' ? 'Total' : k))], out);
  });

  // Schedule C lines for a tax year. Meals are shown at 50%.
  async function taxSummary(bookId, year) {
    const rep = await pnl(bookId, `${year}-01-01`, `${year}-12-31`, 'total');
    const lines = {};
    for (const c of [...rep.income, ...rep.expenses]) {
      const key = / \(money in\)$/.test(c.name) ? 'Not sorted yet: money in (counted as income until sorted)'
        : c.tax_line || (c.kind === 'income' ? 'Line 6: Other income' : 'Not assigned to a tax line');
      lines[key] ??= { line: key, kind: c.kind, amount: 0, deductible: 0, categories: [] };
      const deductible = /meals/i.test(key) ? c.total * 0.5 : c.total;
      lines[key].amount = Math.round((lines[key].amount + c.total) * 100) / 100;
      lines[key].deductible = Math.round((lines[key].deductible + deductible) * 100) / 100;
      lines[key].categories.push(c.name);
    }
    const lineNo = s => { const m = s.match(/Line (\d+)([a-z]?)/); return m ? +m[1] + (m[2] ? (m[2].charCodeAt(0) - 96) / 10 : 0) : 99; };
    const list = Object.values(lines).sort((a, b) => lineNo(a.line) - lineNo(b.line));
    const grossIncome = list.filter(l => l.kind === 'income').reduce((s, l) => s + l.amount, 0);
    const deductions = list.filter(l => l.kind !== 'income').reduce((s, l) => s + l.deductible, 0);
    return { year, lines: list, grossIncome: Math.round(grossIncome * 100) / 100, deductions: Math.round(deductions * 100) / 100,
      netProfit: Math.round((grossIncome - deductions) * 100) / 100, uncategorized: rep.uncategorized };
  }

  r.get('/api/b/:bookId/reports/tax', loadBook, async (req, res) => {
    const year = /^\d{4}$/.test(String(req.query.year)) ? req.query.year : String(new Date().getFullYear());
    const result = await taxSummary(req.book.id, year), list = result.lines;
    if (req.query.format === 'xlsx') {
      return sendXLSX(res, `${req.book.name} tax summary ${year}.xlsx`, [{
        name: `Schedule C ${year}`,
        columns: [{ header: 'Schedule C line', key: 'line', width: 40 }, { header: 'Categories', key: 'cats', width: 40 }, { header: 'Amount', key: 'amount', money: true }, { header: 'Deductible', key: 'deductible', money: true }],
        rows: [...list.map(l => ({ line: l.line, cats: l.categories.join(', '), amount: l.amount, deductible: l.kind === 'income' ? null : l.deductible })), {},
          { line: 'Gross income', amount: result.grossIncome, _bold: true }, { line: 'Deductions', deductible: result.deductions, _bold: true }, { line: 'Net profit', amount: result.netProfit, _bold: true }],
      }]);
    }
    if (req.query.format !== 'csv') return res.json(result);
    sendCSV(res, `${req.book.name} tax summary ${year}.csv`, ['Schedule C line', 'Categories', 'Amount', 'Deductible'],
      [...list.map(l => [l.line, l.categories.join('; '), l.amount.toFixed(2), l.deductible.toFixed(2)]), [],
        ['Gross income', '', result.grossIncome.toFixed(2), ''], ['Deductions', '', '', result.deductions.toFixed(2)], ['Net profit', '', result.netProfit.toFixed(2), '']]);
  });

  r.pnl = pnl;
  r.taxSummary = taxSummary;
  return r;
}
