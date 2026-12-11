// Profit & Loss and the Schedule C tax summary.
import { $, $$, esc, fmt, monthName, api, B, can, toast } from './lib.js';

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
// Tax season (Jan to Apr) is about last year's books.
const st = { preset: 'This year', from: PRESETS['This year'][0], to: PRESETS['This year'][1], by: 'month', year: String(new Date().getMonth() < 4 ? y - 1 : y) };

const colName = k => k === 'total' ? 'Total' : /^\d{4}-\d{2}$/.test(k) ? monthName(k, true) : k.replace('-', ' ');

export async function show(el, opts = {}) {
  el.innerHTML = `
    <div class="viewhead"><h1>Reports</h1></div>
    <div class="panel cpa" id="sec-cpa">
      <div class="ph"><h2>For your accountant</h2>
        <span class="dl"><select id="tyear" aria-label="Tax year">${[-1, 0, 1, 2, 3].map(i => y - i).map(v => `<option${String(v) === st.year ? ' selected' : ''}>${v}</option>`).join('')}</select>
        <a class="btn primary" id="yepkg">Download year-end package</a></span></div>
      <p class="hint">One Excel file with the profit &amp; loss, Schedule C summary, every transaction, checks, invoices, 1099 list and receipts. Send it to your CPA,
        or <a href="#settings">give them their own login</a> with "Viewer" access so they can look for themselves.</p>
      <div id="ready"></div>
    </div>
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
      <p class="hint">For the tax year chosen above. A starting point for you or your accountant. Meals count at 50%. Not tax advice.</p>
      <div id="tax"></div>
    </div>
    <div class="panel" id="sec-writeoffs">
      <div class="ph"><h2>Write-offs</h2><span class="dl"><a class="btn ghost" id="woxlsx">Excel</a></span></div>
      <div id="wo"></div>
    </div>
    <div class="panel" id="sec-1099">
      <div class="ph"><h2>1099s for contractors</h2><span class="dl"><a class="btn ghost" id="t99xlsx">Excel</a><a class="btn ghost" id="t99csv">CSV</a></span></div>
      <div id="t99"></div>
    </div>`;
  const sync = () => {
    $('#rfrom', el).value = st.from; $('#rto', el).value = st.to;
    $('#pnlcsv', el).href = B(`/reports/pnl?from=${st.from}&to=${st.to}&by=${st.by}&format=csv`);
    $('#taxcsv', el).href = B(`/reports/tax?year=${st.year}&format=csv`);
    $('#pnlxlsx', el).href = B(`/reports/pnl?from=${st.from}&to=${st.to}&by=${st.by}&format=xlsx`);
    $('#taxxlsx', el).href = B(`/reports/tax?year=${st.year}&format=xlsx`);
    $('#t99xlsx', el).href = B(`/reports/1099?year=${st.year}&format=xlsx`);
    $('#t99csv', el).href = B(`/reports/1099?year=${st.year}&format=csv`);
    $('#woxlsx', el).href = B(`/reports/writeoffs?year=${st.year}&format=xlsx`);
    $('#yepkg', el).href = B(`/reports/year-end?year=${st.year}&format=xlsx`);
  };
  $('#rpreset', el).onchange = e => { st.preset = e.target.value; if (PRESETS[st.preset]) [st.from, st.to] = PRESETS[st.preset]; sync(); pnl(el); };
  $('#rfrom', el).onchange = e => { st.from = e.target.value; st.preset = 'Custom'; $('#rpreset', el).value = 'Custom'; sync(); pnl(el); };
  $('#rto', el).onchange = e => { st.to = e.target.value; st.preset = 'Custom'; $('#rpreset', el).value = 'Custom'; sync(); pnl(el); };
  $('#rby', el).onchange = e => { st.by = e.target.value; sync(); pnl(el); };
  $('#tyear', el).onchange = e => { st.year = e.target.value; sync(); tax(el); ready(el); wo(el); t99(el); };
  sync();
  await Promise.all([pnl(el), tax(el), ready(el), wo(el), t99(el)]);
  if (opts.sub) $(`#sec-${opts.sub}`, el)?.scrollIntoView({ block: 'start' });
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

// The checklist before the books go to the accountant.
async function ready(el) {
  const r = await api(B(`/reports/year-end?year=${st.year}`));
  $('#ready', el).innerHTML = `
    <p class="readyline ${r.ready ? 'ok' : ''}">${r.ready ? `The ${r.year} books look ready to send.` : `A few things to finish before sending the ${r.year} books:`}</p>
    <ul class="checklist">${r.items.map(i => `<li class="${i.ok ? 'ok' : i.info ? 'info' : 'todo'}">
      <span class="mark" aria-hidden="true">${i.ok ? '✓' : i.info ? 'i' : '!'}</span>
      <div><b>${esc(i.title)}</b>${i.detail ? `<div class="sub">${esc(i.detail)}</div>` : ''}</div>
      ${!i.ok && i.link ? `<a href="${i.link}">${i.link === '#reports/1099' ? 'See list' : 'Fix'}</a>` : ''}</li>`).join('')}</ul>`;
  $$('#ready a[href="#reports/1099"]', el).forEach(a => a.onclick = e => { e.preventDefault(); $('#sec-1099', el).scrollIntoView({ behavior: 'smooth' }); });
}

// Who may need a 1099, and whether their W-9 is in.
// What could be a write-off this year, and the spending worth a second look.
const WO_ORDER = ['yes', 'half', 'personal', 'maybe', 'no', 'sort'];
async function wo(el) {
  const r = await api(B(`/reports/writeoffs?year=${st.year}`));
  const by = Object.fromEntries(r.totals.map(t => [t.k, t]));
  if (!WO_ORDER.some(k => by[k])) {
    $('#wo', el).innerHTML = `<p class="hint">${r.totals.length ? '' : `No business spending in ${r.year} yet.`}</p>`;
    $('#woxlsx', el).hidden = true;
    return;
  }
  $('#woxlsx', el).hidden = !r.checkCount;
  const tile = k => by[k] ? `<div class="kpi${['no', 'personal', 'sort'].includes(k) ? ' out' : ''}"><div class="l">${esc(by[k].label)}</div><div class="v">${fmt(by[k].total).replace(/\.\d\d$/, '')}</div><div class="d">${by[k].count.toLocaleString()} item${by[k].count === 1 ? '' : 's'}</div></div>` : '';
  $('#wo', el).innerHTML = `
    <p class="hint">Every expense in ${r.year} gets a first answer: a write-off, a 50% write-off (meals), could be personal, ask your CPA, or not a write-off (fines, owner draws, donations from a sole proprietor's books).
      Click a label on the Overview to see why, or ask Claude about that one. A guide for you and your CPA, not tax advice.</p>
    <div class="kpis"><div class="kpi"><div class="l">Likely deductible</div><div class="v">${fmt(r.deductible).replace(/\.\d\d$/, '')}</div><div class="d">write-offs plus half of meals</div></div>${WO_ORDER.map(tile).join('')}</div>
    ${r.checkCount ? `<h3>Worth a second look (${r.checkCount.toLocaleString()})</h3>
    <div class="scroll"><table class="report wolist">
      <thead><tr><th>Date</th><th>Description</th><th class="num">Amount</th><th>Filed as</th><th>Write-off?</th><th>Why</th></tr></thead>
      <tbody>${r.check.slice(0, 100).map(t => `<tr><td>${esc(t.date)}</td><td>${esc(t.payee || t.description)}</td><td class="num">${fmt(t.amount)}</td><td>${esc(t.category)}</td>
        <td><span class="wo wo-${t.wo.k}">${esc(t.wo.label)}</span></td><td class="why">${esc(t.wo.why)}</td></tr>`).join('')}</tbody>
    </table></div>${r.checkCount > 100 ? `<p class="hint">The biggest 100 are shown. The Excel file has all ${r.checkCount.toLocaleString()}.</p>` : ''}` : '<p class="hint">Nothing needs a second look.</p>'}`;
}

async function t99(el) {
  const r = await api(B(`/reports/1099?year=${st.year}`));
  const edit = can('write');
  const limit = `$${r.threshold.toLocaleString()}`;
  $('#t99', el).innerHTML = `
    <p class="hint">Everyone you paid by check, Zelle, Cash App, Venmo or PayPal is listed, plus contractors, lawyers, repair companies and landlords however you paid them.
      Anyone paid ${limit} or more in ${r.year} needs a 1099 by January 31; get a W-9 from each before you pay. Payroll, taxes, utilities, insurance and card payments never need one.
      Card payments don't count toward the total (the card company reports them). Cash App, Venmo and PayPal do, but if you paid through the app's business option the app reports it instead: ask your CPA.
      Corporations usually don't get one, except lawyers: mark them "Not needed". Not tax advice.</p>
    ${r.unnamedChecks.count ? `<p class="warnline">${r.unnamedChecks.count} check${r.unnamedChecks.count === 1 ? '' : 's'} (${fmt(r.unnamedChecks.total)}) in these categories have no payee, so they can't be counted for anyone. <a href="#checks">Key in who they were written to</a></p>` : ''}
    <div class="scroll"><table class="report t99">
      <thead><tr><th>Paid to</th><th></th><th class="num">Check, Zelle, bank</th><th class="num">Rent</th><th class="num">By app</th><th class="num">By card</th><th>Needs a 1099?</th><th>W-9</th></tr></thead>
      <tbody>${r.vendors.map(v => `<tr data-key="${esc(v.key)}" class="${v.needs ? 'need' : ''}">
        <th scope="row">${esc(v.name)}<div class="sub">${esc(v.methods.join(', '))} · ${esc(v.categories.join(', '))} · ${v.count} payment${v.count === 1 ? '' : 's'}</div></th>
        <td>${v.needs ? `<span class="state overdue">${v.forms.join(' + ')}</span>` : v.status === 'exempt' ? '<span class="hint">Not needed</span>' : `<span class="hint">Under ${limit}</span>`}</td>
        <td class="num">${v.nec ? fmt(v.nec) : '<span class="hint">–</span>'}</td><td class="num">${v.misc ? fmt(v.misc) : '<span class="hint">–</span>'}</td>
        <td class="num">${v.app ? fmt(v.app) : '<span class="hint">–</span>'}</td>
        <td class="num">${v.card ? fmt(v.card) : '<span class="hint">–</span>'}</td>
        <td>${edit ? `<select data-status aria-label="Needs a 1099?">
            <option value="auto"${v.status === 'auto' ? ' selected' : ''}>Ledger decides</option>
            <option value="exempt"${v.status === 'exempt' ? ' selected' : ''}>Not needed (corporation)</option>
            <option value="track"${v.status === 'track' ? ' selected' : ''}>Count all their payments</option></select>` : esc({ auto: 'Ledger decides', exempt: 'Not needed', track: 'Count all payments' }[v.status])}</td>
        <td>${edit ? `<label class="w9"><input type="checkbox" data-w9${v.w9 ? ' checked' : ''}> Received</label>` : v.w9 ? 'Received' : '<span class="hint">No</span>'}</td>
      </tr>`).join('') || `<tr><td colspan="8" class="hint">No checks, Zelle or app payments, and no payments to contractors, lawyers, repair companies or landlords in ${r.year}.</td></tr>`}</tbody>
    </table></div>`;
  const save = async (tr, body) => {
    try { await api(B('/vendors'), { json: { key: tr.dataset.key, ...body } }); await Promise.all([t99(el), ready(el)]); } catch (e) { toast(e.message); }
  };
  $$('#t99 [data-status]', el).forEach(s => s.onchange = () => save(s.closest('tr'), { status: s.value }));
  $$('#t99 [data-w9]', el).forEach(c => c.onchange = () => save(c.closest('tr'), { w9: c.checked }));
}
