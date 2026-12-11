// A whole year at a glance: one row per month with money in and out, what's left to sort,
// and which accounts have a statement for that month. Also the same grid for an upload,
// before it's imported, and the "Could this be a write-off?" dialog.
import { $, $$, esc, fmt, fmt0, MONTHS, api, B, dialog, closeDialog, toast } from './lib.js';

export const TO_SORT = new Set(['Uncategorized', 'Checks & payments to review', 'Large items to sort']);
const ym = d => d.slice(0, 7);
const monthAfter = m => { const [y, mm] = m.split('-').map(Number); return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`; };
const monthsBetween = (a, b) => { const out = []; for (let m = a; m <= b; m = monthAfter(m)) out.push(m); return out; };
const short = m => `${MONTHS[+m.slice(5) - 1].slice(0, 3)} ${m.slice(0, 4)}`;

// For each account, the months it has transactions in, and its first and last month.
function coverage(rows) {
  const acc = {};
  for (const t of rows) {
    const a = (acc[t.account] ??= { months: {}, first: '9999', last: '0000' });
    const m = ym(t.date);
    a.months[m] = (a.months[m] || 0) + 1;
    if (m < a.first) a.first = m;
    if (m > a.last) a.last = m;
  }
  return acc;
}

// The Overview table. `year` is the year to show; clicking a month opens it.
export function renderMonths(el, { data, kinds, year, open }) {
  const txs = data.transactions;
  if (!txs.length) { el.hidden = true; return; }
  const years = [...new Set(txs.map(t => t.date.slice(0, 4)))].sort();
  year = years.includes(year) ? year : years[years.length - 1];
  const acc = coverage(txs);
  const accounts = Object.keys(acc).filter(a => acc[a].first <= `${year}-12` && acc[a].last >= `${year}-01`).sort();
  const rows = monthsBetween(`${year}-01`, `${year}-12`).map(m => {
    const list = txs.filter(t => ym(t.date) === m);
    const inn = list.filter(t => kinds[t.category] === 'income').reduce((s, t) => s + t.amount, 0);
    const out = list.filter(t => (kinds[t.category] || 'spend') === 'spend').reduce((s, t) => s - t.amount, 0);
    const todo = list.filter(t => TO_SORT.has(t.category)).length;
    const missing = accounts.filter(a => !acc[a].months[m] && m > acc[a].first && m < acc[a].last);
    return { m, n: list.length, inn, out, todo, missing };
  });
  const lastWithData = rows.filter(r => r.n).pop()?.m || '';
  const gaps = rows.filter(r => r.missing.length);
  const total = rows.reduce((a, r) => ({ inn: a.inn + r.inn, out: a.out + r.out, n: a.n + r.n, todo: a.todo + r.todo }), { inn: 0, out: 0, n: 0, todo: 0 });
  el.hidden = false;
  el.innerHTML = `<div class="panel">
    <div class="ph"><h2>Month by month</h2>
      <span class="dl">${years.length > 1 ? `<select id="mmyear" aria-label="Year">${years.map(y => `<option${y === year ? ' selected' : ''}>${y}</option>`).join('')}</select>` : ''}
      <a class="btn ghost" href="${B('/export.xlsx')}">Excel, a sheet per month</a></span></div>
    ${gaps.length ? `<p class="warnline">${gaps.length === 1 ? 'One month is' : `${gaps.length} months are`} missing a statement: ${gaps.map(r => `${MONTHS[+r.m.slice(5) - 1]} (${r.missing.map(esc).join(', ')})`).join('; ')}. Upload ${gaps.length === 1 && gaps[0].missing.length === 1 ? 'it' : 'them'} so nothing is left out.</p>` : ''}
    <div class="scroll"><table class="report mm">
      <thead><tr><th>Month</th><th class="num">In</th><th class="num">Out</th><th class="num">Net</th><th class="num">Transactions</th><th class="num">To sort</th>${accounts.map(a => `<th class="acc">${esc(a)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr data-m="${r.m}" class="${r.n ? 'has' : 'none'}"${r.n ? ' tabindex="0"' : ''}>
        <th scope="row">${MONTHS[+r.m.slice(5) - 1]}</th>
        ${r.n ? `<td class="num">${fmt0(r.inn)}</td><td class="num">${fmt0(r.out)}</td><td class="num${r.inn - r.out < 0 ? ' neg' : ''}">${fmt0(r.inn - r.out)}</td>
          <td class="num">${r.n.toLocaleString()}</td><td class="num">${r.todo ? `<span class="todo">${r.todo}</span>` : '<span class="ok">✓</span>'}</td>`
        : `<td colspan="5" class="hint">${r.m > lastWithData ? 'No statements yet' : 'Nothing this month'}</td>`}
        ${accounts.map(a => { const n = acc[a].months[r.m]; return `<td class="acc">${n ? `<span class="ok" title="${n} transactions">✓</span>` : r.missing.includes(a) ? '<span class="miss">missing</span>' : '<span class="hint">–</span>'}</td>`; }).join('')}
      </tr>`).join('')}</tbody>
      <tfoot><tr><th>${year}</th><td class="num">${fmt0(total.inn)}</td><td class="num">${fmt0(total.out)}</td><td class="num">${fmt0(total.inn - total.out)}</td><td class="num">${total.n.toLocaleString()}</td><td class="num">${total.todo || ''}</td>${accounts.map(() => '<td></td>').join('')}</tr></tfoot>
    </table></div>
    <p class="hint">Click a month to see its transactions. An account is “missing” a month when it has statements before and after it.</p></div>`;
  $('#mmyear', el)?.addEventListener('change', e => renderMonths(el, { data, kinds, year: e.target.value, open }));
  $$('tr.has', el).forEach(tr => {
    tr.onclick = () => open(tr.dataset.m);
    tr.onkeydown = e => { if (e.key === 'Enter') open(tr.dataset.m); };
  });
}

// The same grid for files about to be imported: which months each account covers.
export function uploadGrid(files) {
  const rows = files.filter(f => !f.error).flatMap(f => f.rows.map(r => ({ date: r.date, account: f.account, amount: f.flip ? -r.amount : r.amount })))
    .filter(r => /^\d{4}-\d{2}/.test(r.date || ''));
  if (!rows.length) return '';
  const acc = coverage(rows);
  const all = rows.map(r => ym(r.date)).sort();
  const months = monthsBetween(all[0], all[all.length - 1]);
  if (months.length > 60) return '';
  const accounts = Object.keys(acc).sort();
  const gaps = accounts.flatMap(a => months.filter(m => !acc[a].months[m] && m > acc[a].first && m < acc[a].last).map(m => `${esc(a)} ${short(m)}`));
  const out = rows.filter(r => r.amount < 0).reduce((s, r) => s - r.amount, 0), inn = rows.filter(r => r.amount > 0).reduce((s, r) => s + r.amount, 0);
  return `<div class="cover">
    <p><b>${rows.length.toLocaleString()} transactions from ${short(months[0])} to ${short(months[months.length - 1])}</b>, ${accounts.length} account${accounts.length === 1 ? '' : 's'}.
      ${fmt0(inn)} in, ${fmt0(out)} out. Ledger files each one in its own month.</p>
    ${gaps.length ? `<p class="warnline">No transactions for ${gaps.slice(0, 8).join(', ')}${gaps.length > 8 ? ` and ${gaps.length - 8} more` : ''}. If there's a statement for ${gaps.length === 1 ? 'that month' : 'those months'}, add it too.</p>` : ''}
    <div class="scroll"><table class="report grid">
      <thead><tr><th>Account</th>${months.map(m => `<th class="num">${MONTHS[+m.slice(5) - 1].slice(0, 3)}${m.endsWith('-01') || m === months[0] ? `<small>${m.slice(0, 4)}</small>` : ''}</th>`).join('')}</tr></thead>
      <tbody>${accounts.map(a => `<tr><th scope="row">${esc(a)}</th>${months.map(m => { const n = acc[a].months[m]; return `<td class="num">${n ? n : m > acc[a].first && m < acc[a].last ? '<span class="miss">0</span>' : '<span class="hint">–</span>'}</td>`; }).join('')}</tr>`).join('')}</tbody>
    </table></div>
    <p class="hint">Number of transactions per month. Already-imported transactions are skipped, so dropping a file twice is safe.</p>
  </div>`;
}

// "Could this be a write-off?" for one transaction, with Claude for a second opinion.
const SHOW = new Set(['yes', 'half', 'part', 'no', 'maybe', 'personal', 'sort']);
export const badge = t => t.wo && SHOW.has(t.wo.k) ? `<button class="wo wo-${t.wo.k}" data-wo title="${esc(t.wo.why)}">${esc(t.wo.label)}</button>` : '';

export function explain(t, { ai, reload }) {
  const open = ['maybe', 'personal'].includes(t.wo.k);
  const decidable = open || t.wo.by || ['yes', 'half', 'no', 'part'].includes(t.wo.k);
  const el = dialog(`<h2>Is this a write-off?</h2>
    <p><span class="wo wo-${t.wo.k}" id="wolabel">${esc(t.wo.label)}</span></p>
    <p id="wowhy">${esc(t.wo.why)}</p>
    <p class="hint">${esc(t.date)} · ${esc(t.description)} · ${fmt(t.amount)} · filed as ${esc(t.category)}</p>
    ${decidable && t.amount < 0 ? `<div class="askc">
      ${ai && !t.wo.by ? `<button class="btn${open ? ' primary' : ''}" id="askc">Let Claude decide</button>` : ''}
      <div class="decidebtns"><span class="hint">${open ? 'Or decide yourself:' : 'Change it:'}</span>
        <button class="btn sm" data-k="yes">Write-off</button><button class="btn sm" data-k="half">50%</button><button class="btn sm" data-k="no">Not a write-off</button>
        ${t.wo.by ? '<button class="btn sm ghost" data-k="clear">Undo decision</button>' : ''}</div></div>` : ''}
    <div class="actions"><button class="btn ghost" data-close>Close</button></div>`);
  const done = async () => { await reload?.(); };
  $('#askc', el)?.addEventListener('click', async e => {
    e.target.disabled = true; e.target.textContent = 'Claude is deciding…';
    try {
      const r = await api(B('/ai/writeoff'), { json: { id: t.id } });
      $('#wolabel', el).className = `wo wo-${r.wo.k}`; $('#wolabel', el).textContent = r.wo.label; $('#wowhy', el).textContent = r.wo.why;
      e.target.remove(); await done();
    } catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = 'Let Claude decide'; }
  });
  $$('[data-k]', el).forEach(b => b.onclick = async () => {
    try { await api(B(`/transactions/${encodeURIComponent(t.id)}/writeoff`), { json: { k: b.dataset.k } }); closeDialog(); toast(b.dataset.k === 'clear' ? 'Decision undone.' : 'Saved.'); await done(); }
    catch (err) { toast(err.message); }
  });
}
