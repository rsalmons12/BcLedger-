// Profit & Loss and the Schedule C tax summary.
import { $, $$, esc, fmt, monthName, api, B } from './lib.js';

const y = new Date().getFullYear();
const pad = n => String(n).padStart(2, '0');
const q = Math.floor(new Date().getMonth() / 3);
const PRESETS = {
  'This year': [`${y}-01-01`, `${y}-12-31`],
  'Last year': [`${y - 1}-01-01`, `${y - 1}-12-31`],
  'This quarter': [`${y}-${pad(q * 3 + 1)}-01`, new Date(Date.UTC(y, q * 3 + 3, 0)).toISOString().slice(0, 10)],
  'Last 12 months': [new Date(Date.UTC(y, new Date().getMonth() - 11, 1)).toISOString().slice(0, 10), new Date(Date.UTC(y, new Date().getMonth() + 1, 0)).toISOString().slice(0, 10)],
  'All time': ['2000-01-01', `${y + 1}-12-31`],
};
const st = { preset: 'This year', from: PRESETS['This year'][0], to: PRESETS['This year'][1], by: 'month', year: String(y) };

const colName = k => k === 'total' ? 'Total' : /^\d{4}-\d{2}$/.test(k) ? monthName(k, true) : k.replace('-', ' ');

export async function show(el) {
  el.innerHTML = `
    <div class="viewhead"><h1>Reports</h1></div>
    <div class="panel">
      <div class="ph"><h2>Profit &amp; loss</h2><span class="dl"><a class="btn ghost" id="pnlxlsx">Excel</a><a class="btn ghost" id="pnlcsv">CSV</a></span></div>
      <div class="toolbar">
        <select id="rpreset" aria-label="Period">${Object.keys(PRESETS).map(k => `<option${k === st.preset ? ' selected' : ''}>${k}</option>`).join('')}<option${st.preset === 'Custom' ? ' selected' : ''}>Custom</option></select>
        <input type="date" id="rfrom" value="${st.from}" aria-label="From"><input type="date" id="rto" value="${st.to}" aria-label="To">
        <select id="rby" aria-label="Columns">${['month', 'quarter', 'year', 'total'].map(b => `<option value="${b}"${b === st.by ? ' selected' : ''}>${b === 'total' ? 'One total' : 'By ' + b}</option>`).join('')}</select>
      </div>
      <div id="pnl"></div>
    </div>
    <div class="panel">
      <div class="ph"><h2>Tax summary (Schedule C)</h2><span class="dl"><a class="btn ghost" id="taxxlsx">Excel</a><a class="btn ghost" id="taxcsv">CSV</a></span></div>
      <div class="toolbar"><select id="tyear" aria-label="Tax year">${[0, 1, 2, 3].map(i => `<option${String(y - i) === st.year ? ' selected' : ''}>${y - i}</option>`).join('')}</select>
        <span class="hint">A starting point for you or your accountant. Meals count at 50%. Not tax advice.</span></div>
      <div id="tax"></div>
    </div>`;
  const sync = () => {
    $('#rfrom', el).value = st.from; $('#rto', el).value = st.to;
    $('#pnlcsv', el).href = B(`/reports/pnl?from=${st.from}&to=${st.to}&by=${st.by}&format=csv`);
    $('#taxcsv', el).href = B(`/reports/tax?year=${st.year}&format=csv`);
    $('#pnlxlsx', el).href = B(`/reports/pnl?from=${st.from}&to=${st.to}&by=${st.by}&format=xlsx`);
    $('#taxxlsx', el).href = B(`/reports/tax?year=${st.year}&format=xlsx`);
  };
  $('#rpreset', el).onchange = e => { st.preset = e.target.value; if (PRESETS[st.preset]) [st.from, st.to] = PRESETS[st.preset]; sync(); pnl(el); };
  $('#rfrom', el).onchange = e => { st.from = e.target.value; st.preset = 'Custom'; $('#rpreset', el).value = 'Custom'; sync(); pnl(el); };
  $('#rto', el).onchange = e => { st.to = e.target.value; st.preset = 'Custom'; $('#rpreset', el).value = 'Custom'; sync(); pnl(el); };
  $('#rby', el).onchange = e => { st.by = e.target.value; sync(); pnl(el); };
  $('#tyear', el).onchange = e => { st.year = e.target.value; sync(); tax(el); };
  sync();
  await Promise.all([pnl(el), tax(el)]);
}

async function pnl(el) {
  const r = await api(B(`/reports/pnl?from=${st.from}&to=${st.to}&by=${st.by}`));
  const cols = r.by === 'total' ? ['total'] : [...r.periods, 'total'];
  const cell = v => `<td class="num${v < 0 ? ' neg' : ''}">${v ? fmt(v) : '<span class="hint">–</span>'}</td>`;
  const row = (name, values, cls = '') => `<tr class="${cls}"><th scope="row">${esc(name)}</th>${cols.map(k => cell(values[k] ?? 0)).join('')}</tr>`;
  const withTotal = c => ({ ...c.values, total: c.total });
  $('#pnl', el).innerHTML = `
    ${r.uncategorized ? `<p class="warnline">${r.uncategorized} transaction${r.uncategorized === 1 ? '' : 's'} in this period still need a category. They're counted under Uncategorized. <a href="#overview">Fix them</a></p>` : ''}
    <div class="scroll"><table class="report">
      <thead><tr><th></th>${cols.map(k => `<th class="num">${esc(colName(k))}</th>`).join('')}</tr></thead>
      <tbody>
        <tr class="sec"><th colspan="${cols.length + 1}">Income</th></tr>
        ${r.income.map(c => row(c.name, withTotal(c))).join('') || `<tr><td colspan="${cols.length + 1}" class="hint">No income in this period.</td></tr>`}
        ${row('Total income', r.totals.income, 'sum')}
        <tr class="sec"><th colspan="${cols.length + 1}">Expenses</th></tr>
        ${r.expenses.map(c => row(c.name, withTotal(c))).join('') || `<tr><td colspan="${cols.length + 1}" class="hint">No expenses in this period.</td></tr>`}
        ${row('Total expenses', r.totals.expenses, 'sum')}
        ${row('Net profit', r.totals.net, 'net')}
      </tbody></table></div>`;
}

async function tax(el) {
  const r = await api(B(`/reports/tax?year=${st.year}`));
  $('#tax', el).innerHTML = `
    <div class="kpis">
      <div class="kpi"><div class="l">Gross income</div><div class="v">${fmt(r.grossIncome)}</div></div>
      <div class="kpi out"><div class="l">Deductions</div><div class="v">${fmt(r.deductions)}</div></div>
      <div class="kpi"><div class="l">Net profit</div><div class="v">${fmt(r.netProfit)}</div></div>
    </div>
    <div class="scroll"><table class="report">
      <thead><tr><th>Schedule C line</th><th>Categories</th><th class="num">Amount</th><th class="num">Deductible</th></tr></thead>
      <tbody>${r.lines.map(l => `<tr><th scope="row">${esc(l.line)}</th><td>${esc(l.categories.join(', '))}</td><td class="num">${fmt(l.amount)}</td><td class="num">${l.kind === 'income' ? '' : fmt(l.deductible)}</td></tr>`).join('')
        || '<tr><td colspan="4" class="hint">Nothing recorded for this year.</td></tr>'}</tbody>
    </table></div>`;
}
