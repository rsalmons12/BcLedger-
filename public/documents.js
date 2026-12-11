// Receipts, checks and other documents.
import { $, $$, esc, fmt, niceDate, api, toast, can, B, dialog, closeDialog, plural, catOptions } from './lib.js';

let root, opts, filter = '';
const KIND = { receipt: 'Receipt', check: 'Check', document: 'Document' };
const isImg = m => /^image\/(jpeg|png|gif|webp)$/.test(m);
const fileUrl = a => B(`/attachments/${a.id}/file`);

// Upload files; when Claude reads them, offer the likely bank match.
export async function upload(files, { transaction_id, kind } = {}) {
  const fd = new FormData();
  if (transaction_id) fd.append('transaction_id', transaction_id);
  if (kind) fd.append('kind', kind);
  [...files].forEach(f => fd.append('files', f));
  toast(`Uploading ${plural(files.length, 'file')}${files.length ? '… Claude reads receipts and checks if it is set up.' : ''}`, [], 60000);
  const r = await api(B('/attachments'), { method: 'POST', body: fd });
  const withMatch = r.uploaded.filter(u => u.matches?.length);
  const read = r.uploaded.filter(u => u.extracted);
  const named = r.uploaded.filter(u => u.named);
  toast(`Saved ${plural(r.uploaded.length, 'file')}.${read.length ? ` Read ${read.length}.` : ''}${named.length ? ` Named ${named.length === 1 ? `the check to ${esc(named[0].named.payee)} (${esc(named[0].named.category)})` : `${named.length} checks from their pictures`}.` : ''}${withMatch.length ? ` ${withMatch.length} look${withMatch.length === 1 ? 's' : ''} like a bank transaction.` : ''}`,
    withMatch.length ? [{ label: 'Review', run: () => { location.hash = '#documents'; } }] : []);
  if (root && location.hash === '#documents') await show(root, opts);
  return r;
}

export function pickFor(t, done) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.multiple = true; inp.accept = 'image/*,application/pdf';
  inp.onchange = async () => { try { await upload(inp.files, { transaction_id: t.id }); await done(); } catch (e) { toast(e.message); } };
  inp.click();
}

export async function showForTransaction(t, done) {
  const { attachments } = await api(B(`/attachments?transaction_id=${encodeURIComponent(t.id)}`));
  const el = dialog(`<h2>Files for this transaction</h2>
    <p class="hint">${niceDate(t.date)} · ${esc(t.description)} · ${fmt(t.amount)}</p>
    <div class="docgrid">${attachments.map(card).join('')}</div>
    <div class="dlgfoot">${can('write') ? '<button class="btn ghost" id="addmore">Attach another</button>' : ''}<button class="btn" data-close>Close</button></div>`, { wide: true });
  $('#addmore', el)?.addEventListener('click', () => { closeDialog(); pickFor(t, done); });
  wireCards(el, async () => { closeDialog(); await done(); });
}

const isSheet = a => /spreadsheetml|text\/csv|tab-separated/.test(a.mime) || /\.(csv|tsv|xlsx)$/i.test(a.filename);
const fileLabel = a => (a.mime === 'application/pdf' ? 'PDF' : (String(a.filename).match(/\.([a-z0-9]{1,5})$/i)?.[1] || 'file').toUpperCase());

async function preview(id) {
  const t = await api(B(`/attachments/${id}/table`));
  dialog(`<h2>Inside this spreadsheet</h2>
    <div class="importlist"><table><tbody>${t.rows.map((r, i) => `<tr>${r.map(c => (i ? `<td>${esc(c)}</td>` : `<th>${esc(c)}</th>`)).join('')}</tr>`).join('')}</tbody></table></div>
    ${t.total > t.rows.length ? `<p class="hint">Showing the first ${t.rows.length} of ${t.total} rows.</p>` : ''}
    <p class="hint">A bank statement or sales report? Drop it on the Overview tab to sort its lines into categories.</p>
    <div class="dlgfoot"><a class="btn ghost" href="${B(`/attachments/${id}/file`)}">Download</a><button class="btn" data-close>Close</button></div>`, { wide: true });
}

function card(a) {
  const ex = a.extracted || {};
  const facts = [ex.vendor, ex.date && niceDate(ex.date), ex.total ? fmt(ex.total) : '', ex.check_number && `Check #${esc(ex.check_number)}`].filter(Boolean);
  return `<div class="doc" data-id="${a.id}">
    <a class="thumb" href="${fileUrl(a)}" target="_blank" rel="noopener">${isImg(a.mime) ? `<img src="${fileUrl(a)}" alt="" loading="lazy">` : `<span>${fileLabel(a)}</span>`}</a>
    <div class="docinfo">
      <div><span class="state ${a.kind}">${KIND[a.kind]}</span> <b>${esc(facts.length ? facts.join(' · ') : a.filename)}</b></div>
      ${ex.memo ? `<div class="sub">${esc(ex.memo)}</div>` : ''}
      <div class="sub">${esc(a.filename)} · ${niceDate(String(a.created_at).slice(0, 10))}${a.uploaded_by ? ' · ' + esc(a.uploaded_by) : ''}</div>
      ${a.transaction_id ? `<div class="linked">Linked to ${a.tx_date ? `${niceDate(a.tx_date)} · ${esc(a.tx_description)} · ${fmt(a.tx_amount)}` : 'a transaction that was removed'}</div>` : '<div class="unlinked">Not linked to a transaction</div>'}
      ${isSheet(a) ? '<div class="docact"><button class="notebtn" data-act="preview">Look inside</button></div>' : ''}
      ${can('write') ? `<div class="docact">
        ${a.transaction_id ? '<button class="notebtn" data-act="unlink">Unlink</button>' : '<button class="notebtn" data-act="match">Find the transaction</button><button class="notebtn" data-act="make">It was cash: add as expense</button>'}
        <button class="notebtn" data-act="kind">Change type</button>
        <button class="notebtn danger" data-act="del">Delete</button></div>` : ''}
    </div></div>`;
}

function wireCards(scope, after) {
  $$('.doc [data-act]', scope).forEach(b => b.onclick = async () => {
    const id = Number(b.closest('.doc').dataset.id);
    try {
      if (b.dataset.act === 'unlink') { await api(B(`/attachments/${id}`), { method: 'PATCH', json: { transaction_id: null } }); await after(); }
      if (b.dataset.act === 'del') { if (!confirm('Delete this file?')) return; await api(B(`/attachments/${id}`), { method: 'DELETE' }); await after(); }
      if (b.dataset.act === 'kind') {
        const el = dialog(`<h2>What is this?</h2><div class="dlgfoot">${Object.entries(KIND).map(([k, v]) => `<button class="btn ghost" data-k="${k}">${v}</button>`).join('')}<button class="btn ghost" data-close>Cancel</button></div>`);
        $$('[data-k]', el).forEach(k => k.onclick = async () => { await api(B(`/attachments/${id}`), { method: 'PATCH', json: { kind: k.dataset.k } }); closeDialog(); await after(); });
      }
      if (b.dataset.act === 'preview') await preview(id);
      if (b.dataset.act === 'match') await matchDialog(id, after);
      if (b.dataset.act === 'make') await makeDialog(id, after);
    } catch (e) { toast(e.message); }
  });
}

async function matchDialog(id, after) {
  const [{ matches }, all] = await Promise.all([api(B(`/attachments/${id}/matches`)), Promise.resolve(opts?.data()?.transactions || (await api(B('/data'))).transactions)]);
  const el = dialog(`<h2>Which transaction is this?</h2>
    ${matches.length ? `<p class="hint">Best matches by amount${matches[0].score >= 5 ? ', name or check number' : ' and date'}:</p>
      <ul class="list">${matches.map(t => `<li><span>${niceDate(t.date)} · ${esc(t.description)}<span class="sub">${esc(t.account)} · ${esc(t.category)}</span></span><b>${fmt(t.amount)}</b><button class="btn" data-tx="${esc(t.id)}">Link</button></li>`).join('')}</ul>`
      : '<p class="hint">No exact amount match yet. Search below, or import the statement it’s on first.</p>'}
    <input type="search" id="msearch" placeholder="Search by description or amount" aria-label="Search transactions">
    <ul class="list" id="mresults"></ul>
    <div class="dlgfoot"><button class="btn ghost" data-close>Cancel</button></div>`, { wide: true });
  const link = async txId => { const r = await api(B(`/attachments/${id}`), { method: 'PATCH', json: { transaction_id: txId } }); closeDialog(); toast(r.named ? `Linked. Check made out to ${r.named.payee}, filed as ${r.named.category}.` : 'Linked.'); await after(); };
  const wire = () => $$('[data-tx]', el).forEach(b => b.onclick = () => link(b.dataset.tx));
  wire();
  $('#msearch', el).oninput = e => {
    const q = e.target.value.trim().toLowerCase();
    const hits = q.length < 2 ? [] : all.filter(t => t.description.toLowerCase().includes(q) || Math.abs(t.amount).toFixed(2).includes(q)).slice(0, 30);
    $('#mresults', el).innerHTML = hits.map(t => `<li><span>${niceDate(t.date)} · ${esc(t.description)}<span class="sub">${esc(t.account)}</span></span><b>${fmt(t.amount)}</b><button class="btn ghost" data-tx="${esc(t.id)}">Link</button></li>`).join('');
    wire();
  };
}

async function makeDialog(id, after) {
  const { attachments } = await api(B('/attachments'));
  const a = attachments.find(x => x.id === id) || {};
  const ex = a.extracted || {};
  const cats = opts?.data()?.categories || (await api(B('/data'))).categories;
  const el = dialog(`<h2>Add as an expense</h2>
    <p class="hint">For things paid in cash or by check that won't show up on an imported statement.</p>
    <form class="dlgform" id="mkform">
      <div class="grid2"><label class="field">Date<input type="date" id="mkdate" required value="${esc(ex.date || '')}"></label>
      <label class="field">Amount paid<input type="number" step="0.01" min="0" id="mkamt" required value="${ex.total || ''}"></label></div>
      <label class="field">Description<input id="mkdesc" value="${esc([ex.vendor, ex.check_number && 'check ' + ex.check_number].filter(Boolean).join(' '))}"></label>
      <label class="field">Category<select id="mkcat">${catOptions(cats, ex.category_hint || '', 'Let Ledger pick')}</select></label>
      <div class="dlgfoot"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary">Add</button></div>
    </form>`);
  $('#mkform', el).onsubmit = async e => {
    e.preventDefault();
    try {
      await api(B(`/attachments/${id}/transaction`), { json: { date: $('#mkdate', el).value, amount: Number($('#mkamt', el).value), description: $('#mkdesc', el).value, category: $('#mkcat', el).value } });
      closeDialog(); toast('Expense added and the file attached to it.');
      await opts?.reload?.(); await after();
    } catch (err) { toast(err.message); }
  };
}

export async function show(el, o) {
  root = el; opts = o;
  const { attachments, ai } = await api(B('/attachments' + (filter === 'unlinked' ? '?unlinked=1' : filter ? `?kind=${filter}` : '')));
  el.innerHTML = `
    <div class="viewhead"><h1>Receipts &amp; files</h1><a class="btn ghost" href="#checks">Check register</a></div>
    ${can('write') ? `<label class="dropzone small" id="docdrop">
      <input type="file" id="docfile" multiple>
      <span class="dz-big">Drop receipts, checks, bills, contracts, any file</span>
      <span class="dz-small">Photos, PDFs, Excel, CSV, Word, anything. ${ai ? 'Claude reads the vendor, date and total (or the check number, payee and amount) and finds the matching bank transaction.' : 'Link each one to its transaction. (Connect Claude to have them read automatically.)'}</span>
    </label>
    <p class="kindpick"><label for="dockind">Uploads are</label> <select id="dockind"><option value="">Sorted by Ledger</option><option value="receipt">Receipts</option><option value="check">Checks</option><option value="document">Other documents</option></select></p>` : ''}
    <div class="toolbar"><select id="docfilter" aria-label="Show">
      <option value="">All files</option><option value="unlinked">Not linked yet</option><option value="receipt">Receipts</option><option value="check">Checks</option><option value="document">Other documents</option></select>
      <span class="hint">${plural(attachments.length, 'file')}</span></div>
    <div class="docgrid">${attachments.map(card).join('') || '<p class="hint">Nothing here yet.</p>'}</div>`;
  $('#docfilter', el).value = filter;
  $('#docfilter', el).onchange = e => { filter = e.target.value; show(el, opts); };
  const fileIn = $('#docfile', el);
  if (fileIn) {
    fileIn.onchange = async () => { try { await upload(fileIn.files, { kind: $('#dockind', el).value }); } catch (e) { toast(e.message); } };
    const dz = $('#docdrop', el);
    dz.addEventListener('dragover', e => { e.preventDefault(); e.stopPropagation(); dz.classList.add('over'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('over'));
    dz.addEventListener('drop', async e => { e.preventDefault(); e.stopPropagation(); dz.classList.remove('over'); try { await upload(e.dataTransfer.files, { kind: $('#dockind', el).value }); } catch (err) { toast(err.message); } });
  }
  wireCards(el, async () => { await opts.reload?.(); await show(el, opts); });
}
