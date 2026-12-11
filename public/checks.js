// Check register: write it down when you write the check.
import { $, $$, esc, fmt, niceDate, api, toast, can, B, today, dialog, closeDialog, catOptions, pickFile, SHEETS } from './lib.js';
import * as documents from './documents.js';
import * as contractors from './contractors.js';

let root, opts, show_ = 'all';

export async function show(el, o) {
  root = el; opts = o;
  const [reg, data] = await Promise.all([api(B('/checks')), opts.data() ? Promise.resolve(opts.data()) : api(B('/data'))]);
  const cats = data.categories;
  const list = reg.checks.filter(c => show_ === 'all' || (show_ === 'open' ? !c.cleared_on && !c.voided : show_ === 'cleared' ? c.cleared_on : c.voided));
  const status = c => c.voided ? '<span class="state void">Void</span>' : c.cleared_on ? `<span class="state paid">Cleared</span><span class="meta">${niceDate(c.cleared_on)}</span>` : '<span class="state sent">Outstanding</span>';
  el.innerHTML = `
    <div class="viewhead"><h1>Checks</h1><div class="headbtns"><button class="btn ghost" id="ckcrew">${data.contractors?.length ? `Your contractors (${data.contractors.length})` : 'Add your contractors'}</button>${can('write') ? '<button class="btn ghost" id="ckupload">Upload checks from a spreadsheet</button>' : ''}</div></div>
    ${can('write') ? `<form class="panel checkform" id="ckform">
      <div class="ph"><h2>Write a check</h2><span class="hint">Key it in when you write it. It counts in your reports right away, and clears itself when the bank statement shows it.</span></div>
      <div class="ckgrid">
        <label class="field">Check #<input id="ckno" required inputmode="numeric" value="${esc(reg.nextNumber)}" autocomplete="off"></label>
        <label class="field">Date<input type="date" id="ckdate" required value="${today()}"></label>
        <label class="field ckpayee">Pay to the order of<input id="ckpayee" required list="payees" autocomplete="off" placeholder="Who is it made out to?"></label>
        <label class="field">Amount<input type="number" id="ckamt" required min="0.01" step="0.01" placeholder="0.00"></label>
        <label class="field">Category<select id="ckcat">${catOptions(cats.filter(c => c.kind !== 'income'), '', 'Let Ledger pick')}</select><span class="hint" id="ckguess"></span></label>
        <label class="field ckmemo">Memo<input id="ckmemo" placeholder="What it's for"></label>
        <label class="field">Bank account<input id="ckacct" list="ckaccts" value="${esc(reg.accounts[0] || 'Checking')}"></label>
      </div>
      <datalist id="payees">${[...new Set([...(data.contractors || []).map(c => c.name), ...reg.checks.map(c => c.payee)])].map(p => `<option value="${esc(p)}">`).join('')}</datalist>
      <datalist id="ckaccts">${reg.accounts.map(a => `<option value="${esc(a)}">`).join('')}</datalist>
      <p class="err" id="ckerr" role="alert"></p>
      <div><button class="btn primary">Save check</button></div>
    </form>` : ''}
    <div class="kpis">
      <div class="kpi out"><div class="l">Outstanding</div><div class="v">${fmt(reg.outstanding.total)}</div><span class="d">${reg.outstanding.count} check${reg.outstanding.count === 1 ? '' : 's'} not on a statement yet</span></div>
      <div class="kpi"><div class="l">Written this year</div><div class="v">${fmt(0 - reg.checks.filter(c => !c.voided && c.date.startsWith(String(new Date().getFullYear()))).reduce((s, c) => s + c.amount, 0))}</div></div>
      <div class="kpi"><div class="l">On statements, not keyed in</div><div class="v">${reg.unentered.length}</div><span class="d">${reg.unentered.length ? 'Add who they were to, below' : 'All accounted for'}</span></div>
    </div>
    ${reg.unentered.length ? `<div class="panel matchpanel"><div class="ph"><h2>Checks the bank paid that aren't in the register</h2><span class="hint">Fill in who each one was to and it's filed properly.</span></div>
      <ul class="list">${reg.unentered.map(t => `<li><span><b>Check #${esc(t.check_no)}</b> · ${fmt(-t.amount)} · ${niceDate(t.date)}<span class="sub">${esc(t.account)} · now filed as ${esc(t.category)}</span></span>
        ${can('write') ? `<button class="btn" data-fill="${esc(t.id)}">Fill in</button>` : ''}</li>`).join('')}</ul></div>` : ''}
    <div class="toolbar"><select id="ckshow" aria-label="Show">
      <option value="all">All checks</option><option value="open">Outstanding</option><option value="cleared">Cleared</option><option value="void">Void</option></select>
      <span class="dl"><a class="btn ghost" id="ckxlsx">Excel</a><a class="btn ghost" id="ckcsv">CSV</a></span></div>
    <div class="scroll"><table class="tx checks">
      <thead><tr><th>#</th><th>Date</th><th>Pay to</th><th>Category</th><th>Status</th><th class="num">Amount</th><th></th></tr></thead>
      <tbody>${list.map(c => `<tr data-id="${esc(c.id)}" class="${c.voided ? 'voided' : ''}">
        <td><b>${esc(c.check_no)}</b></td><td class="dt">${niceDate(c.date)}</td>
        <td class="desc">${esc(c.payee)}${c.note ? `<span class="note">${esc(c.note)}</span>` : ''}<span class="meta">${esc(c.account)}${c.entered_by ? ' · keyed by ' + esc(c.entered_by) : ''}</span></td>
        <td>${esc(c.category)}</td><td>${status(c)}</td><td class="num amt">${fmt(-c.amount)}</td>
        <td class="acts">${can('write') && !c.voided ? `<button class="notebtn" data-edit>Edit</button><button class="notebtn" data-img>${c.files ? `${c.files} image${c.files === 1 ? '' : 's'}` : 'Attach image'}</button>${c.cleared_on ? '' : '<button class="notebtn danger" data-void>Void</button>'}` : ''}
          ${can('write') && c.voided ? '<button class="notebtn" data-unvoid>Un-void</button>' : ''}</td></tr>`).join('')
        || '<tr><td colspan="7" class="hint pad">No checks yet.</td></tr>'}</tbody></table></div>`;

  $('#ckshow', el).value = show_;
  $('#ckshow', el).onchange = e => { show_ = e.target.value; show(el, opts); };
  $('#ckcsv', el).href = B('/checks/export.csv');
  $('#ckxlsx', el).href = B('/checks/export.xlsx');
  $('#ckupload', el)?.addEventListener('click', () => uploadSheet(reg));
  $('#ckcrew', el)?.addEventListener('click', () => contractors.open(data, () => show(root, opts)));

  const form = $('#ckform', el);
  if (form) {
    let t;
    const guess = () => {
      clearTimeout(t);
      const p = $('#ckpayee', el).value.trim();
      if (!p || $('#ckcat', el).value) { $('#ckguess', el).textContent = ''; return; }
      t = setTimeout(async () => {
        const ask = d => api(B(`/suggest-category?amount=-1&description=${encodeURIComponent(d)}`)).catch(() => null);
        const memo = $('#ckmemo', el).value.trim();
        let g = await ask(p);
        if (g?.category === 'Uncategorized' && memo) g = await ask(`${p} ${memo}`);
        $('#ckguess', el).textContent = g && g.category !== 'Uncategorized' ? `Will be filed as ${g.category}` : 'Pick a category, or it goes to Uncategorized';
      }, 250);
    };
    $('#ckpayee', el).oninput = () => {
      const c = contractors.find(data.contractors, $('#ckpayee', el).value);
      if (c?.category && [...$('#ckcat', el).options].some(o => o.value === c.category)) $('#ckcat', el).value = c.category;
      guess();
    };
    $('#ckmemo', el).oninput = guess;
    $('#ckcat', el).onchange = guess;
    form.onsubmit = async e => {
      e.preventDefault();
      const btn = $('button.primary', form); btn.disabled = true;
      try {
        const r = await api(B('/checks'), { json: checkBody(el) });
        await opts.reload();
        await show(el, opts);
        toast(r.matched ? `Check saved and matched to the bank statement (cleared ${niceDate(r.cleared_on)}). Filed as ${r.category}.` : `Check saved and filed as ${r.category}.`);
        $('#ckpayee', root)?.focus();
      } catch (err) { $('#ckerr', el).textContent = err.message; btn.disabled = false; }
    };
  }

  const byId = id => reg.checks.find(c => c.id === id);
  $$('[data-edit]', el).forEach(b => b.onclick = () => edit(byId(b.closest('tr').dataset.id), cats));
  $$('[data-img]', el).forEach(b => b.onclick = () => {
    const c = byId(b.closest('tr').dataset.id);
    const t = { id: c.id, date: c.date, description: c.description, amount: c.amount };
    c.files ? documents.showForTransaction(t, () => show(el, opts)) : documents.pickFor(t, () => show(el, opts));
  });
  $$('[data-void]', el).forEach(b => b.onclick = async () => {
    const c = byId(b.closest('tr').dataset.id);
    if (!confirm(`Void check #${c.check_no} to ${c.payee}? It stays in the register but stops counting.`)) return;
    try { await api(B(`/checks/${c.id}/void`), { json: {} }); await opts.reload(); await show(el, opts); toast(`Check #${c.check_no} voided.`); } catch (e) { toast(e.message); }
  });
  $$('[data-unvoid]', el).forEach(b => b.onclick = async () => {
    await api(B(`/checks/${b.closest('tr').dataset.id}/void`), { json: { voided: false } }); await opts.reload(); await show(el, opts);
  });
  $$('[data-fill]', el).forEach(b => b.onclick = () => {
    const t = reg.unentered.find(x => x.id === b.dataset.fill);
    if (!form) return;
    $('#ckno', el).value = t.check_no; $('#ckdate', el).value = t.date; $('#ckamt', el).value = (-t.amount).toFixed(2); $('#ckacct', el).value = t.account;
    $('#ckpayee', el).value = ''; $('#ckpayee', el).focus();
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

const checkBody = (el, p = '') => ({
  check_no: $(`#${p}ckno`, el).value, date: $(`#${p}ckdate`, el).value, payee: $(`#${p}ckpayee`, el).value, amount: Number($(`#${p}ckamt`, el).value),
  category: $(`#${p}ckcat`, el).value, memo: $(`#${p}ckmemo`, el).value, account: $(`#${p}ckacct`, el).value,
});

function edit(c, cats) {
  const el = dialog(`<h2>Check #${esc(c.check_no)}</h2>
    ${c.cleared_on ? `<p class="hint">The bank paid this on ${niceDate(c.cleared_on)}, so the amount and date come from the statement.</p>` : ''}
    <form class="dlgform" id="eckform"><div class="grid2">
      <label class="field">Check #<input id="eckno" required value="${esc(c.check_no)}"></label>
      <label class="field">Date<input type="date" id="eckdate" required value="${esc(c.date)}" ${c.cleared_on ? 'disabled' : ''}></label></div>
      <label class="field">Pay to the order of<input id="eckpayee" required value="${esc(c.payee)}"></label>
      <div class="grid2"><label class="field">Amount<input type="number" step="0.01" id="eckamt" required value="${(-c.amount).toFixed(2)}" ${c.cleared_on ? 'disabled' : ''}></label>
      <label class="field">Category<select id="eckcat">${catOptions(cats, c.category)}</select></label></div>
      <label class="field">Memo<input id="eckmemo" value="${esc(c.note)}"></label>
      <label class="field">Bank account<input id="eckacct" value="${esc(c.account)}"></label>
      <p class="err" id="eckerr" role="alert"></p>
      <div class="dlgfoot"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`);
  $('#eckform', el).onsubmit = async e => {
    e.preventDefault();
    try { await api(B(`/checks/${c.id}`), { method: 'PATCH', json: checkBody(el, 'e') }); closeDialog(); await opts.reload(); await show(root, opts); toast('Check updated.'); }
    catch (err) { $('#eckerr', el).textContent = err.message; }
  };
}

async function uploadSheet(reg) {
  const file = await pickFile(SHEETS);
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  let pv;
  try { pv = await api(B('/checks/preview'), { method: 'POST', body: fd }); } catch (e) { return toast(e.message); }
  const good = pv.rows.filter(r => !r.problem);
  const el = dialog(`<h2>Upload checks from ${esc(file.name)}</h2>
    <p class="hint">Found columns: ${Object.entries(pv.columns).map(([k, v]) => `<b>${esc(v)}</b> as ${k.replace('_', ' ')}`).join(', ')}.
      Checks already in the register are skipped. Checks the bank already paid are matched to the statement.</p>
    <div class="importlist"><table><thead><tr><th>#</th><th>Date</th><th>Pay to</th><th class="num">Amount</th><th>Category</th><th></th></tr></thead>
      <tbody>${pv.rows.map(r => `<tr class="${r.problem ? 'bad' : ''}"><td>${esc(r.check_no)}</td><td>${esc(r.date)}</td><td>${esc(r.payee)}${r.memo ? `<span class="hint"> · ${esc(r.memo)}</span>` : ''}</td>
        <td class="num">${fmt(r.amount)}</td><td>${r.matchedCategory ? esc(r.matchedCategory) : r.category ? `<span class="hint">${esc(r.category)} → Ledger picks</span>` : '<span class="hint">Ledger picks</span>'}</td><td>${r.problem ? esc(r.problem) : ''}</td></tr>`).join('')}</tbody></table></div>
    ${pv.rows.length - good.length ? `<p class="err">${pv.rows.length - good.length} row(s) can't be imported and will be skipped. Fix them in the file and upload again if needed.</p>` : ''}
    <label class="field">Bank account (where the file doesn't say)<input id="upacct" value="${esc(reg.accounts[0] || 'Checking')}"></label>
    <div class="dlgfoot"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="upgo" ${good.length ? '' : 'disabled'}>Import ${good.length} check${good.length === 1 ? '' : 's'}</button></div>`, { wide: true });
  $('#upgo', el).onclick = async () => {
    $('#upgo', el).disabled = true;
    try {
      const r = await api(B('/checks/import'), { json: { rows: good, account: $('#upacct', el).value } });
      closeDialog();
      await opts.reload(); await show(root, opts);
      toast(`Added ${r.added} check${r.added === 1 ? '' : 's'}${r.matched ? `, matched ${r.matched} the bank already paid` : ''}${r.duplicates.length ? `, skipped ${r.duplicates.length} already in the register` : ''}${r.failed.length ? `, ${r.failed.length} couldn't be read` : ''}.`);
    } catch (e) { toast(e.message); $('#upgo', el).disabled = false; }
  };
}
