// Invoices: list, editor, client link, payments and deposit matching.
import { $, $$, esc, fmt, niceDate, api, toast, can, B, today, dialog, closeDialog, pickFile, SHEETS } from './lib.js';

const STATE = { draft: 'Draft', sent: 'Sent', partial: 'Partly paid', overdue: 'Overdue', paid: 'Paid', void: 'Void' };
let root, opts, cache = { invoices: [], customers: [] };

export async function show(el, o) {
  root = el; opts = o;
  const [list, customers, matches] = await Promise.all([api(B('/invoices')), api(B('/customers')), api(B('/invoices-matches'))]);
  cache = { invoices: list.invoices, customers: customers.customers };
  const t = list.totals;
  root.innerHTML = `
    <div class="viewhead"><h1>Invoices</h1><div class="headbtns">
      ${can('write') ? '<button class="btn ghost" id="upcust">Upload customers</button><button class="btn ghost" id="upinv">Upload past invoices</button><button class="btn primary" id="newinv">New invoice</button>' : ''}
      <a class="btn ghost" href="${B('/invoices/export.xlsx')}">Excel</a><a class="btn ghost" href="${B('/invoices/export.csv')}">CSV</a></div></div>
    <div class="kpis">
      <div class="kpi"><div class="l">Outstanding</div><div class="v">${fmt(t.outstanding)}</div></div>
      <div class="kpi out"><div class="l">Overdue</div><div class="v">${fmt(t.overdue)}</div></div>
      <div class="kpi"><div class="l">Paid this year</div><div class="v">${fmt(t.paidThisYear)}</div></div>
    </div>
    ${matches.matches.length && can('write') ? `<div class="panel matchpanel"><div class="ph"><h2>Looks paid</h2><span class="hint">These bank deposits match an open invoice exactly.</span></div>
      <ul class="list">${matches.matches.map((m, i) => `<li><span><b>Invoice ${esc(m.invoice.number)}</b> · ${esc(m.invoice.customer_name)} · ${fmt(m.invoice.balance)}
        <span class="sub">Deposit on ${niceDate(m.deposit.date)}: ${esc(m.deposit.description)} (${esc(m.deposit.account)})</span></span>
        <button class="btn" data-match="${i}">Record payment</button></li>`).join('')}</ul></div>` : ''}
    <div class="scroll"><table class="tx inv">
      <thead><tr><th>Number</th><th>Customer</th><th>Issued</th><th>Due</th><th>Status</th><th class="num">Total</th><th class="num">Balance</th></tr></thead>
      <tbody>${list.invoices.map(i => `<tr data-id="${i.id}" class="clickrow">
        <td><b>${esc(i.number)}</b></td><td>${esc(i.customer_name)}</td><td class="dt">${niceDate(i.issue_date)}</td><td class="dt">${niceDate(i.due_date)}</td>
        <td><span class="state ${i.state}">${STATE[i.state]}</span></td><td class="num">${fmt(i.total)}</td><td class="num amt">${fmt(i.balance)}</td></tr>`).join('')
        || `<tr><td colspan="7" class="hint pad">No invoices yet.${can('write') ? ' Click “New invoice” to bill a customer. You get a link to send them, and Ledger spots their payment when it hits your bank.' : ''}</td></tr>`}</tbody>
    </table></div>`;
  $('#newinv', root)?.addEventListener('click', () => editor(null));
  $('#upcust', root)?.addEventListener('click', () => uploadSheet('customers'));
  $('#upinv', root)?.addEventListener('click', () => uploadSheet('invoices'));
  $$('tr[data-id]', root).forEach(tr => tr.onclick = () => editor(Number(tr.dataset.id)));
  $$('[data-match]', root).forEach(b => b.onclick = async () => {
    const m = matches.matches[+b.dataset.match];
    b.disabled = true;
    try {
      await api(B(`/invoices/${m.invoice.id}/payments`), { json: { amount: m.invoice.balance, date: m.deposit.date, method: 'Bank deposit', transaction_id: m.deposit.id } });
      toast(`Invoice ${m.invoice.number} marked paid, and the deposit filed as income.`);
      await opts.reload(); await show(root, opts);
    } catch (e) { toast(e.message); b.disabled = false; }
  });
}

async function editor(id) {
  const inv = id ? (await api(B(`/invoices/${id}`))).invoice : {
    number: '', customer_name: '', issue_date: today(), due_date: '', notes: '', status: 'draft', state: 'draft',
    lines: [{ description: '', quantity: 1, unit_price: 0 }], payments: [], total: 0, paid: 0, balance: 0,
  };
  const ro = !can('write') || inv.status === 'void';
  const link = inv.share_token ? `${location.origin}/i/${inv.share_token}` : '';
  const el = dialog(`
    <div class="ph"><h2>${id ? `Invoice ${esc(inv.number)}` : 'New invoice'}</h2>${id ? `<span class="state ${inv.state}">${STATE[inv.state]}</span>` : ''}</div>
    <form id="invform" class="dlgform">
      <div class="grid3">
        <label class="field">Customer<input id="icust" list="custlist" required value="${esc(inv.customer_name)}" placeholder="Name" ${ro ? 'disabled' : ''}></label>
        <label class="field">Issued<input type="date" id="iissue" value="${esc(inv.issue_date)}" ${ro ? 'disabled' : ''}></label>
        <label class="field">Due<input type="date" id="idue" value="${esc(inv.due_date)}" placeholder="30 days" ${ro ? 'disabled' : ''}></label>
      </div>
      ${!id ? '<label class="field">Customer email (optional)<input id="icemail" type="email"></label>' : ''}
      <datalist id="custlist">${cache.customers.map(c => `<option value="${esc(c.name)}">`).join('')}</datalist>
      <table class="lines"><thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th><th></th></tr></thead><tbody id="ilines"></tbody>
        <tfoot><tr><td colspan="3">${ro ? '' : '<button type="button" class="btn ghost" id="iaddline">Add line</button>'}</td><td class="num"><b id="itotal"></b></td><td></td></tr></tfoot></table>
      <label class="field">Notes for the customer<textarea id="inotes" rows="2" ${ro ? 'disabled' : ''} placeholder="Payment instructions, thanks, etc.">${esc(inv.notes)}</textarea></label>
      ${id && inv.payments.length ? `<div><h3>Payments</h3><ul class="list">${inv.payments.map(p => `<li><span>${fmt(p.amount)} on ${niceDate(p.date)}${p.method ? ' · ' + esc(p.method) : ''}${p.transaction_id ? ' <span class="sub">linked to a bank deposit</span>' : ''}</span>${ro ? '' : `<button type="button" class="x" data-pay="${p.id}">Remove</button>`}</li>`).join('')}</ul></div>` : ''}
      ${link ? `<div class="sharebox"><label class="field">Link for your customer<input readonly id="ilink" value="${esc(link)}"></label><button type="button" class="btn ghost" id="icopy">Copy</button><a class="btn ghost" href="${esc(link)}" target="_blank" rel="noopener">Open / print</a></div>` : ''}
      <p class="err" id="ierr" role="alert"></p>
      <div class="dlgfoot wrap">
        ${id && !ro && inv.state !== 'paid' ? '<button type="button" class="btn ghost" id="ipay">Record payment</button>' : ''}
        ${id && !ro ? `<button type="button" class="btn ghost danger" id="${inv.payments.length ? 'ivoid' : 'idel'}">${inv.payments.length ? 'Void' : 'Delete'}</button>` : ''}
        <span class="grow"></span>
        <button type="button" class="btn ghost" data-close>Close</button>
        ${ro ? '' : `<button class="btn" value="save">${id ? 'Save' : 'Save draft'}</button>${inv.status === 'draft' ? '<button class="btn primary" value="send">Save &amp; mark sent</button>' : ''}`}
      </div>
    </form>`, { wide: true });

  const lines = inv.lines.map(l => ({ ...l }));
  const drawLines = () => {
    $('#ilines', el).innerHTML = lines.map((l, i) => `<tr data-i="${i}">
      <td><input class="ld" value="${esc(l.description)}" aria-label="Description" ${ro ? 'disabled' : ''}></td>
      <td class="num"><input class="lq" type="number" step="any" value="${l.quantity}" aria-label="Quantity" ${ro ? 'disabled' : ''}></td>
      <td class="num"><input class="lp" type="number" step="0.01" value="${l.unit_price}" aria-label="Price" ${ro ? 'disabled' : ''}></td>
      <td class="num lam">${fmt(l.quantity * l.unit_price)}</td>
      <td>${ro ? '' : `<button type="button" class="x" aria-label="Remove line">×</button>`}</td></tr>`).join('');
    total();
  };
  const total = () => { $('#itotal', el).textContent = fmt(lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unit_price) || 0), 0)); };
  drawLines();
  $('#ilines', el).addEventListener('input', e => {
    const tr = e.target.closest('tr'), l = lines[+tr.dataset.i];
    if (e.target.classList.contains('ld')) l.description = e.target.value;
    if (e.target.classList.contains('lq')) l.quantity = Number(e.target.value) || 0;
    if (e.target.classList.contains('lp')) l.unit_price = Number(e.target.value) || 0;
    $('.lam', tr).textContent = fmt(l.quantity * l.unit_price);
    total();
  });
  $('#ilines', el).addEventListener('click', e => { if (e.target.classList.contains('x')) { lines.splice(+e.target.closest('tr').dataset.i, 1); drawLines(); } });
  $('#iaddline', el)?.addEventListener('click', () => { lines.push({ description: '', quantity: 1, unit_price: 0 }); drawLines(); $$('.ld', el).pop().focus(); });
  $('#icopy', el)?.addEventListener('click', async () => { await navigator.clipboard.writeText(link).catch(() => $('#ilink', el).select()); toast('Link copied. Paste it into an email or text to your customer.'); });

  const done = async msg => { closeDialog(); if (msg) toast(msg); await show(root, opts); };
  $('#invform', el).onsubmit = async e => {
    e.preventDefault();
    const send = e.submitter?.value === 'send';
    const body = { customer_name: $('#icust', el).value, issue_date: $('#iissue', el).value, due_date: $('#idue', el).value, notes: $('#inotes', el).value, lines,
      customer_email: $('#icemail', el)?.value };
    try {
      const r = id ? await api(B(`/invoices/${id}`), { method: 'PATCH', json: body }) : await api(B('/invoices'), { json: body });
      const newId = id || r.id;
      if (send) await api(B(`/invoices/${newId}/status`), { json: { status: 'sent' } });
      closeDialog();
      await show(root, opts);
      editor(newId);
      toast(send ? 'Saved and marked sent. Copy the link below and send it to your customer.' : 'Saved.');
    } catch (err) { $('#ierr', el).textContent = err.message; }
  };
  $('#idel', el)?.addEventListener('click', async () => { if (!confirm('Delete this invoice?')) return; await api(B(`/invoices/${id}`), { method: 'DELETE' }); done('Invoice deleted.'); });
  $('#ivoid', el)?.addEventListener('click', async () => { if (!confirm('Void this invoice? It stays on record but no longer counts as owed.')) return; await api(B(`/invoices/${id}/status`), { json: { status: 'void' } }); done('Invoice voided.'); });
  $$('[data-pay]', el).forEach(b => b.onclick = async () => { await api(B(`/invoices/${id}/payments/${b.dataset.pay}`), { method: 'DELETE' }); closeDialog(); editor(id); show(root, opts); });
  $('#ipay', el)?.addEventListener('click', () => payment(inv));
}

function payment(inv) {
  const deposits = (opts.data()?.transactions || []).filter(t => t.amount > 0 && t.date >= inv.issue_date).slice(0, 200);
  const el = dialog(`<h2>Record payment for ${esc(inv.number)}</h2>
    <form id="payform" class="dlgform">
      <div class="grid3">
        <label class="field">Amount<input type="number" step="0.01" id="pamt" value="${inv.balance}" required></label>
        <label class="field">Date<input type="date" id="pdate" value="${today()}" required></label>
        <label class="field">Method<select id="pmeth"><option>Bank deposit</option><option>Check</option><option>Cash</option><option>Card</option><option>Zelle / Venmo</option><option>Other</option></select></label>
      </div>
      <label class="field">Bank deposit it matches (optional)<select id="ptx"><option value="">Not on a statement yet</option>
        ${deposits.map(t => `<option value="${esc(t.id)}" ${Math.abs(t.amount - inv.balance) < 0.005 ? 'selected' : ''}>${niceDate(t.date)} · ${fmt(t.amount)} · ${esc(t.description.slice(0, 50))}</option>`).join('')}</select></label>
      <p class="hint">Linking the deposit files it as income, so it isn't counted twice.</p>
      <p class="err" id="perr" role="alert"></p>
      <div class="dlgfoot"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary">Record</button></div>
    </form>`);
  $('#ptx', el).onchange = e => { const t = deposits.find(d => d.id === e.target.value); if (t) { $('#pamt', el).value = t.amount; $('#pdate', el).value = t.date; } };
  $('#ptx', el).dispatchEvent(new Event('change'));
  $('#payform', el).onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api(B(`/invoices/${inv.id}/payments`), { json: { amount: Number($('#pamt', el).value), date: $('#pdate', el).value, method: $('#pmeth', el).value, transaction_id: $('#ptx', el).value || null } });
      closeDialog();
      toast(r.invoice.state === 'paid' ? `Invoice ${inv.number} is paid in full.` : `Payment recorded. ${fmt(r.invoice.balance)} still due.`);
      await opts.reload(); await show(root, opts);
    } catch (err) { $('#perr', el).textContent = err.message; }
  };
}

// Customers or past invoices from a spreadsheet: preview first, then import.
async function uploadSheet(kind) {
  const file = await pickFile(SHEETS);
  if (!file) return;
  const send = async dry => {
    const fd = new FormData();
    fd.append('file', file);
    if (dry) fd.append('dryRun', '1');
    return api(B(`/${kind}/import`), { method: 'POST', body: fd });
  };
  let pv;
  try { pv = await send(true); } catch (e) { return toast(e.message); }
  const cols = Object.entries(pv.columns).map(([k, v]) => `<b>${esc(v)}</b> as ${k}`).join(', ');
  const table = kind === 'customers'
    ? `<thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Address</th><th></th></tr></thead><tbody>${pv.customers.map(c => `<tr class="${c.exists ? 'dup' : ''}">
        <td>${esc(c.name)}</td><td>${esc(c.email)}</td><td>${esc(c.phone)}</td><td>${esc(c.address).replace(/\n/g, ', ')}</td><td>${c.exists ? 'Already here: fills in blanks' : ''}</td></tr>`).join('')}</tbody>`
    : `<thead><tr><th>#</th><th>Customer</th><th>Issued</th><th>Due</th><th class="num">Total</th><th class="num">Paid</th><th></th></tr></thead><tbody>${pv.invoices.map(i => `<tr class="${i.exists ? 'dup' : ''}">
        <td>${esc(i.number || 'new #')}</td><td>${esc(i.customer)}</td><td>${niceDate(i.issue_date)}</td><td>${niceDate(i.due_date)}</td><td class="num">${fmt(i.total)}</td><td class="num">${fmt(i.paidAmount)}</td>
        <td>${i.exists ? 'Already here: skipped' : i.status === 'void' ? 'Void' : i.lines.length > 1 ? `${i.lines.length} lines` : ''}</td></tr>`).join('')}</tbody>`;
  const n = kind === 'customers' ? pv.total : pv.new;
  const el = dialog(`<h2>Upload ${kind === 'customers' ? 'customers' : 'past invoices'} from ${esc(file.name)}</h2>
    <p class="hint">Found columns: ${cols}.${kind === 'invoices' ? ' Rows with the same invoice number become one invoice with several lines. Paid, Balance or Status columns record what was paid.' : ''}</p>
    <div class="importlist"><table>${table}</table></div>
    ${pv.total > 300 ? `<p class="hint">Showing the first 300 of ${pv.total}.</p>` : ''}
    <div class="dlgfoot"><button class="btn ghost" data-close>Cancel</button><button class="btn primary" id="upgo" ${n ? '' : 'disabled'}>Import ${n} ${kind === 'customers' ? 'customer' : 'invoice'}${n === 1 ? '' : 's'}</button></div>`, { wide: true });
  $('#upgo', el).onclick = async () => {
    $('#upgo', el).disabled = true;
    try {
      const r = await send(false);
      closeDialog();
      toast(kind === 'customers' ? `Added ${r.added} customer${r.added === 1 ? '' : 's'}${r.updated ? `, updated ${r.updated}` : ''}.` : `Added ${r.added} invoice${r.added === 1 ? '' : 's'}${r.skipped ? `, skipped ${r.skipped} already here` : ''}.`);
      await show(root, opts);
    } catch (e) { toast(e.message); $('#upgo', el).disabled = false; }
  };
}
