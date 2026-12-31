// Profit & Loss and the Schedule C tax summary.
import { $, $$, esc, fmt, monthName, api, B, can, toast } from './lib.js';
import { estimate, dueDates, STATUSES } from './taxcalc.js';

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
      <div class="ph"><h2>Tax year</h2>
        <span class="dl"><select id="tyear" aria-label="Tax year">${[-1, 0, 1, 2, 3].map(i => y - i).map(v => `<option${String(v) === st.year ? ' selected' : ''}>${v}</option>`).join('')}</select></span></div>
      <p class="hint">The tax summary, write-offs and 1099 list below are for this year. To finish a year and download the package for your accountant, go to <a href="#yearend">Year-end</a>.</p>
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
    <div class="panel" id="sec-owed">
      <div class="ph"><h2>Estimated tax owed to the IRS</h2></div>
      <div id="owed"></div>
    </div>
    <div class="panel" id="sec-writeoffs">
      <div class="ph"><h2>Write-offs</h2><span class="dl"><a class="btn ghost" id="woxlsx">Excel</a></span></div>
      <div id="wo"></div>
    </div>
    <div class="panel" id="sec-1099">
      <div class="ph"><h2>1099s for contractors</h2><span class="dl"><a class="btn primary" id="t99print" target="_blank" rel="noopener">Print 1099s</a><a class="btn ghost" id="t99xlsx">Excel</a><a class="btn ghost" id="t99csv">CSV</a></span></div>
      <div id="t99"></div>
    </div>`;
  const sync = () => {
    $('#rfrom', el).value = st.from; $('#rto', el).value = st.to;
    $('#pnlcsv', el).href = B(`/reports/pnl?from=${st.from}&to=${st.to}&by=${st.by}&format=csv`);
    $('#taxcsv', el).href = B(`/reports/tax?year=${st.year}&format=csv`);
    $('#pnlxlsx', el).href = B(`/reports/pnl?from=${st.from}&to=${st.to}&by=${st.by}&format=xlsx`);
    $('#taxxlsx', el).href = B(`/reports/tax?year=${st.year}&format=xlsx`);
    $('#t99print', el).href = B(`/reports/1099/forms?year=${st.year}`);
    $('#t99xlsx', el).href = B(`/reports/1099?year=${st.year}&format=xlsx`);
    $('#t99csv', el).href = B(`/reports/1099?year=${st.year}&format=csv`);
    $('#woxlsx', el).href = B(`/reports/writeoffs?year=${st.year}&format=xlsx`);
  };
  $('#rpreset', el).onchange = e => { st.preset = e.target.value; if (PRESETS[st.preset]) [st.from, st.to] = PRESETS[st.preset]; sync(); pnl(el); };
  $('#rfrom', el).onchange = e => { st.from = e.target.value; st.preset = 'Custom'; $('#rpreset', el).value = 'Custom'; sync(); pnl(el); };
  $('#rto', el).onchange = e => { st.to = e.target.value; st.preset = 'Custom'; $('#rpreset', el).value = 'Custom'; sync(); pnl(el); };
  $('#rby', el).onchange = e => { st.by = e.target.value; sync(); pnl(el); };
  $('#tyear', el).onchange = e => { st.year = e.target.value; sync(); tax(el); wo(el); t99(el); };
  sync();
  await Promise.all([pnl(el), tax(el), wo(el), t99(el)]);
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
  owed(el, r);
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

// What the profit could cost in tax: federal income tax, self-employment tax and, if given, state.
// The owner's own details (filing status, share, other income) are kept in this browser only.
const OWED_KEY = () => 'ledger-taxest:' + B('');
const owedOpts = () => { try { return { status: 'single', share: 100, other: 0, wages: 0, paid: 0, state: 0, ...JSON.parse(localStorage.getItem(OWED_KEY()) || '{}') }; } catch { return { status: 'single', share: 100, other: 0, wages: 0, paid: 0, state: 0 }; } };
function owed(el, tax) {
  const o = owedOpts();
  const draw = () => {
    const e = estimate({ year: tax.year, profit: tax.netProfit, share: o.share / 100, status: o.status, other: +o.other, wages: +o.wages, paid: +o.paid, stateRate: o.state / 100 });
    const pct = n => `${(n * 100).toFixed(n && n < 0.1 ? 1 : 0)}%`;
    const row = (label, v, cls = '', note = '') => `<tr class="${cls}"><th scope="row">${label}${note ? `<div class="sub">${note}</div>` : ''}</th><td class="num">${fmt(v)}</td></tr>`;
    const nothing = !tax.grossIncome && !tax.deductions;
    $('#owedout', el).innerHTML = nothing
      ? `<p class="warnline">Nothing dated ${esc(tax.year)} is counted in the tax summary yet, so there's no profit to work from. If your statements are for another year, pick it in <b>Tax year</b>. If ${esc(tax.year)}'s statements aren't uploaded yet, drop them in on the Overview.</p>`
      : tax.netProfit <= 0
      ? `<p class="hint">${esc(tax.year)}: income ${fmt(tax.grossIncome)}, deductions ${fmt(tax.deductions)}, so a ${tax.netProfit < 0 ? `loss of ${fmt(-tax.netProfit)}` : 'profit of $0'}. No tax is owed on this business. A loss can lower the tax on your other income: ask your CPA.
          If that doesn't look right, money that came in may still be filed as a transfer or loan, or be waiting in To review: check the Schedule C lines above.</p>`
      : `<div class="kpis">
          <div class="kpi out"><div class="l">Estimated tax on this business</div><div class="v">${fmt(e.total).replace(/\.\d\d$/, '')}</div><div class="d">about ${pct(e.effective)} of your profit</div></div>
          <div class="kpi${e.owed ? ' out' : ''}"><div class="l">Still to pay</div><div class="v">${fmt(e.owed).replace(/\.\d\d$/, '')}</div><div class="d">after ${fmt(e.paid).replace(/\.\d\d$/, '')} already paid</div></div>
          <div class="kpi"><div class="l">Each quarter</div><div class="v">${fmt(e.quarterly).replace(/\.\d\d$/, '')}</div><div class="d">${dueDates(tax.year).map(d => d.replace(/, \d{4}$/, '')).join(' · ')}</div></div>
        </div>
        <div class="scroll"><table class="report owed">
          <tbody>
            ${row('Net profit (from the tax summary)', e.profit)}
            ${o.share < 100 ? row(`Your share (${o.share}%)`, e.yourProfit) : ''}
            ${row('Self-employment tax', e.seTax, '', 'Social Security and Medicare: 15.3% of 92.35% of the profit, Social Security only up to the yearly limit')}
            ${row('Federal income tax on this profit', e.federal, '', `After the ${fmt(e.standard).replace(/\.\d\d$/, '')} standard deduction, half the self-employment tax${e.qbi ? ` and a ${fmt(e.qbi).replace(/\.\d\d$/, '')} business-income (QBI) deduction` : ''}. Top rate reached: ${pct(e.marginal)}.`)}
            ${o.state > 0 ? row(`State income tax (${o.state}%)`, e.state) : ''}
            ${row('Estimated total', e.total, 'sum')}
            ${e.paid ? row('Already paid', -e.paid) : ''}
            ${row('Still to pay', e.owed, 'net')}
          </tbody></table></div>
        ${e.ratesYear !== Number(tax.year) ? `<p class="hint">Uses ${e.ratesYear} tax rates; ${esc(tax.year)}'s aren't built in yet.</p>` : ''}`;
  };
  const num = (id, label, v, extra = '') => `<label class="field">${label}<input type="number" id="${id}" value="${esc(v)}" min="0" step="any" ${extra}></label>`;
  $('#owed', el).innerHTML = `
    <p class="hint">A rough guide to how much to set aside for ${esc(tax.year)}, worked out from the net profit in the tax summary above. Not tax advice: your CPA has the final number.</p>
    ${tax.uncategorized ? `<p class="warnline">${tax.uncategorized} transaction${tax.uncategorized === 1 ? '' : 's'} still need a category. Large items still to sort count as expenses, which can make this estimate too low. <a href="#overview">Sort them</a></p>` : ''}
    <div class="owedform">
      <label class="field">Tax year<select id="oyear">${$$('#tyear option', el).map(op => `<option${op.value === String(tax.year) ? ' selected' : ''}>${esc(op.value)}</option>`).join('')}</select></label>
      <label class="field">Filing status<select id="ostatus">${Object.entries(STATUSES).map(([k, v]) => `<option value="${k}"${k === o.status ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      ${num('oshare', 'Your share of the profit (%)', o.share, 'max="100"')}
      ${num('oother', 'Other income on your return ($)', o.other)}
      ${num('owages', 'Of that, W-2 wages ($)', o.wages)}
      ${num('opaid', 'Tax already paid for the year ($)', o.paid)}
      ${num('ostate', 'State income tax rate (%)', o.state, 'max="20"')}
    </div>
    <div id="owedout"></div>
    <p class="hint">Counts a sole owner or partner paying tax on the profit personally. If the business is an S corporation or a C corporation, it's taxed differently: ask your CPA.
      Money filed as Transfer, such as a property sale, isn't counted; the gain on a sale is taxed separately.
      With partners, enter your share: each partner pays on their own share. These details are kept in this browser only.</p>`;
  // Same as the Tax year box above the tax summary: switching here switches the whole section.
  $('#oyear', el).addEventListener('change', e => { const t = $('#tyear', el); t.value = e.target.value; t.dispatchEvent(new Event('change')); });
  const map = { ostatus: 'status', oshare: 'share', oother: 'other', owages: 'wages', opaid: 'paid', ostate: 'state' };
  for (const [id, key] of Object.entries(map)) $('#' + id, el).addEventListener(id === 'ostatus' ? 'change' : 'input', e => {
    o[key] = id === 'ostatus' ? e.target.value : Math.max(0, Number(e.target.value) || 0);
    if (key === 'share') o.share = Math.min(100, o.share);
    localStorage.setItem(OWED_KEY(), JSON.stringify(o));
    draw();
  });
  draw();
}

// Who may need a 1099, and whether their W-9 is in.
// What could be a write-off this year, and the spending worth a second look.
const WO_ORDER = ['yes', 'half', 'part', 'personal', 'maybe', 'no', 'sort'];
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
    <p class="hint">Every expense in ${r.year} gets an answer: a write-off, a 50% write-off (meals), not a write-off (fines, owner draws, donations), or, when it isn't clear, a decision for Claude or you to make
      on the <a href="#yearend">Year-end</a> tab. Click a label on the Overview to see why.</p>
    <div class="kpis"><div class="kpi"><div class="l">Likely deductible</div><div class="v">${fmt(r.deductible).replace(/\.\d\d$/, '')}</div><div class="d">counting each decision's share</div></div>${WO_ORDER.map(tile).join('')}</div>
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
  // What the form itself needs: their mailing address and the last 4 of their tax ID (from the W-9).
  const info = v => {
    const [street = '', ...rest] = v.address.split('\n');
    const done = street && rest.length && /^\d{4}$/.test(v.tin4);
    return `<tr class="t99info" data-key="${esc(v.key)}"><td colspan="8">
      ${edit ? `<div class="t99fields"><span class="${done ? 'ok' : 'todo'}">${done ? '✓ Ready for the form' : 'For the form:'}</span>
        <input data-street placeholder="Street address" value="${esc(street)}" aria-label="Street address">
        <input data-city placeholder="City, state ZIP" value="${esc(rest.join(', '))}" aria-label="City, state ZIP">
        <select data-kind aria-label="Tax ID type"><option value="ssn"${v.tinKind !== 'ein' ? ' selected' : ''}>SSN</option><option value="ein"${v.tinKind === 'ein' ? ' selected' : ''}>EIN</option></select>
        <input data-tin inputmode="numeric" maxlength="4" placeholder="Last 4" value="${esc(v.tin4)}" aria-label="Last 4 digits of their tax ID" class="tin4">
        <button class="btn ghost" data-saveinfo>Save</button>
        <a class="notebtn" href="${B(`/reports/1099/forms?year=${st.year}&key=${encodeURIComponent(v.key)}`)}" target="_blank" rel="noopener">print theirs</a></div>`
      : `<span class="hint">${esc(v.address.replace(/\n/g, ', ')) || 'No address yet'} · tax ID ${v.tin4 ? `ending ${esc(v.tin4)}` : 'not entered'}</span>`}
    </td></tr>`;
  };
  const limit = `$${r.threshold.toLocaleString()}`;
  $('#t99', el).innerHTML = `
    <p class="hint"><b>Print 1099s</b> fills in each person's copy from these totals. Add their mailing address and the last 4 digits of their tax ID from their W-9 below. Only the last 4 are kept: the full number goes into the IRS's e-file site when you file.</p>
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
        <td>${v.w9file ? `<a href="${B(`/attachments/${v.w9file}/file`)}" target="_blank" rel="noopener">W-9 on file</a>` : edit ? `<label class="w9"><input type="checkbox" data-w9${v.w9 ? ' checked' : ''}> Received</label>` : v.w9 ? 'Received' : '<span class="hint">No</span>'}
          ${edit ? `<button class="notebtn" data-w9up>${v.w9file ? 'replace' : 'attach W-9'}</button>` : ''}</td>
      </tr>${v.needs ? info(v) : ''}`).join('') || `<tr><td colspan="8" class="hint">No checks, Zelle or app payments, and no payments to contractors, lawyers, repair companies or landlords in ${r.year}.</td></tr>`}</tbody>
    </table></div>`;
  const save = async (tr, body) => {
    try { await api(B('/vendors'), { json: { key: tr.dataset.key, ...body } }); await t99(el); } catch (e) { toast(e.message); }
  };
  $$('#t99 [data-saveinfo]', el).forEach(b => b.onclick = () => {
    const tr = b.closest('tr'), v = sel => $(sel, tr).value.trim();
    save(tr, { address: [v('[data-street]'), v('[data-city]')].filter(Boolean).join('\n'), tin: v('[data-tin]'), tin_kind: v('[data-kind]') });
  });
  $$('#t99 [data-status]', el).forEach(s => s.onchange = () => save(s.closest('tr'), { status: s.value }));
  $$('#t99 [data-w9]', el).forEach(c => c.onchange = () => save(c.closest('tr'), { w9: c.checked }));
  // Attach the W-9 file itself; it goes in the CPA package.
  $$('#t99 [data-w9up]', el).forEach(b => b.onclick = () => {
    const tr = b.closest('tr'), inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.pdf,image/*';
    inp.onchange = async () => {
      if (!inp.files[0]) return;
      const fd = new FormData();
      fd.append('key', tr.dataset.key); fd.append('name', tr.querySelector('th').firstChild.textContent.trim()); fd.append('file', inp.files[0]);
      try { await api(B('/vendors/w9'), { method: 'POST', body: fd }); toast('W-9 saved. It goes in the year-end package.'); await t99(el); } catch (e) { toast(e.message); }
    };
    inp.click();
  });
}
