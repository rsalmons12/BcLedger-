// Year-end: each year goes In progress → Almost finished → Completed, then the package
// for the accountant downloads and the year can be closed. Claude can finish the year:
// sort what's left and decide every write-off question.
import { $, $$, esc, fmt, api, B, can, toast, dialog, closeDialog } from './lib.js';

export const STAGES = {
  empty: { label: 'No transactions yet', short: 'Empty' },
  progress: { label: 'In progress', short: 'In progress' },
  almost: { label: 'Almost finished', short: 'Almost finished' },
  completed: { label: 'Completed', short: 'Completed' },
  closed: { label: 'Completed and closed', short: 'Closed' },
};
let current = null; // the year shown

// The year the tab label talks about: the newest year that's over and not closed, else this year.
export function headline(years) {
  const now = String(new Date().getFullYear());
  return years.find(y => y.over && !y.closed) || years.find(y => y.year === now) || years[0];
}

// Marker on the tab itself, e.g. "Year-end · 2025 almost finished".
export async function updateTab() {
  const tab = $('#yetab');
  if (!tab) return;
  try {
    const r = await api(B('/yearend'));
    const y = headline(r.years);
    const cpaTab = $('#cpatab');
    if (cpaTab) cpaTab.innerHTML = y && y.left && y.stage !== 'closed' ? `CPA review <span class="stagepill progress" title="Things waiting on you for ${y.year}">to do</span>` : 'CPA review';
    tab.innerHTML = y ? `Year-end <span class="stagepill ${y.stage}">${y.year} ${STAGES[y.stage].short.toLowerCase()}${y.stage === 'progress' || y.stage === 'almost' ? ` ${y.percent}%` : ''}</span>` : 'Year-end';
  } catch { tab.textContent = 'Year-end'; }
}

export async function show(el, opts = {}) {
  updateTab();
  const r = await api(B('/yearend'));
  if (!r.years.length) {
    el.innerHTML = `<div class="viewhead"><h1>Year-end</h1></div><p class="hint">Upload statements on the Overview first. Each year shows up here with how close it is to done.</p>`;
    return;
  }
  if (!current || !r.years.some(y => y.year === current)) current = (headline(r.years) || r.years[0]).year;
  el.innerHTML = `
    <div class="viewhead"><h1>Year-end</h1></div>
    <div class="years">${r.years.map(y => `<button class="yearcard ${y.stage}${y.year === current ? ' on' : ''}" data-y="${y.year}">
      <span class="yy">${y.year}</span><span class="stagepill ${y.stage}">${STAGES[y.stage].short}</span>
      <span class="bar"><i style="width:${y.stage === 'completed' || y.stage === 'closed' ? 100 : y.percent}%"></i></span>
      <span class="sub">${y.stage === 'completed' || y.stage === 'closed' ? 'Package ready' : y.left ? `${y.left.toLocaleString()} left` : y.over ? 'Ready' : 'Up to date'}</span>
    </button>`).join('')}</div>
    <div id="yeDetail"></div>`;
  $$('.yearcard', el).forEach(b => b.onclick = () => { current = b.dataset.y; show(el, opts); });
  await detail($('#yeDetail', el), current, r.ai, () => show(el, opts), opts);
}

async function detail(box, year, ai, refresh, opts) {
  const [r, wo] = await Promise.all([api(B(`/reports/year-end?year=${year}`)), api(B(`/reports/writeoffs?year=${year}`))]);
  const stage = r.closed ? 'closed' : r.stage;
  const steps = ['progress', 'almost', 'completed'];
  const at = stage === 'closed' ? 3 : Math.max(0, steps.indexOf(stage));
  const edit = can('write');
  const open = wo.check.filter(t => ['maybe', 'personal'].includes(t.wo.k));
  const claudeCan = r.claudeCan;
  const message = {
    empty: `There are no transactions in ${year} yet.`,
    progress: `${year} is ${r.percent}% done. ${r.left.toLocaleString()} item${r.left === 1 ? '' : 's'} still need${r.left === 1 ? 's' : ''} sorting or a write-off decision.`,
    almost: r.ready && !r.over ? `Everything in ${year} so far is sorted and decided. It finishes when the year ends.`
      : `You're almost finished with ${year}: ${r.left ? `${r.left.toLocaleString()} item${r.left === 1 ? '' : 's'} left` : 'just the last checklist items below'}.`,
    completed: `${year} is completed. Download the package and send it to your accountant to file.`,
    closed: `${year} is completed and closed. The package is ready to download any time.`,
  }[stage];
  box.innerHTML = `
    <div class="panel yehead ${stage}">
      <ol class="stepper" aria-label="Progress">${['In progress', 'Almost finished', 'Completed'].map((s, i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}"><span>${i < at ? '✓' : i + 1}</span>${s}</li>`).join('')}
        <li class="${stage === 'closed' ? 'now' : ''}"><span>${stage === 'closed' ? '✓' : 4}</span>Closed</li></ol>
      <h2>${esc(STAGES[stage].label)}</h2>
      <p class="big">${esc(message)}</p>
      <div class="bigbar" role="progressbar" aria-valuenow="${r.percent}" aria-valuemin="0" aria-valuemax="100"><i style="width:${stage === 'completed' || stage === 'closed' ? 100 : r.percent}%"></i></div>
      <p class="hint">${r.sorted.toLocaleString()} of ${r.total.toLocaleString()} transactions sorted · ${wo.decided.toLocaleString()} write-off decision${wo.decided === 1 ? '' : 's'} made${open.length ? ` · ${open.length} to decide` : ''}</p>
      <div class="yeactions">
        ${edit && ai && claudeCan > 0 && stage !== 'closed' ? `<button class="btn primary" id="finish">Have Claude finish ${year}</button>` : ''}
        <a class="btn ${stage === 'completed' || stage === 'closed' ? 'primary' : 'ghost'}" href="${B(`/reports/year-end?year=${year}&format=zip`)}" id="yezip">${stage === 'completed' || stage === 'closed' ? 'Download the package' : 'Download the package anyway'}</a>
        <a class="btn ghost" href="${B(`/reports/year-end?year=${year}&format=xlsx`)}">Excel only</a>
      </div>
      ${!ai && claudeCan > 0 && stage !== 'closed' ? '<p class="hint">Turn Claude on (ANTHROPIC_API_KEY on Render) and a "Have Claude finish" button sorts what\'s left and makes every write-off decision for you.</p>' : ''}
      <div id="closeline"></div>
    </div>
    <div class="panel">
      <div class="ph"><h2>What's left</h2></div>
      <ul class="checklist">${r.items.map(i => `<li class="${i.ok ? 'ok' : i.info ? 'info' : 'todo'}">
        <span class="mark" aria-hidden="true">${i.ok ? '✓' : i.info ? 'i' : '!'}</span>
        <div><b>${esc(i.title)}</b>${i.detail ? `<div class="sub">${esc(i.detail)}</div>` : ''}</div>
        ${!i.ok && i.link && i.link !== '#yearend' ? `<a href="${i.link}">${i.link === '#reports/1099' ? 'See list' : 'Fix'}</a>` : ''}</li>`).join('')}</ul>
    </div>
    ${wo.check.length ? `<div class="panel">
      <div class="ph"><h2>Write-off decisions</h2><span class="dl"><a class="btn ghost" href="${B(`/reports/writeoffs?year=${year}&format=xlsx`)}">Excel</a></span></div>
      <p class="hint">Expenses that weren't clearly a write-off. ${ai ? 'Claude decides them when it finishes the year, or one at a time here.' : 'Decide each one here.'} Every decision says who made it and why, and goes in the package.</p>
      <div class="scroll"><table class="report wolist">
        <thead><tr><th>Date</th><th>Description</th><th class="num">Amount</th><th>Filed as</th><th>Write-off?</th><th>Why</th>${edit && stage !== 'closed' ? '<th></th>' : ''}</tr></thead>
        <tbody>${wo.check.filter(t => t.wo.k !== 'sort').slice(0, 150).map(t => `<tr data-id="${esc(t.id)}"><td>${esc(t.date)}</td><td>${esc(t.payee || t.description)}</td><td class="num">${fmt(t.amount)}</td><td>${esc(t.category)}</td>
          <td><span class="wo wo-${t.wo.k}">${esc(t.wo.label)}</span></td><td class="why">${esc(t.wo.why)}</td>
          ${edit && stage !== 'closed' ? `<td class="decide"><select aria-label="Decide"><option value="">Change…</option><option value="yes">Write-off</option><option value="half">50% write-off</option><option value="no">Not a write-off</option>${t.wo.by ? '<option value="clear">Undo decision</option>' : ''}</select>${ai && !t.wo.by ? '<button class="notebtn" data-ask>Claude decide</button>' : ''}</td>` : ''}</tr>`).join('')}</tbody>
      </table></div></div>` : ''}`;

  $('#finish', box)?.addEventListener('click', async e => {
    e.target.disabled = true;
    e.target.textContent = `Claude is finishing ${year}… (this can take a minute or two)`;
    try {
      const x = await api(B('/yearend/finish'), { json: { year } });
      toast(`Claude sorted ${x.sorted.toLocaleString()} and decided ${x.decided.toLocaleString()} write-off question${x.decided === 1 ? '' : 's'}.${x.unnamedChecks ? ` ${x.unnamedChecks === 1 ? 'One bank check still needs' : `${x.unnamedChecks} bank checks still need`} the name of who ${x.unnamedChecks === 1 ? 'it was' : 'they were'} written to, on the Checks tab.` : ''} ${year} is now ${STAGES[x.stage].label.toLowerCase()}.`, [], 15000);
      await opts.reload?.(); updateTab(); refresh();
    } catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = `Have Claude finish ${year}`; }
  });
  $$('td.decide select', box).forEach(s => s.onchange = async () => {
    if (!s.value) return;
    try { await api(B(`/transactions/${encodeURIComponent(s.closest('tr').dataset.id)}/writeoff`), { json: { k: s.value } }); await opts.reload?.(); updateTab(); refresh(); }
    catch (err) { toast(err.message); s.value = ''; }
  });
  $$('[data-ask]', box).forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = 'Asking…';
    try { await api(B('/ai/writeoff'), { json: { id: b.closest('tr').dataset.id } }); await opts.reload?.(); updateTab(); refresh(); }
    catch (err) { toast(err.message); b.disabled = false; b.textContent = 'Claude decide'; }
  });
  closeLine($('#closeline', box), r, refresh);
}

// Closing the year locks it, so the numbers stay the ones that were filed.
function closeLine(box, r, refresh) {
  const edit = can('settings');
  if (r.closed) {
    box.innerHTML = `<p class="closed"><span class="state paid">Closed</span> Closed on ${new Date(r.closed.closed_at).toLocaleDateString()}${r.closed.closed_by ? ` by ${esc(r.closed.closed_by)}` : ''}.
      Nothing dated in ${r.year} or before can be added, taken out or recategorized.${edit ? ' <button class="btn sm ghost" id="reopen">Reopen</button>' : ''}</p>`;
    $('#reopen', box)?.addEventListener('click', () => {
      const d = dialog(`<h2>Reopen ${r.year}?</h2>
        <p>You'll be able to change ${r.year} again${r.closedThrough > `${r.year}-12-31` ? ', and the years after it' : ''}. If the return is already filed, a change means the books no longer match it.</p>
        <div class="actions"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="doreopen">Reopen ${r.year}</button></div>`);
      $('#doreopen', d).onclick = async () => { try { await api(B('/reopen'), { json: { year: r.year } }); closeDialog(); toast(`${r.year} is open again.`); updateTab(); refresh(); } catch (e) { toast(e.message); } };
    });
    return;
  }
  if (!r.over) { box.innerHTML = ''; return; }
  box.innerHTML = `<p class="closed hint">Once the package is sent, close ${r.year} so nothing in it changes by accident.${edit ? ` <button class="btn sm" id="close">Close ${r.year}</button>` : ''}</p>`;
  $('#close', box)?.addEventListener('click', () => {
    const d = dialog(`<h2>Close ${r.year}?</h2>
      <p>Nothing dated in ${r.year} or before can be added, taken out or recategorized after this, so the books stay the way they were filed. Notes and check clearing still work.
        Statements uploaded later skip ${r.year} lines. You can reopen it any time.</p>
      ${r.ready ? '' : '<p class="warnline">There are still things left on the list. You can close anyway.</p>'}
      <div class="actions"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="doclose">Close ${r.year}</button></div>`);
    $('#doclose', d).onclick = async () => { try { await api(B('/close'), { json: { year: r.year } }); closeDialog(); toast(`${r.year} is closed.`); updateTab(); refresh(); } catch (e) { toast(e.message); } };
  });
}
