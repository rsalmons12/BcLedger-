// CPA review: one place for everything the CPA needs from the owner. What's waiting on a
// decision (sorting, write-offs, 1099s, statements), the business profile (EIN, type of
// business, owners), notes and questions for the CPA, and the package that holds it all.
import { $, $$, esc, fmt, api, B, can, toast, dialog, closeDialog, catOptions } from './lib.js';
import { headline } from './yearend.js';

const ENTITIES = {
  sole: 'Sole proprietor (Schedule C)', smllc: 'Single-member LLC (Schedule C)', partnership: 'Partnership or multi-member LLC (Form 1065)',
  scorp: 'S corporation (Form 1120-S)', ccorp: 'C corporation (Form 1120)', nonprofit: 'Nonprofit', other: 'Other / not sure',
};
let year = null;

// What each checklist item's button says.
const ACTION = { uncategorized: 'Sort them', statements: 'Fix', checks: 'Name them', profile: 'Fill in', '1099': 'See list', outstanding: 'See checks' };

export async function show(el, opts = {}) {
  const [ye, bk] = await Promise.all([api(B('/yearend')), api(B())]);
  const years = ye.years;
  if (!year || !years.some(y => y.year === year)) year = (headline(years) || years[0])?.year || String(new Date().getFullYear());
  const profile = bk.book.profile || {};
  el.innerHTML = `
    <div class="viewhead"><h1>CPA review</h1>
      ${years.length ? `<span class="dl"><select id="cpayear" aria-label="Tax year">${years.map(y => `<option${y.year === year ? ' selected' : ''}>${y.year}</option>`).join('')}</select></span>` : ''}</div>
    <div id="cpaneeds"></div>
    <div class="panel" id="sec-check"></div>
    <div class="panel" id="sec-profile">
      <div class="ph"><h2>Business profile</h2><span class="hint">Goes in the package, so your CPA has it</span></div>
      <div id="cpaprofile"></div>
    </div>
    <div class="panel" id="sec-owners"${can('settings') ? '' : ' hidden'}></div>
    <div class="panel" id="sec-notes">
      <div class="ph"><h2>Notes and questions for your CPA</h2></div>
      <p class="hint">Anything your CPA should know: a property sale, partner payouts, a new loan, money you put in, things you weren't sure how to file. It goes at the top of the package.</p>
      <textarea id="cpanotes" rows="6" ${can('settings') ? '' : 'disabled'} placeholder="e.g. Bought a new truck in March for $42,000 (bill of sale attached). Paid each partner their share in October.">${esc(profile.notes || '')}</textarea>
      ${can('settings') ? '<div class="formbtns"><button class="btn" id="savenotes">Save notes</button></div>' : ''}
    </div>`;
  $('#cpayear', el)?.addEventListener('change', e => { year = e.target.value; needs($('#cpaneeds', el), opts); ownersPanel($('#sec-owners', el)); checkPanel($('#sec-check', el), opts); });
  profileForm($('#cpaprofile', el), bk.book);
  $('#savenotes', el)?.addEventListener('click', async () => {
    try { await api(B(), { method: 'PATCH', json: { name: bk.book.name, profile: { notes: $('#cpanotes', el).value } } }); toast('Notes saved. They go in the package.'); }
    catch (e) { toast(e.message); }
  });
  await Promise.all([needs($('#cpaneeds', el), opts), ownersPanel($('#sec-owners', el)), checkPanel($('#sec-check', el), opts)]);
  if (opts.sub) setTimeout(() => $(`#sec-${opts.sub}`, el)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 200);
}

// Everything waiting on the owner for this year, then the package.
async function needs(box, opts) {
  const [r, wo, ai] = await Promise.all([api(B(`/reports/year-end?year=${year}`)), api(B(`/reports/writeoffs?year=${year}`)), api(B('/yearend')).then(x => x.ai).catch(() => false)]);
  const todo = r.items.filter(i => !i.ok && !i.info);
  const notes = r.items.filter(i => !i.ok && i.info);
  const open = wo.check.filter(t => ['maybe', 'personal'].includes(t.wo.k));
  const edit = can('write');
  const count = todo.length + (open.length && !todo.some(i => /write-off/i.test(i.title)) ? 1 : 0);
  setTimeout(() => filesPanel($('#cpafiles', box)), 0);
  box.innerHTML = `
    <div class="panel cpahead ${count ? 'todo' : 'done'}">
      <h2>${count ? `${count} thing${count === 1 ? '' : 's'} need${count === 1 ? 's' : ''} you before your CPA can file ${esc(year)}` : `Nothing is waiting on you for ${esc(year)}`}</h2>
      <p class="hint">${r.sorted.toLocaleString()} of ${r.total.toLocaleString()} transactions sorted · ${wo.decided.toLocaleString()} write-off decision${wo.decided === 1 ? '' : 's'} made${open.length ? ` · ${open.length} to decide below` : ''}</p>
      <div class="yeactions">
        <a class="btn ${count ? 'ghost' : 'primary'}" href="${B(`/reports/year-end?year=${year}&format=zip`)}">Download the CPA package</a>
        <a class="btn ghost" href="${B(`/reports/year-end?year=${year}&format=xlsx`)}">Excel only</a>
      </div>
      <p class="hint">The package (a ZIP) has the business profile, your notes, the books in Excel, Schedule C totals, the 1099 list, receipts, statements and W-9s.${count ? ' You can send it now; what\'s still open is listed in it.' : ''}
        If your CPA's portal won't take a ZIP, use the separate files below.</p>
    </div>
    <div class="panel" id="cpafiles"><p class="hint">Loading the files for your CPA…</p></div>
    <div class="panel" id="sec-needs">
      <div class="ph"><h2>Needs your decision</h2></div>
      ${todo.length || notes.length ? `<ul class="checklist">${[...todo, ...notes].map(i => `<li class="${i.info ? 'info' : 'todo'}">
        <span class="mark" aria-hidden="true">${i.info ? 'i' : '!'}</span>
        <div><b>${esc(i.title)}</b>${i.detail ? `<div class="sub">${esc(i.detail)}</div>` : ''}</div>
        ${i.link && i.link !== '#yearend' ? `<a href="${i.link === '#cpa/profile' ? '#cpa/profile' : i.link}" ${i.key === 'profile' ? 'data-goprofile' : ''}>${ACTION[i.key] || 'Fix'}</a>` : /write-off/i.test(i.title) ? '<a href="#" data-gowo>Decide below</a>' : ''}</li>`).join('')}</ul>`
        : '<p class="hint">Every checklist item is done.</p>'}
      ${open.length ? `<h3 id="sec-writeoffs">Write-off questions (${open.length})</h3>
        <p class="hint">Expenses that may or may not be deductible. Pick an answer for each; ${ai ? 'or let Claude decide one, or all of them on the Year-end tab.' : 'your answer and the reason go in the package.'}</p>
        <div class="scroll"><table class="report wolist">
          <thead><tr><th>Date</th><th>Paid to</th><th class="num">Amount</th><th>Filed as</th><th>Why it's a question</th>${edit ? '<th>Your answer</th>' : ''}</tr></thead>
          <tbody>${open.slice(0, 200).map(t => `<tr data-id="${esc(t.id)}"><td>${esc(t.date)}</td><td>${esc(t.payee || t.description)}</td><td class="num">${fmt(t.amount)}</td><td>${esc(t.category)}</td>
            <td class="why">${esc(t.wo.why)}</td>
            ${edit ? `<td class="decide"><select aria-label="Your answer"><option value="">Decide…</option><option value="yes">Write-off</option><option value="half">50% write-off</option><option value="no">Not a write-off</option></select>
              ${ai ? '<button class="notebtn" data-ask>Claude decide</button>' : ''}</td>` : ''}</tr>`).join('')}</tbody>
        </table></div>${open.length > 200 ? `<p class="hint">The first 200 are shown; the rest are on the Year-end tab.</p>` : ''}` : ''}
    </div>`;
  const refresh = async () => { await opts.reload?.(); needs(box, opts); };
  $('[data-gowo]', box)?.addEventListener('click', e => { e.preventDefault(); $('#sec-writeoffs', box)?.scrollIntoView({ behavior: 'smooth' }); });
  $('[data-goprofile]', box)?.addEventListener('click', e => { e.preventDefault(); $('#sec-profile')?.scrollIntoView({ behavior: 'smooth' }); });
  $$('td.decide select', box).forEach(s => s.onchange = async () => {
    if (!s.value) return;
    try { await api(B(`/transactions/${encodeURIComponent(s.closest('tr').dataset.id)}/writeoff`), { json: { k: s.value } }); toast('Saved.'); refresh(); }
    catch (err) { toast(err.message); s.value = ''; }
  });
  $$('[data-ask]', box).forEach(b => b.onclick = async () => {
    b.disabled = true; b.textContent = 'Asking…';
    try { await api(B('/ai/writeoff'), { json: { id: b.closest('tr').dataset.id } }); refresh(); }
    catch (err) { toast(err.message); b.disabled = false; b.textContent = 'Claude decide'; }
  });
}

// The business profile: who the business is, for the CPA.
function profileForm(box, book) {
  const p = book.profile || {}, edit = can('settings');
  const dis = edit ? '' : 'disabled';
  const field = (id, label, value, extra = '') => `<label class="field">${label}<input id="${id}" value="${esc(value || '')}" ${dis} ${extra}></label>`;
  const ownerRow = (o = {}) => `<tr class="ownerrow">
    <td><input data-o="name" value="${esc(o.name || '')}" placeholder="Full name" aria-label="Owner name" ${dis}></td>
    <td><input data-o="title" value="${esc(o.title || '')}" placeholder="e.g. Managing member" aria-label="Title" ${dis}></td>
    <td><input data-o="pct" type="number" min="0" max="100" step="any" value="${o.pct ?? ''}" placeholder="%" aria-label="Ownership percent" ${dis}></td>
    <td><input data-o="email" value="${esc(o.email || '')}" placeholder="Email" aria-label="Email" ${dis}></td>
    <td><input data-o="phone" value="${esc(o.phone || '')}" placeholder="Phone" aria-label="Phone" ${dis}></td>
    <td><input data-o="address" value="${esc(o.address || '')}" placeholder="Home address" aria-label="Address" ${dis}></td>
    ${edit ? '<td><button type="button" class="notebtn" data-rmowner aria-label="Remove owner">remove</button></td>' : ''}</tr>`;
  box.innerHTML = `
    <form class="profileform" id="profform">
      <div class="pgrid">
        ${field('plegal', 'Legal name', book.legal_name || book.name, 'data-book="legal_name"')}
        ${field('pdba', 'Doing business as (DBA)', p.dba)}
        ${field('pein', 'EIN', p.ein, 'placeholder="12-3456789" inputmode="numeric"')}
        <label class="field">Type of business<select id="pentity" ${dis}><option value="">Pick one…</option>${Object.entries(ENTITIES).map(([k, v]) => `<option value="${k}"${p.entity === k ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
        ${field('pstate', 'State formed in', p.state, 'placeholder="e.g. Massachusetts"')}
        ${field('pstarted', 'Date started', p.started, 'type="date"')}
        ${field('pactivity', 'What the business does', p.activity, 'placeholder="e.g. Medical billing services"')}
        ${field('pnaics', 'NAICS code (optional)', p.naics, 'placeholder="e.g. 541219" inputmode="numeric"')}
        <label class="field">Accounting method<select id="pmethod" ${dis}><option value="">Pick one…</option><option value="cash"${p.method === 'cash' ? ' selected' : ''}>Cash (most small businesses)</option><option value="accrual"${p.method === 'accrual' ? ' selected' : ''}>Accrual</option></select></label>
        ${field('pyearend', 'Tax year ends', p.yearEnd, 'placeholder="December 31"')}
        <label class="field wide">Business address<textarea id="paddr" rows="2" ${dis}>${esc(book.address || '')}</textarea></label>
        ${field('pphone', 'Business phone', book.phone)}
        ${field('pemail', 'Business email', book.email)}
      </div>
      <h3>Owners</h3>
      <p class="hint">Everyone who owns part of the business and their share; shares should add up to 100%. Don't put Social Security numbers here: give them to your CPA directly.</p>
      <div class="scroll"><table class="report owners"><thead><tr><th>Name</th><th>Title</th><th class="num">Share %</th><th>Email</th><th>Phone</th><th>Address</th>${edit ? '<th></th>' : ''}</tr></thead>
        <tbody id="ownerrows">${(p.owners?.length ? p.owners : [{}]).map(ownerRow).join('')}</tbody></table></div>
      ${edit ? '<button type="button" class="btn ghost sm" id="addowner">Add an owner</button>' : ''}
      <p class="hint" id="pcttotal"></p>
      <h3>Your CPA</h3>
      <div class="pgrid">${field('pcpaname', 'Name or firm', p.cpaName)}${field('pcpaemail', 'Email', p.cpaEmail)}${field('pcpaphone', 'Phone', p.cpaPhone)}</div>
      ${edit ? '<div class="formbtns"><button class="btn primary">Save profile</button></div>' : '<p class="hint">Only an owner or manager can change the profile.</p>'}
    </form>`;
  const total = () => {
    const pcts = $$('[data-o="pct"]', box).map(i => i.value).filter(v => v !== '').map(Number);
    const sum = Math.round(pcts.reduce((s, n) => s + n, 0) * 100) / 100;
    $('#pcttotal', box).innerHTML = pcts.length ? (Math.abs(sum - 100) < 0.01 ? `<span class="ok">Shares add up to 100%.</span>` : `<span class="warn">Shares add up to ${sum}%, not 100%.</span>`) : '';
  };
  const wire = () => {
    $$('[data-rmowner]', box).forEach(b => b.onclick = () => { b.closest('tr').remove(); if (!$$('.ownerrow', box).length) $('#ownerrows', box).insertAdjacentHTML('beforeend', ownerRow()); wire(); total(); });
    $$('[data-o="pct"]', box).forEach(i => i.oninput = total);
  };
  $('#addowner', box)?.addEventListener('click', () => { $('#ownerrows', box).insertAdjacentHTML('beforeend', ownerRow()); wire(); });
  wire(); total();
  $('#profform', box).onsubmit = async e => {
    e.preventDefault();
    if (!edit) return;
    const owners = $$('.ownerrow', box).map(tr => Object.fromEntries($$('[data-o]', tr).map(i => [i.dataset.o, i.value.trim()]))).filter(o => o.name);
    const v = id => $('#' + id, box).value;
    try {
      const r = await api(B(), { method: 'PATCH', json: {
        name: book.name, legal_name: v('plegal'), address: v('paddr'), phone: v('pphone'), email: v('pemail'),
        profile: { dba: v('pdba'), ein: v('pein'), entity: v('pentity'), state: v('pstate'), started: v('pstarted'), activity: v('pactivity'),
          naics: v('pnaics'), method: v('pmethod'), yearEnd: v('pyearend'), owners, cpaName: v('pcpaname'), cpaEmail: v('pcpaemail'), cpaPhone: v('pcpaphone') } } });
      Object.assign(book, { legal_name: v('plegal'), address: v('paddr'), phone: v('pphone'), email: v('pemail'), profile: r.profile });
      if (r.profile?.ein) $('#pein', box).value = r.profile.ein;
      toast('Profile saved. It goes in the CPA package.');
      needs($('#cpaneeds'), {});
      ownersPanel($('#sec-owners'));
    } catch (err) { toast(err.message); }
  };
}

// Each owner's personal return (Form 1040) for the year: what the business paid them, and a
// checklist of the papers their CPA needs, each with its documents. Owners and managers only.
const openOwners = new Set();
async function ownersPanel(box) {
  if (!box || !can('settings')) return;
  const r = await api(B(`/owners/tax?year=${year}`));
  const head = `<div class="ph"><h2>Owners' personal returns (1040) for ${esc(year)}</h2></div>`;
  if (!r.owners.length) {
    box.innerHTML = `${head}<p class="hint">Add the owners in the business profile above (with their share), and each gets a checklist here for their personal tax return.</p>`;
    return;
  }
  if (!openOwners.size) openOwners.add(r.owners[0].name);
  const status = (k, v) => `<select data-st="${k}" aria-label="Status"><option value=""${!v ? ' selected' : ''}>–</option><option value="have"${v === 'have' ? ' selected' : ''}>Have it</option>
    <option value="na"${v === 'na' ? ' selected' : ''}>Not this year</option><option value="unsure"${v === 'unsure' ? ' selected' : ''}>Not sure</option></select>`;
  const card = (o, idx) => {
    const d = o.data, docs = k => o.docs.filter(x => x.type === k);
    const files = k => docs(k).map(x => `<span class="ofile"><a href="${B(`/attachments/${x.id}/file`)}" target="_blank" rel="noopener">${esc(x.filename)}</a><button type="button" class="notebtn" data-rmdoc="${x.id}" aria-label="Remove file">×</button></span>`).join('');
    return `<details class="ownercard" data-owner="${idx}"${openOwners.has(o.name) ? ' open' : ''}>
      <summary><b>${esc(o.name)}</b>${o.pct != null ? ` · ${o.pct}%` : ''}<span class="sub">${o.progress.done} of ${o.progress.total} answered${o.progress.unsure ? ` · ${o.progress.unsure} not sure` : ''} · ${o.docs.length} file${o.docs.length === 1 ? '' : 's'}</span></summary>
      <div class="kpis">
        <div class="kpi"><div class="l">Share of ${esc(year)} net profit</div><div class="v">${o.fromBooks.share != null ? fmt(o.fromBooks.share).replace(/\.\d\d$/, '') : '–'}</div><div class="d">${o.pct != null ? `${o.pct}% of ${fmt(r.netProfit).replace(/\.\d\d$/, '')}` : 'add their share % in the profile'}</div></div>
        <div class="kpi"><div class="l">Owner draws paid to ${esc(o.name.split(' ')[0])}</div><div class="v">${fmt(o.fromBooks.draws).replace(/\.\d\d$/, '')}</div><div class="d">filed as Owner draw${r.owners.length > 1 ? ', with their name on it' : ''}</div></div>
      </div>
      <p class="hint">${r.entity === 'scorp' ? `As an S corporation, the business gives ${esc(o.name.split(' ')[0])} a K-1 for this share of the profit, taxed on the personal return. An owner who works in the business must also be paid a reasonable salary through payroll (a W-2); draws (distributions) aren't taxed again.`
        : r.entity === 'ccorp' ? 'A C corporation pays its own tax on the profit; owners are taxed on salary (W-2) and on dividends they receive.'
        : `Your CPA uses the profit share for ${o.pct != null && r.owners.length > 1 ? 'your K-1' : 'your Schedule C and self-employment tax'}; draws aren't taxed again, but they want the total.`}</p>
      <div class="pgrid">
        <label class="field">Filing status<select data-f="filing"><option value="">Pick one…</option>${Object.entries(r.filing).map(([k, v]) => `<option value="${k}"${d.filing === k ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
        <label class="field">Dependents<input data-f="dependents" type="number" min="0" max="20" value="${d.dependents ?? ''}" placeholder="How many"></label>
      </div>
      ${r.groups.map(([group, list]) => `<h4>${esc(group)}</h4>
        <table class="report owneritems"><tbody>${list.map(([k, label, hint, amt]) => `<tr data-k="${k}">
          <th scope="row">${esc(label)}${hint ? `<div class="sub">${esc(hint)}</div>` : ''}</th>
          <td>${status(k, d.items[k]?.status)}</td>
          <td>${amt ? `<input data-amt="${k}" value="${esc(d.items[k]?.amount || '')}" placeholder="${esc(amt)}" aria-label="${esc(amt)}">` : ''}</td>
          <td class="ofiles">${files(k)}<button type="button" class="notebtn" data-up="${k}">upload</button></td></tr>`).join('')}</tbody></table>`).join('')}
      ${o.docs.some(x => !r.groups.some(([, l]) => l.some(([k]) => k === x.type))) ? `<h4>Other files</h4><p class="ofiles">${files('other')}</p>` : ''}
      <label class="field wide">Notes for the CPA about ${esc(o.name.split(' ')[0])}'s return<textarea data-f="notes" rows="3">${esc(d.notes || '')}</textarea></label>
      <div class="formbtns"><button type="button" class="btn primary" data-save>Save ${esc(o.name.split(' ')[0])}'s checklist</button>
        <button type="button" class="btn ghost" data-up="other">Upload another document</button></div>
    </details>`;
  };
  box.innerHTML = `${head}
    <p class="hint">What each owner's CPA needs for their own tax return. For each item pick <b>Have it</b> and upload it, <b>Not this year</b>, or <b>Not sure</b> (your CPA will ask).
      It all goes in the package, in a folder for each owner. These papers often show Social Security numbers, so only owners and managers of this business can see them.</p>
    ${r.unassignedDraws ? `<p class="warnline">${fmt(r.unassignedDraws)} in owner draws has no owner's name on it, so it isn't counted for anyone. Type who got each one in its Pay to box.</p>` : ''}
    ${r.owners.map(card).join('')}`;

  const ownerOf = el => r.owners[Number(el.closest('[data-owner]').dataset.owner)];
  const collect = cardEl => {
    const o = ownerOf(cardEl), items = {};
    for (const tr of $$('tr[data-k]', cardEl)) {
      const k = tr.dataset.k, st = $('[data-st]', tr).value, amt = $('[data-amt]', tr)?.value.trim() || '';
      if (st || amt || o.data.items[k]?.note) items[k] = { status: st, amount: amt, note: o.data.items[k]?.note || '' };
    }
    return { filing: $('[data-f="filing"]', cardEl).value, dependents: $('[data-f="dependents"]', cardEl).value, notes: $('[data-f="notes"]', cardEl).value, items };
  };
  const save = async (cardEl, quiet) => {
    const o = ownerOf(cardEl);
    const x = await api(B('/owners/tax'), { method: 'PUT', json: { year, owner: o.name, data: collect(cardEl) } });
    o.data = x.data;
    if (!quiet) toast(`Saved ${o.name}'s checklist: ${x.progress.done} of ${x.progress.total} answered.`);
  };
  $$('details.ownercard', box).forEach(c => c.addEventListener('toggle', () => { const n = ownerOf(c).name; c.open ? openOwners.add(n) : openOwners.delete(n); }));
  $$('[data-save]', box).forEach(b => b.onclick = async () => { try { await save(b.closest('details')); ownersPanel(box); } catch (e) { toast(e.message); } });
  $$('[data-up]', box).forEach(b => b.onclick = () => {
    const cardEl = b.closest('details'), o = ownerOf(cardEl), type = b.dataset.up;
    const inp = document.createElement('input');
    inp.type = 'file'; inp.multiple = true; inp.accept = '.pdf,image/*,.csv,.xlsx,.doc,.docx,.txt';
    inp.onchange = async () => {
      if (!inp.files.length) return;
      const fd = new FormData();
      fd.append('owner', o.name); fd.append('year', year); fd.append('type', type);
      for (const f of inp.files) fd.append('files', f);
      try {
        await api(B('/owners/docs'), { method: 'POST', body: fd });
        const st = $(`tr[data-k="${type}"] [data-st]`, cardEl);
        if (st && !st.value) st.value = 'have'; // uploading it means you have it
        await save(cardEl, true);
        toast(`${inp.files.length === 1 ? 'File' : 'Files'} added to ${o.name}'s ${year} papers.`);
        ownersPanel(box);
      } catch (e) { toast(e.message); }
    };
    inp.click();
  });
  $$('[data-rmdoc]', box).forEach(b => b.onclick = async () => {
    if (!confirm('Remove this file?')) return;
    try { await api(B(`/attachments/${b.dataset.rmdoc}`), { method: 'DELETE' }); ownersPanel(box); } catch (e) { toast(e.message); }
  });
}

// "Have Claude check everything": Claude looks over the whole year like a CPA would and lists
// what to fix: wrong categories, risks, duplicates, gaps. Nothing changes until you click.
const SEV = { high: 'Fix first', medium: 'Worth fixing', low: 'Minor' };
const KIND = { wrong_category: 'Wrong category?', risk: 'Audit risk', duplicate: 'Duplicate?', missing: 'Missing', tax: 'Tax' };
async function checkPanel(box, opts) {
  let r;
  try { r = await api(B(`/review?year=${year}`)); } catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; return; }
  const edit = can('write'), rev = r.review, cats = opts.data?.()?.categories || [];
  const left = rev ? rev.findings.filter(f => !f.done) : [];
  const when = rev ? new Date(rev.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  box.innerHTML = `
    <div class="ph"><h2>Claude's check</h2>
      ${edit && r.ai ? `<span class="dl"><button class="btn ${rev ? 'ghost' : 'primary'}" id="runcheck">${rev ? 'Check again' : 'Have Claude check everything'}</button></span>` : ''}</div>
    <p class="hint">Claude looks over all of ${esc(year)} the way a CPA or an IRS examiner would: anything that looks like it's in the wrong category, risky items, possible duplicates and what's missing.
      Nothing changes until you click a fix, and every fix can be undone from History.${r.ai ? '' : ' <b>Turn Claude on first:</b> add ANTHROPIC_API_KEY on Render.'}</p>
    ${!rev ? '' : `<p class="hint">Checked ${esc(when)} · ${rev.checked.toLocaleString()} transactions · ${left.length ? `<b>${left.length} of ${rev.findings.length} still open</b>` : rev.findings.length ? 'all handled' : 'nothing to fix'}</p>
      ${edit && left.some(f => f.suggested && f.count) ? `<p><button class="btn primary" id="applyall">Make all ${left.filter(f => f.suggested && f.count).length} of Claude's category fixes</button>
        <span class="hint">You'll see the list first. One change: History → Undo puts it all back.</span></p>` : ''}
      ${rev.findings.length ? `<ol class="findings">${rev.findings.map((f, i) => `
        <li class="finding sev-${esc(f.severity)}${f.done ? ' done' : ''}" data-i="${i}">
          <div class="fhead"><span class="sev">${esc(SEV[f.severity] || f.severity)}</span><span class="fkind">${esc(KIND[f.kind] || f.kind)}</span>
            <b>${esc(f.title)}</b>${f.done ? `<span class="fdone">${f.done === 'fixed' ? '✓ Fixed' : 'Set aside'}</span>` : ''}</div>
          <p>${esc(f.detail)}</p>
          ${f.count ? `<details><summary>${f.count.toLocaleString()} transaction${f.count === 1 ? '' : 's'}, ${esc(fmt(f.total))}</summary>
            <table class="report flines"><tbody>${(f.lines || f.sample).map(t => `<tr data-tx="${esc(t.id || '')}"><td>${esc(t.date)}</td><td>${esc(t.payee ? `${t.payee} / ${t.description}` : t.description)}${edit && t.id ? `<input class="fnote" value="${esc(t.note || '')}" placeholder="Add a note: what it was for" aria-label="Note">` : t.note ? `<span class="note">${esc(t.note)}</span>` : ''}</td>
              <td>${edit && t.id ? `<select class="fcat" aria-label="Category">${catOptions(cats, t.category)}</select>` : esc(t.category)}</td><td class="num">${esc(fmt(t.amount))}</td></tr>`).join('')}</tbody></table>
            ${f.count > (f.lines || f.sample).length ? `<p class="hint">The ${(f.lines || f.sample).length} biggest are shown.</p>` : ''}
            ${edit ? '<p class="hint">Pick a category on any line to re-file just that one, and add a note saying what it was for (it goes to your CPA with the year-end package). History → Undo puts it back.</p>' : ''}</details>` : ''}
          ${edit ? `<div class="factions">
            ${!f.done && f.suggested && f.count ? `<button class="btn primary" data-move>Move ${f.count === 1 ? 'it' : `all ${f.count.toLocaleString()}`} to ${esc(f.suggested)}</button>` : ''}
            ${!f.done ? `<button class="btn ghost" data-mark="fixed">I fixed it</button><button class="notebtn" data-mark="dismissed">Looks fine, set aside</button>` : `<button class="notebtn" data-mark="">Reopen</button>`}
          </div>` : ''}
        </li>`).join('')}</ol>` : '<p class="hint">✓ Claude found nothing to fix.</p>'}`}`;
  const mark = async (i, done) => { await api(B(`/review/${i}`), { method: 'PATCH', json: { year, done } }); };
  $('#runcheck', box)?.addEventListener('click', async e => {
    e.target.disabled = true; e.target.textContent = 'Claude is checking… (a minute or two)';
    try { await api(B('/review'), { json: { year } }); await checkPanel(box, opts); toast('Claude finished checking. Fix what you agree with.'); }
    catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = rev ? 'Check again' : 'Have Claude check everything'; }
  });
  $$('[data-move]', box).forEach(b => b.onclick = async () => {
    const i = Number(b.closest('li').dataset.i), f = rev.findings[i];
    b.disabled = true;
    try {
      await api(B('/transactions/bulk'), { json: { ids: f.ids, category: f.suggested, learn: false } });
      await mark(i, 'fixed');
      toast(`Moved ${f.count.toLocaleString()} to ${f.suggested}. Undo it from History if that was wrong.`);
      await opts.reload?.(); await checkPanel(box, opts); needs($('#cpaneeds'), opts);
    } catch (e) { toast(e.message); b.disabled = false; }
  });
  $$('.fnote', box).forEach(inp => {
    let saved = inp.value;
    const save = async () => {
      if (inp.value === saved) return;
      try {
        await api(B(`/transactions/${encodeURIComponent(inp.closest('tr').dataset.tx)}`), { method: 'PATCH', json: { note: inp.value } });
        saved = inp.value; toast('Note saved.');
      } catch (e) { toast(e.message); }
    };
    inp.onblur = save;
    inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } };
  });
  $$('.fcat', box).forEach(s => s.onchange = async () => {
    const id = s.closest('tr').dataset.tx;
    s.disabled = true;
    try {
      await api(B(`/transactions/${encodeURIComponent(id)}`), { method: 'PATCH', json: { category: s.value } });
      toast(`Filed under ${s.value}. Undo it from History if that was wrong.`);
      await opts.reload?.();
    } catch (e) { toast(e.message); }
    s.disabled = false;
  });
  $('#applyall', box)?.addEventListener('click', () => {
    const list = left.filter(f => f.suggested && f.count);
    const d = dialog(`<h2>Make Claude's ${list.length} category fixes?</h2>
      <p class="hint">These lines move to the category Claude suggests. Check the list; you can undo it all from History.</p>
      <ul class="applylist">${list.map(f => `<li><b>${esc(f.title)}</b><br>${f.count.toLocaleString()} transaction${f.count === 1 ? '' : 's'}, ${esc(fmt(Math.abs(f.total)))} → <b>${esc(f.suggested)}</b></li>`).join('')}</ul>
      <div class="formbtns"><button class="btn primary" id="applygo">Make these fixes</button> <button class="btn ghost" data-close>Cancel</button></div>`, { wide: true });
    $('#applygo', d).onclick = async e => {
      e.target.disabled = true; e.target.textContent = 'Moving…';
      try {
        const r = await api(B('/review/apply-all'), { json: { year } });
        closeDialog();
        toast(`Moved ${r.moved.toLocaleString()} transaction${r.moved === 1 ? '' : 's'} (${r.fixes} fix${r.fixes === 1 ? '' : 'es'}). Undo it from History if anything looks wrong.`, [], 15000);
        await opts.reload?.(); await checkPanel(box, opts); needs($('#cpaneeds'), opts);
      } catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = 'Make these fixes'; }
    };
  });
  $$('[data-mark]', box).forEach(b => b.onclick = async () => {
    try { await mark(Number(b.closest('li').dataset.i), b.dataset.mark); await checkPanel(box, opts); } catch (e) { toast(e.message); }
  });
}

// The year's reports and statements as separate files, for a CPA portal that won't take a ZIP.
async function filesPanel(box) {
  if (!box) return;
  let b, st;
  try { [b, st] = await Promise.all([api(B(`/reports/balance?year=${year}`)), api(B(`/reports/statements?year=${year}`))]); }
  catch (e) { box.innerHTML = `<p class="hint">${esc(e.message)}</p>`; return; }
  const y = esc(year), pdfs = st.statements.filter(s => /pdf/i.test(s.mime) || /\.pdf$/i.test(s.filename));
  const item = (href, label, sub) => `<li><a class="btn ghost sm" href="${href}">Download</a> <b>${label}</b>${sub ? `<div class="sub">${sub}</div>` : ''}</li>`;
  box.innerHTML = `<div class="ph"><h2>Files for your CPA, one at a time</h2></div>
    <p class="hint">For ${y}. Download each one and upload it to your CPA's portal. All are from the books as they are now, so download them again after you fix anything.</p>
    <ul class="cpafiles">
      ${item(B(`/reports/pnl?from=${year}-01-01&to=${year}-12-31&by=month&format=xlsx`), 'Profit &amp; Loss statement (Excel)', 'Income and expenses, month by month.')}
      ${item(B(`/reports/balance?year=${year}&format=xlsx&only=balance`), 'Balance Sheet (Excel)', `At Dec 31, ${y}: assets ${esc(fmt(b.totalAssets))}, liabilities ${esc(fmt(b.totalLiabilities))}, equity ${esc(fmt(b.totalEquity))}. Cash basis; property before depreciation.`)}
      ${item(B(`/reports/balance?year=${year}&format=xlsx&only=trial`), 'Trial Balance (Excel)', `Every account's debit or credit at Dec 31. Debits ${esc(fmt(b.debits))} = credits ${esc(fmt(b.credits))}.`)}
      ${pdfs.length ? item(B(`/reports/statements.pdf?year=${year}`), `All ${pdfs.length} bank and card statements in one PDF`, 'Supporting documents for the cash and card balances.') : ''}
      ${item(B(`/reports/year-end?year=${year}&format=xlsx`), 'Everything in one Excel workbook', 'Summary, P&amp;L, Schedule C, balance sheet, trial balance, every transaction, checks, invoices, 1099s and receipts list.')}
    </ul>
    ${b.estimated.length ? `<p class="warnline">No statement balance in Ledger for ${esc(b.estimated.join(', '))}, so ${b.estimated.length === 1 ? 'its cash' : 'their cash'} on the balance sheet is only the sum of ${b.estimated.length === 1 ? 'its' : 'their'} transactions. Upload ${b.estimated.length === 1 ? 'that account\'s' : 'those accounts\''} statements for an exact figure.</p>` : ''}
    ${st.statements.length ? `<details><summary>Each statement on its own (${st.statements.length})</summary><ul class="cpafiles">${st.statements.map(s => `<li><a href="${B(`/attachments/${s.id}/file`)}" target="_blank" rel="noopener">${esc(s.filename)}</a> <span class="sub">${esc(s.account)}${s.through ? ` · through ${esc(s.through)}` : ''}</span></li>`).join('')}</ul></details>`
      : `<p class="hint">No statements for ${y} are kept in Ledger yet. Statements you upload from now on are kept; for older ones, drop the PDFs in again on the Overview.</p>`}
    <p class="hint">Not in Ledger: your filed tax returns from earlier years and loan statements from your lender. Send those from your own copies.</p>`;
}
